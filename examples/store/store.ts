/**
 * Orbit Supply: a small shop that takes its payments through W-Pay. It is a separate site in
 * every way that matters: it knows W-Pay only by URL, API key and webhook secret, talks to it
 * through the SDK, and hands over goods only when a signed webhook says the money arrived.
 *
 *   npm run store            (W-Pay must be running; see examples/store/run.ts)
 */
import { randomBytes, randomUUID } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { parseWebhook, WPay, WPayError } from "../../sdk";

export interface StoreCredentials {
  apiKey: string;
  webhookSecret: string;
}

export interface StoreOptions {
  /** Where this server reaches W-Pay, e.g. "http://127.0.0.1:3000". */
  wpayUrl: string;
  /** Where a browser reaches W-Pay. Empty when the shop is served from the same origin. */
  wpayPublicUrl: string;
  /** Where W-Pay reaches this shop for webhooks, including any path prefix. */
  selfUrl: string;
  /** Path prefix the shop is mounted under ("" or "/store"). */
  basePath: string;
  /** The shop's merchant account. Called on first use, so the shop can start before W-Pay is up. */
  credentials: () => Promise<StoreCredentials>;
}

interface Product {
  sku: string;
  name: string;
  blurb: string;
  usd: string;
}

const PRODUCTS: Product[] = [
  { sku: "star-map", name: "Printable star map", blurb: "A3 PDF of the northern sky.", usd: "0.10" },
  { sku: "soroban-notes", name: "Soroban field notes", blurb: "40 pages on writing contracts.", usd: "0.25" },
  { sku: "icon-pack", name: "Orbit icon pack", blurb: "120 SVG icons, MIT licensed.", usd: "0.50" },
];
/** How long an order's price and address are held. */
const ORDER_MINUTES = 30;
const MEMBERSHIP = { name: "Orbit Supply members' letter", price: "0.5", asset: "XLM", periodDays: 30 };

type OrderStatus = "AWAITING_PAYMENT" | "PART_PAID" | "PAID" | "EXPIRED";
interface Order {
  id: string;
  product: Product;
  asset: string;
  invoiceId: string;
  amount: string;
  status: OrderStatus;
  /** Handed over only after a verified webhook. */
  licenceKey: string | null;
  createdAt: string;
}

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

const page = (title: string, body: string, base: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 32 32%27%3E%3Crect width=%2732%27 height=%2732%27 rx=%277%27 fill=%27%233b2fd1%27/%3E%3Ctext x=%2716%27 y=%2723%27 font-family=%27Arial%27 font-weight=%27700%27 font-size=%2720%27 fill=%27white%27 text-anchor=%27middle%27%3EW%3C/text%3E%3C/svg%3E"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Orbit Supply</title>
<style>
  :root { color-scheme: light dark; --bg:#fbfaf7; --ink:#17181c; --muted:#6a6d76; --line:#e2e0d8; --panel:#fff; --accent:#0b6b53; --ok:#0f7a4d; }
  @media (prefers-color-scheme: dark) { :root { --bg:#111216; --ink:#ecebe6; --muted:#9a9ca6; --line:#2c2e37; --panel:#1a1b21; --accent:#58c9a8; --ok:#6fdca8; } }
  * { box-sizing: border-box; } body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  header { border-bottom:1px solid var(--line); padding:14px 20px; display:flex; justify-content:space-between; align-items:baseline; }
  header a { color:var(--ink); text-decoration:none; font-weight:700; } header span { color:var(--muted); font-size:13px; }
  main { max-width:720px; margin:0 auto; padding:28px 20px 56px; display:grid; gap:18px; }
  h1 { margin:0; font-size:24px; } p { margin:0; } .muted { color:var(--muted); font-size:14px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:14px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; display:grid; gap:10px; align-content:start; }
  .price { font-weight:700; } form { display:flex; gap:8px; } select,button { font:inherit; border-radius:8px; padding:8px 10px; border:1px solid var(--line); background:var(--panel); color:var(--ink); }
  button { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; cursor:pointer; }
  .ok { color:var(--ok); font-weight:600; } code { font:13px ui-monospace,Menlo,Consolas,monospace; word-break:break-all; }
  .key { background:var(--panel); border:1px dashed var(--line); border-radius:8px; padding:12px; }
</style></head><body>
<header><a href="${esc(base)}/">Orbit Supply</a><span>demo shop · payments by W-Pay on Stellar testnet</span></header>
<main>${body}</main></body></html>`;

export const createStore = (opts: StoreOptions): Router => {
  const base = opts.basePath.replace(/\/$/, "");
  const html = (res: Response, title: string, body: string, status = 200): void => {
    res
      .status(status)
      .type("html")
      .send(page(title, body, base));
  };
  const orders = new Map<string, Order>();
  const byInvoice = new Map<string, string>();
  /** Membership numbers by subscription id. */
  const members = new Map<string, string>();

  let creds: Promise<StoreCredentials> | undefined;
  const account = async (): Promise<{ wpay: WPay; webhookSecret: string }> => {
    creds ??= opts.credentials().catch((err) => {
      creds = undefined; // try again on the next request
      throw err;
    });
    const c = await creds;
    return { wpay: new WPay({ baseUrl: opts.wpayUrl, apiKey: c.apiKey }), webhookSecret: c.webhookSecret };
  };

  const router = express.Router();

  // W-Pay calls this. The body is checked against the signature before a single field is trusted.
  router.post("/webhook", express.raw({ type: "*/*", limit: "100kb" }), async (req: Request, res: Response) => {
    try {
      const { webhookSecret } = await account();
      const event = parseWebhook(webhookSecret, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.headers["x-signature-256"]);
      const order = orders.get(byInvoice.get(event.invoice.id) ?? "");
      if (order && event.type === "invoice.status_changed") {
        const paid = event.invoice.status === "PAID" || event.invoice.status === "OVERPAID";
        order.status = paid ? "PAID" : "PART_PAID";
        // Fulfil exactly once, however many times the event is delivered.
        if (paid) order.licenceKey ??= `ORBIT-${randomBytes(8).toString("hex").toUpperCase()}`;
      }
      res.json({ ok: true });
    } catch {
      res.status(401).json({ ok: false });
    }
  });

  router.use(express.urlencoded({ extended: false, limit: "10kb" }));

  router.get("/", (_req, res) => {
    const cards = PRODUCTS.map(
      (p) => `<div class="card"><b>${esc(p.name)}</b><span class="muted">${esc(p.blurb)}</span><span class="price">$${esc(p.usd)}</span>
      <form method="post" action="${base}/buy/${esc(p.sku)}"><select name="asset" aria-label="Pay with"><option>XLM</option><option>USDC</option></select><button>Buy</button></form></div>`,
    ).join("");
    html(
      res,
      "Shop",
      `<h1>Digital goods, paid on Stellar</h1>
      <p class="muted">Prices are in dollars. You pay in XLM or USDC to an address made for your order alone, so there is nothing to type and nothing to get wrong.</p>
      <div class="grid">${cards}</div>
      <div class="card"><b>${esc(MEMBERSHIP.name)}</b><span class="muted">A subscription you pay into. Nothing is ever taken from your wallet: you get an address of your own and each payment adds ${MEMBERSHIP.periodDays} days.</span>
      <span class="price">${esc(MEMBERSHIP.price)} ${esc(MEMBERSHIP.asset)} every ${MEMBERSHIP.periodDays} days</span>
      <form method="post" action="${base}/join"><button>Join</button></form></div>`,
    );
  });

  router.post("/buy/:sku", async (req, res) => {
    const product = PRODUCTS.find((p) => p.sku === req.params.sku);
    if (!product) return html(res, "Not found", "<h1>No such product</h1>", 404);
    const asset = req.body?.asset === "USDC" ? "USDC" : "XLM";
    const id = randomUUID();
    try {
      const { wpay } = await account();
      const invoice = await wpay.createInvoice({
        orderRef: `${product.name} · order ${id.slice(0, 8)}`,
        asset,
        fiatAmount: product.usd,
        fiatCurrency: "USD",
        webhookUrl: `${opts.selfUrl}/webhook`,
        expiresInMinutes: ORDER_MINUTES,
      });
      orders.set(id, {
        id,
        product,
        asset,
        invoiceId: invoice.id,
        amount: invoice.expectedAmount,
        status: "AWAITING_PAYMENT",
        licenceKey: null,
        createdAt: new Date().toISOString(),
      });
      byInvoice.set(invoice.id, id);
      res.redirect(303, `${base}/order/${id}`);
    } catch (err) {
      const why = err instanceof WPayError ? err.message : "the payment service could not be reached";
      html(res, "Sorry", `<h1>We could not start your order</h1><p class="muted">${esc(why)}</p>`, 502);
    }
  });

  // The order page asks this, never W-Pay, whether the goods are released.
  router.get("/order/:id/status", (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) return void res.status(404).json({ error: "no such order" });
    // No webhook announces an expiry: an order that is still unpaid at its deadline has expired.
    if (order.status !== "PAID" && Date.now() > Date.parse(order.createdAt) + ORDER_MINUTES * 60_000) order.status = "EXPIRED";
    res.json({ status: order.status, licenceKey: order.licenceKey });
  });

  router.get("/order/:id", (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) return html(res, "Not found", "<h1>No such order</h1>", 404);
    html(
      res,
      "Your order",
      `<h1>${esc(order.product.name)}</h1>
      <p>$${esc(order.product.usd)} · ${esc(order.amount)} ${esc(order.asset)} at the rate locked for this order</p>
      <div id="pay"><script src="${esc(opts.wpayPublicUrl)}/embed.js" data-invoice="${esc(order.invoiceId)}" data-label="Pay with Stellar"></script></div>
      <p id="state" class="muted" role="status">Waiting for payment…</p>
      <div id="goods"></div>
      <p class="muted">The button opens W-Pay's checkout for this order. This shop releases the licence key only when W-Pay's signed webhook reaches its server; the page just asks the shop.</p>
      <script>
        const state = document.getElementById("state"), goods = document.getElementById("goods");
        const tick = async () => {
          const o = await fetch("${base}/order/${esc(order.id)}/status").then((r) => r.json()).catch(() => null);
          if (!o) return;
          if (o.status === "PAID") {
            state.textContent = "Paid. Thank you!"; state.className = "ok";
            document.getElementById("pay").hidden = true;
            goods.className = "key"; goods.textContent = "";
            const label = document.createElement("div"); label.className = "muted"; label.textContent = "Your licence key";
            const key = document.createElement("code"); key.textContent = o.licenceKey;
            goods.append(label, key);
            clearInterval(timer);
          } else if (o.status === "PART_PAID") state.textContent = "Part of the price has arrived. Waiting for the rest…";
          else if (o.status === "EXPIRED") { state.textContent = "This order expired. Anything sent late is refunded automatically."; clearInterval(timer); }
        };
        const timer = setInterval(tick, 2500); tick();
      </script>`,
    );
  });

  router.post("/join", async (_req, res) => {
    try {
      const { wpay } = await account();
      const number = `M-${randomBytes(3).toString("hex").toUpperCase()}`;
      const sub = await wpay.createSubscription({
        customerRef: `member ${number}`,
        asset: MEMBERSHIP.asset,
        price: MEMBERSHIP.price,
        periodDays: MEMBERSHIP.periodDays,
        webhookUrl: `${opts.selfUrl}/webhook`,
      });
      members.set(sub.id, number);
      res.redirect(303, `${base}/member/${sub.id}`);
    } catch (err) {
      const why = err instanceof WPayError ? err.message : "the payment service could not be reached";
      html(res, "Sorry", `<h1>We could not set up your membership</h1><p class="muted">${esc(why)}</p>`, 502);
    }
  });

  // Members-only page: the shop asks W-Pay whether the subscription is paid up before showing anything.
  router.get("/member/:id", async (req, res) => {
    const number = members.get(req.params.id);
    if (!number) return html(res, "Not found", "<h1>No such membership</h1>", 404);
    try {
      const { wpay } = await account();
      const sub = await wpay.getSubscription(req.params.id);
      const payUrl = `${opts.wpayPublicUrl}${sub.managePath}`;
      const body = sub.active
        ? `<p class="ok">Membership ${esc(number)} is paid until ${esc(new Date(sub.paidThrough ?? "").toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }))} UTC.</p>
           <div class="card"><b>This month's letter</b><span class="muted">Only members can read this. It is here because your subscription address has been paid.</span></div>
           <p class="muted"><a href="${esc(payUrl)}">Add another period</a> whenever you like.</p>`
        : `<p>Membership ${esc(number)} is ${sub.status === "LAPSED" ? "lapsed" : "not started yet"}.</p>
           <p><a href="${esc(payUrl)}">Pay ${esc(sub.dueForNextPeriod)} ${esc(sub.asset)} to your own address</a>, then reload this page.</p>`;
      html(res, "Membership", `<h1>${esc(MEMBERSHIP.name)}</h1>${body}`);
    } catch {
      html(res, "Sorry", "<h1>We could not check your membership</h1>", 502);
    }
  });

  return router;
};

/** Opens a merchant account for the shop on a W-Pay server. Signup is open and needs no key. */
export const signUpStore = async (wpayUrl: string, payoutAddress?: string): Promise<StoreCredentials> => {
  // On a demo server the testnet demo account stands in for the shop's own.
  const payout = payoutAddress ?? ((await (await fetch(`${wpayUrl}/api/config`)).json()) as { demoPayer?: string }).demoPayer;
  if (!payout) throw new Error("set STORE_PAYOUT_ADDRESS to the G... account the shop is paid to");
  const res = await fetch(`${wpayUrl}/api/merchants`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Orbit Supply", payoutAddress: payout }),
  });
  if (!res.ok) throw new Error(`W-Pay signup failed with ${res.status}`);
  const body = (await res.json()) as StoreCredentials;
  return { apiKey: body.apiKey, webhookSecret: body.webhookSecret };
};
