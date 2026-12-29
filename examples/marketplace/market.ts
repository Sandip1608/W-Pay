/**
 * Orbit Market: a small marketplace built on W-Pay, the case W-Pay is made for. Sellers open a shop
 * with their own Stellar address; every order gets its own W... address whose payout terms (the
 * seller's share and the platform's fee) are bound into it; the treasury contract pays both in one
 * transaction; and each seller can see, in the contract's own record, that the platform cannot
 * redirect their money, and how they would collect it themselves if the platform disappeared.
 *
 * Like the example shop it knows W-Pay only by URL, API key and webhook secret. It keeps its own
 * tables in the SQLite file it is given (on the hosted demo, the same file W-Pay backs up).
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type Database from "better-sqlite3";
import express, { type Request, type Response, type Router } from "express";
import { parseWebhook, WPay, WPayError } from "../../sdk";

export interface MarketOptions {
  /** Where this server reaches W-Pay. */
  readonly wpayUrl: string;
  /** Where a browser reaches W-Pay. Empty when served from the same origin. */
  wpayPublicUrl: string;
  /** Where W-Pay reaches this marketplace for webhooks, including the path prefix. */
  readonly selfUrl: string;
  /** Path prefix the marketplace is mounted under, e.g. "/market". */
  basePath: string;
  /** The marketplace's own tables live here. */
  sql: Database.Database;
  /** Signs the platform up as a W-Pay merchant whose payouts (the platform's fee) go to `payoutAddress`. */
  signUp: (payoutAddress: string) => Promise<{ apiKey: string; webhookSecret: string }>;
  /** Where the platform's fee goes when no account of its own can be created (off testnet). */
  fallbackPlatformAddress: string | null;
  /** The platform's cut of every sale, in basis points (500 = 5 %). */
  feeBps: number;
  /** Testnet helpers: create and fund seller accounts with friendbot, read balances from Horizon. */
  testnet?: { horizonUrl: string; friendbotUrl: string };
  /** Open two sample shops on first start, so the market is not empty. Needs `testnet`. */
  seed?: boolean;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

interface Seller {
  id: string;
  name: string;
  payout_address: string;
  /** Only for accounts this demo created on testnet, so the seller can try collecting with it. */
  secret: string | null;
  token_hash: string;
  created_at: string;
}
interface Listing {
  id: string;
  seller_id: string;
  title: string;
  blurb: string;
  usd: string;
  created_at: string;
}
type OrderStatus = "AWAITING_PAYMENT" | "PART_PAID" | "PAID" | "EXPIRED";
interface Order {
  id: string;
  listing_id: string;
  seller_id: string;
  invoice_id: string;
  w_address: string;
  asset: string;
  amount: string;
  status: OrderStatus;
  seller_amount: string | null;
  platform_amount: string | null;
  payout_tx: string | null;
  payout_error: string | null;
  created_at: string;
}

const ORDER_MINUTES = 30;
const COOKIE = "market_seller";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS market_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS market_sellers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, payout_address TEXT NOT NULL, secret TEXT,
  token_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS market_listings (
  id TEXT PRIMARY KEY, seller_id TEXT NOT NULL REFERENCES market_sellers (id), title TEXT NOT NULL,
  blurb TEXT NOT NULL, usd TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS market_orders (
  id TEXT PRIMARY KEY, listing_id TEXT NOT NULL REFERENCES market_listings (id),
  seller_id TEXT NOT NULL REFERENCES market_sellers (id), invoice_id TEXT NOT NULL UNIQUE, w_address TEXT NOT NULL,
  asset TEXT NOT NULL, amount TEXT NOT NULL, status TEXT NOT NULL, seller_amount TEXT, platform_amount TEXT,
  payout_tx TEXT, payout_error TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_market_orders_seller ON market_orders (seller_id, created_at DESC);
`;

const SAMPLE_SHOPS = [
  {
    name: "Nova Prints",
    listings: [
      { title: "Nebula poster", blurb: "A2 print file, 300 dpi.", usd: "0.20" },
      { title: "Constellation cards", blurb: "12 printable postcards.", usd: "0.10" },
    ],
  },
  {
    name: "Lumen Leather",
    listings: [
      { title: "Card wallet pattern", blurb: "Cut-and-stitch PDF pattern.", usd: "0.30" },
      { title: "Key fob pattern", blurb: "Beginner pattern, 3 sizes.", usd: "0.15" },
    ],
  },
];

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
const short = (s: string, a = 6, b = 6): string => (s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s);
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const now = (): string => new Date().toISOString();
const usdOk = (v: string): boolean => /^\d{1,6}(\.\d{1,2})?$/.test(v) && Number(v) > 0;

const ICON =
  "data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 32 32%27%3E%3Crect width=%2732%27 height=%2732%27 rx=%277%27 fill=%27%23b4531f%27/%3E%3Ctext x=%2716%27 y=%2723%27 font-family=%27Arial%27 font-weight=%27700%27 font-size=%2720%27 fill=%27white%27 text-anchor=%27middle%27%3EM%3C/text%3E%3C/svg%3E";

const layout = (title: string, body: string, base: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="icon" href="${ICON}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Orbit Market</title>
<style>
  :root { color-scheme: light dark; --bg:#faf8f5; --ink:#1b1a17; --muted:#6b6760; --line:#e4dfd6; --panel:#fff; --accent:#b4531f; --ok:#0f7a4d; --warn:#9a5b00; }
  @media (prefers-color-scheme: dark) { :root { --bg:#121110; --ink:#efece6; --muted:#a39e95; --line:#2e2b27; --panel:#1b1a18; --accent:#f08a4b; --ok:#6fdca8; --warn:#f2b55c; } }
  * { box-sizing: border-box; } body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  header { border-bottom:1px solid var(--line); padding:14px 20px; display:flex; gap:16px; justify-content:space-between; align-items:baseline; flex-wrap:wrap; }
  header a { color:var(--ink); text-decoration:none; } header .brand { font-weight:800; } header nav { display:flex; gap:16px; font-size:14px; }
  main { max-width:860px; margin:0 auto; padding:28px 20px 64px; display:grid; gap:20px; }
  h1 { margin:0; font-size:26px; line-height:1.2; } h2 { margin:0; font-size:17px; } p { margin:0; } a { color:var(--accent); }
  .muted { color:var(--muted); font-size:14px; } .small { font-size:13px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:14px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; display:grid; gap:10px; align-content:start; min-width:0; }
  .price { font-weight:700; } .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  input,select,button { font:inherit; border-radius:8px; padding:8px 10px; border:1px solid var(--line); background:var(--panel); color:var(--ink); min-width:0; }
  button, .button { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:600; cursor:pointer; text-decoration:none; display:inline-block; }
  button.quiet { background:transparent; color:var(--accent); }
  form.stack { display:grid; gap:10px; } label { display:grid; gap:4px; font-size:14px; color:var(--muted); }
  .ok { color:var(--ok); font-weight:600; } .warn { color:var(--warn); } code, .mono { font:13px ui-monospace,Menlo,Consolas,monospace; word-break:break-all; }
  .points { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; }
  .points div { border-left:3px solid var(--accent); padding:2px 0 2px 12px; font-size:14px; }
  table { width:100%; border-collapse:collapse; font-size:14px; } th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.04em; } .scroll { overflow-x:auto; }
  pre { margin:0; padding:12px; background:var(--bg); border:1px solid var(--line); border-radius:8px; white-space:pre-wrap; word-break:break-all; font:12.5px ui-monospace,Menlo,Consolas,monospace; }
  .note { border:1px solid var(--line); border-radius:12px; padding:16px; display:grid; gap:10px; background:var(--panel); }
  .pill { display:inline-block; padding:1px 8px; border-radius:99px; font-size:12px; font-weight:600; border:1px solid var(--line); }
</style></head><body>
<header><a class="brand" href="${esc(base)}/">Orbit Market</a>
<nav><a href="${esc(base)}/">Shop</a><a href="${esc(base)}/sell">Sell here</a><a href="${esc(base)}/seller">Seller dashboard</a></nav></header>
<main>${body}</main></body></html>`;

export const createMarketplace = (opts: MarketOptions): Router => {
  const base = opts.basePath.replace(/\/$/, "");
  const log = opts.log ?? (() => {});
  const { sql } = opts;
  sql.exec(SCHEMA);

  const q = {
    state: sql.prepare<[string], { value: string }>("SELECT value FROM market_state WHERE key = ?"),
    setState: sql.prepare("INSERT INTO market_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    delState: sql.prepare("DELETE FROM market_state WHERE key = ?"),
    sellers: sql.prepare<[], Seller>("SELECT * FROM market_sellers ORDER BY created_at"),
    seller: sql.prepare<[string], Seller>("SELECT * FROM market_sellers WHERE id = ?"),
    firstByName: sql.prepare<[string], Seller>("SELECT * FROM market_sellers WHERE name = ? ORDER BY created_at LIMIT 1"),
    setTokenHash: sql.prepare("UPDATE market_sellers SET token_hash = ? WHERE id = ?"),
    insertSeller: sql.prepare(
      "INSERT INTO market_sellers (id, name, payout_address, secret, token_hash, created_at) VALUES (@id, @name, @payout_address, @secret, @token_hash, @created_at)",
    ),
    listings: sql.prepare<[], Listing & { seller_name: string }>(
      "SELECT l.*, s.name AS seller_name FROM market_listings l JOIN market_sellers s ON s.id = l.seller_id ORDER BY l.created_at DESC",
    ),
    listing: sql.prepare<[string], Listing>("SELECT * FROM market_listings WHERE id = ?"),
    sellerListings: sql.prepare<[string], Listing>("SELECT * FROM market_listings WHERE seller_id = ? ORDER BY created_at DESC"),
    insertListing: sql.prepare(
      "INSERT INTO market_listings (id, seller_id, title, blurb, usd, created_at) VALUES (@id, @seller_id, @title, @blurb, @usd, @created_at)",
    ),
    order: sql.prepare<[string], Order>("SELECT * FROM market_orders WHERE id = ?"),
    orderByInvoice: sql.prepare<[string], Order>("SELECT * FROM market_orders WHERE invoice_id = ?"),
    sellerOrders: sql.prepare<[string], Order & { title: string }>(
      "SELECT o.*, l.title FROM market_orders o JOIN market_listings l ON l.id = o.listing_id WHERE o.seller_id = ? ORDER BY o.created_at DESC LIMIT 50",
    ),
    unpaidOut: sql.prepare<[], Order>("SELECT * FROM market_orders WHERE status = 'PAID' AND payout_tx IS NULL"),
    insertOrder: sql.prepare(
      `INSERT INTO market_orders (id, listing_id, seller_id, invoice_id, w_address, asset, amount, status, created_at)
       VALUES (@id, @listing_id, @seller_id, @invoice_id, @w_address, @asset, @amount, 'AWAITING_PAYMENT', @created_at)`,
    ),
    setStatus: sql.prepare("UPDATE market_orders SET status = ? WHERE id = ?"),
    setPayout: sql.prepare(
      "UPDATE market_orders SET payout_tx = ?, seller_amount = ?, platform_amount = ?, payout_error = NULL WHERE id = ? AND payout_tx IS NULL",
    ),
    setPayoutError: sql.prepare("UPDATE market_orders SET payout_error = ? WHERE id = ? AND payout_tx IS NULL"),
  };

  /* ───────────── the platform's W-Pay account ───────────── */

  let creds: { apiKey: string; webhookSecret: string } | undefined;
  let signingUp: Promise<{ apiKey: string; webhookSecret: string }> | undefined;
  const credentials = async (): Promise<{ apiKey: string; webhookSecret: string }> => {
    if (creds) return creds;
    const saved = q.state.get("credentials");
    if (saved) {
      creds = JSON.parse(saved.value) as { apiKey: string; webhookSecret: string };
      return creds;
    }
    signingUp ??= platformAddress()
      .then((address) => opts.signUp(address))
      .finally(() => {
        signingUp = undefined;
      });
    const fresh = await signingUp;
    q.setState.run("credentials", JSON.stringify(fresh));
    creds = fresh;
    return fresh;
  };
  /** Runs `fn` with the platform's client; signs up again once if W-Pay no longer knows the key. */
  const withWPay = async <T>(fn: (wpay: WPay) => Promise<T>): Promise<T> => {
    const wpay = new WPay({ baseUrl: opts.wpayUrl, apiKey: (await credentials()).apiKey });
    try {
      return await fn(wpay);
    } catch (err) {
      if (!(err instanceof WPayError && err.status === 401)) throw err;
      creds = undefined;
      q.delState.run("credentials");
      return fn(new WPay({ baseUrl: opts.wpayUrl, apiKey: (await credentials()).apiKey }));
    }
  };

  /* ───────────── payouts: seller and platform, one transaction ───────────── */

  interface PayoutLine {
    to: string;
    amount: string;
    label?: string | null;
  }
  const recordPayout = (order: Order, txHash: string, breakdown: PayoutLine[]): void => {
    const seller = q.seller.get(order.seller_id);
    const mine = breakdown.find((l) => l.to === seller?.payout_address)?.amount ?? null;
    const platform = breakdown.find((l) => l.to !== seller?.payout_address)?.amount ?? null;
    q.setPayout.run(txHash, mine, platform, order.id);
  };
  const payOut = async (order: Order): Promise<void> => {
    try {
      const s = (await withWPay((w) => w.settle(order.invoice_id))) as { txHash?: string; breakdown?: PayoutLine[] };
      if (s.txHash) recordPayout(order, s.txHash, s.breakdown ?? []);
      log("market payout", { orderId: order.id, txHash: s.txHash });
    } catch (err) {
      // Already paid out (say, by an earlier attempt): the settled webhook carries the transaction.
      if (err instanceof WPayError && err.code === "NOTHING_TO_SETTLE") return;
      q.setPayoutError.run(err instanceof Error ? err.message : String(err), order.id);
      log("market payout failed", { orderId: order.id, error: err instanceof Error ? err.message : String(err) });
    }
  };
  // Payouts that failed (say, the network was busy) are tried again every minute.
  const retry = setInterval(() => {
    for (const o of q.unpaidOut.all()) void payOut(o);
  }, 60_000);
  retry.unref();

  /* ───────────── sellers ───────────── */

  const fundTestnet = async (address: string): Promise<void> => {
    if (!opts.testnet) return;
    const res = await fetch(`${opts.testnet.friendbotUrl}?addr=${encodeURIComponent(address)}`);
    if (!res.ok && res.status !== 400) throw new Error(`friendbot answered ${res.status}`); // 400: already funded
  };
  const accountExists = async (address: string): Promise<boolean | undefined> => {
    if (!opts.testnet) return undefined;
    try {
      const res = await fetch(`${opts.testnet.horizonUrl}/accounts/${address}`, { signal: AbortSignal.timeout(8000) });
      return res.ok;
    } catch {
      return undefined;
    }
  };
  const balance = async (address: string): Promise<string | null> => {
    if (!opts.testnet) return null;
    try {
      const res = await fetch(`${opts.testnet.horizonUrl}/accounts/${address}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const body = (await res.json()) as { balances: { asset_type: string; balance: string }[] };
      return body.balances.find((b) => b.asset_type === "native")?.balance ?? null;
    } catch {
      return null;
    }
  };
  /** The platform's own account, so its fee is visibly apart from the sellers' money. Created once. */
  const platformAddress = async (): Promise<string> => {
    const saved = q.state.get("platform_address");
    if (saved) return saved.value;
    if (opts.testnet) {
      const kp = Keypair.random();
      await fundTestnet(kp.publicKey());
      q.setState.run("platform_address", kp.publicKey());
      return kp.publicKey();
    }
    if (!opts.fallbackPlatformAddress) throw new Error("the marketplace needs an account to be paid its fee at");
    return opts.fallbackPlatformAddress;
  };
  const openShop = async (name: string, payoutAddress: string | null): Promise<{ seller: Seller; token: string }> => {
    let address = payoutAddress;
    let secret: string | null = null;
    if (!address) {
      const kp = Keypair.random();
      await fundTestnet(kp.publicKey());
      address = kp.publicKey();
      secret = kp.secret();
    } else if ((await accountExists(address)) === false) {
      // A payout can only reach an account that exists: on testnet, create it.
      await fundTestnet(address);
    }
    const token = randomBytes(24).toString("base64url");
    const seller: Seller = { id: randomUUID(), name, payout_address: address, secret, token_hash: sha256(token), created_at: now() };
    q.insertSeller.run(seller);
    return { seller, token };
  };
  const signedIn = (req: Request): Seller | undefined => {
    const raw = (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`));
    const [id, token] = decodeURIComponent(raw?.slice(COOKIE.length + 1) ?? "").split(":");
    if (!id || !token) return undefined;
    const seller = q.seller.get(id);
    if (!seller) return undefined;
    const a = Buffer.from(seller.token_hash, "hex");
    const b = Buffer.from(sha256(token), "hex");
    return a.length === b.length && timingSafeEqual(a, b) ? seller : undefined;
  };
  const signIn = (res: Response, seller: Seller, token: string): void => {
    res.setHeader(
      "set-cookie",
      `${COOKIE}=${encodeURIComponent(`${seller.id}:${token}`)}; Path=${base || "/"}; HttpOnly; SameSite=Lax; Max-Age=31536000`,
    );
  };

  /* ───────────── sample shops ───────────── */

  /** Sample shops anyone may look around in as the seller (testnet demo only): seller id -> token. */
  const sampleLogins = (): Record<string, string> => JSON.parse(q.state.get("sample_logins")?.value ?? "{}") as Record<string, string>;
  const sampleShops = (): Seller[] =>
    Object.keys(sampleLogins())
      .map((id) => q.seller.get(id))
      .filter((s): s is Seller => s !== undefined);

  if (opts.seed && opts.testnet) {
    const seed = async (): Promise<void> => {
      const logins = sampleLogins();
      if (q.sellers.all().length === 0) {
        for (const shop of SAMPLE_SHOPS) {
          const { seller, token } = await openShop(shop.name, null);
          logins[seller.id] = token;
          for (const l of shop.listings) q.insertListing.run({ id: randomUUID(), seller_id: seller.id, ...l, created_at: now() });
        }
        log("market seeded", { shops: SAMPLE_SHOPS.length });
      } else if (Object.keys(logins).length === 0) {
        // Sample shops opened before they had a public login: give each a new one.
        for (const shop of SAMPLE_SHOPS) {
          const seller = q.firstByName.get(shop.name);
          if (!seller?.secret) continue;
          const token = randomBytes(24).toString("base64url");
          q.setTokenHash.run(sha256(token), seller.id);
          logins[seller.id] = token;
        }
      }
      q.setState.run("sample_logins", JSON.stringify(logins));
    };
    const attempt = (n: number): void => {
      seed().catch((err: unknown) => {
        log("market seeding failed", { error: err instanceof Error ? err.message : String(err), attempt: n });
        if (n < 5) setTimeout(() => attempt(n + 1), 30_000).unref();
      });
    };
    setTimeout(() => attempt(1), 2_000).unref();
  }

  /* ───────────── routes ───────────── */

  const router = express.Router();
  const html = (res: Response, title: string, body: string, status = 200): void => {
    res
      .status(status)
      .type("html")
      .send(layout(title, body, base));
  };
  const feePct = opts.feeBps / 100;

  // W-Pay calls this. Nothing in the body is trusted before the signature is checked.
  router.post("/webhook", express.raw({ type: "*/*", limit: "100kb" }), async (req: Request, res: Response) => {
    let event: ReturnType<typeof parseWebhook>;
    try {
      const { webhookSecret } = await credentials();
      event = parseWebhook(webhookSecret, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.headers["x-signature-256"]);
    } catch {
      return void res.status(401).json({ ok: false });
    }
    const order = q.orderByInvoice.get(event.invoice.id);
    if (order && event.type === "invoice.status_changed") {
      const paid = event.invoice.status === "PAID" || event.invoice.status === "OVERPAID";
      if (paid && order.status !== "PAID") {
        q.setStatus.run("PAID", order.id);
        void payOut(order); // seller and platform paid by the contract, together
      } else if (!paid && order.status === "AWAITING_PAYMENT") q.setStatus.run("PART_PAID", order.id);
    }
    if (order && event.type === "invoice.settled") {
      const s = event.settlement as { txHash?: string; breakdown?: PayoutLine[] } | undefined;
      if (s?.txHash) recordPayout(order, s.txHash, s.breakdown ?? []);
    }
    res.json({ ok: true });
  });

  router.get("/", (_req, res) => {
    const listings = q.listings.all();
    const cards = listings.length
      ? listings
          .map(
            (l) => `<div class="card"><div><b>${esc(l.title)}</b><div class="muted small">by ${esc(l.seller_name)}</div></div>
      <span class="muted">${esc(l.blurb)}</span><span class="price">$${esc(l.usd)}</span>
      <form method="post" action="${base}/buy/${esc(l.id)}" class="row"><select name="asset" aria-label="Pay with"><option>XLM</option><option>USDC</option></select><button>Buy</button></form></div>`,
          )
          .join("")
      : `<div class="card muted">No listings yet. ${opts.seed ? "The sample shops are being set up: reload in a moment, or " : ""}<a href="${base}/sell">open the first shop</a>.</div>`;
    html(
      res,
      "Shop",
      `<h1>A marketplace that cannot run off with the sellers' money</h1>
      <p class="muted">Every order gets its own payment address on Stellar. The address itself says who is paid: the seller ${100 - feePct}%, Orbit Market ${feePct}%. The W-Pay treasury contract pays both in one transaction when the order is paid, and if Orbit Market ever disappeared, sellers could collect what they are owed with their own key.</p>
      <div class="points"><div><b>No memo, no mix-ups.</b> The address is unique to the order.</div><div><b>Split by the contract.</b> Seller and platform paid together, or neither.</div><div><b>Sellers can check.</b> Each order's terms are readable on chain.</div></div>
      ${
        sampleShops().length
          ? `<p class="muted small">See the seller's side without opening a shop: look around as ${sampleShops()
              .map((sh) => `<a href="${base}/seller/sample/${esc(sh.id)}">${esc(sh.name)}</a>`)
              .join(" or ")}.</p>`
          : ""
      }
      <h2>Listings</h2><div class="grid">${cards}</div>
      <p class="muted small">Stellar testnet. Prices in dollars at a fixed demo rate. <a href="${base}/sell">Open your own shop</a> and sell something in a minute.</p>`,
    );
  });

  router.post("/buy/:listingId", express.urlencoded({ extended: false, limit: "10kb" }), async (req, res) => {
    const listing = q.listing.get(req.params.listingId);
    if (!listing) return html(res, "Not found", "<h1>No such listing</h1>", 404);
    const seller = q.seller.get(listing.seller_id);
    if (!seller) return html(res, "Not found", "<h1>No such shop</h1>", 404);
    const asset = req.body?.asset === "USDC" ? "USDC" : "XLM";
    const id = randomUUID();
    try {
      const invoice = await withWPay((w) =>
        w.createInvoice({
          orderRef: `${listing.title} · ${seller.name} · order ${id.slice(0, 8)}`,
          asset,
          fiatAmount: listing.usd,
          fiatCurrency: "USD",
          expiresInMinutes: ORDER_MINUTES,
          webhookUrl: `${opts.selfUrl}/webhook`,
          // The seller's share. The platform, as the merchant, receives the rest: its fee.
          splits: [{ to: seller.payout_address, bps: 10_000 - opts.feeBps, label: "seller" }],
        }),
      );
      q.insertOrder.run({
        id,
        listing_id: listing.id,
        seller_id: seller.id,
        invoice_id: invoice.id,
        w_address: invoice.wAddress,
        asset,
        amount: invoice.expectedAmount,
        created_at: now(),
      });
      res.redirect(303, `${base}/order/${id}`);
    } catch (err) {
      const why = err instanceof WPayError ? err.message : "the payment service could not be reached";
      html(res, "Sorry", `<h1>We could not start your order</h1><p class="muted">${esc(why)}</p>`, 502);
    }
  });

  const orderState = (order: Order): Order => {
    if (order.status !== "PAID" && order.status !== "EXPIRED" && Date.now() > Date.parse(order.created_at) + ORDER_MINUTES * 60_000) {
      q.setStatus.run("EXPIRED", order.id);
      return { ...order, status: "EXPIRED" };
    }
    return order;
  };

  router.get("/order/:id/status", (req, res) => {
    const found = q.order.get(req.params.id);
    if (!found) return void res.status(404).json({ error: "no such order" });
    const o = orderState(found);
    res.json({ status: o.status, sellerAmount: o.seller_amount, platformAmount: o.platform_amount, payoutTx: o.payout_tx });
  });

  router.get("/order/:id", (req, res) => {
    const order = q.order.get(req.params.id);
    if (!order) return html(res, "Not found", "<h1>No such order</h1>", 404);
    const listing = q.listing.get(order.listing_id);
    const seller = q.seller.get(order.seller_id);
    html(
      res,
      "Your order",
      `<h1>${esc(listing?.title)}</h1>
      <p>$${esc(listing?.usd)} · ${esc(order.amount)} ${esc(order.asset)}, sold by <b>${esc(seller?.name)}</b></p>
      <div class="note"><div class="small muted">This order's payment address. It pays ${esc(seller?.name)} ${100 - feePct}% and Orbit Market ${feePct}%, and nobody can change that after you pay:</div>
      <code>${esc(order.w_address)}</code></div>
      <div id="pay"><script src="${esc(opts.wpayPublicUrl)}/embed.js" data-invoice="${esc(order.invoice_id)}" data-label="Pay with Stellar"></script></div>
      <p id="state" class="muted" role="status">Waiting for payment…</p>
      <script>
        const state = document.getElementById("state");
        const tick = async () => {
          const o = await fetch("${base}/order/${esc(order.id)}/status").then((r) => r.json()).catch(() => null);
          if (!o) return;
          if (o.status === "PAID") {
            document.getElementById("pay").hidden = true;
            state.className = "ok";
            state.textContent = o.payoutTx
              ? "Paid. In one transaction the contract paid ${esc(seller?.name)} " + o.sellerAmount + " ${esc(order.asset)} and Orbit Market " + o.platformAmount + " ${esc(order.asset)}."
              : "Paid. The seller's payout is on its way…";
            if (o.payoutTx) {
              const a = document.createElement("a"); a.href = "https://stellar.expert/explorer/testnet/tx/" + o.payoutTx; a.target = "_blank"; a.rel = "noopener";
              a.textContent = " See the payout ↗"; state.append(a); clearInterval(timer);
            }
          } else if (o.status === "PART_PAID") state.textContent = "Part of the price has arrived. Waiting for the rest…";
          else if (o.status === "EXPIRED") { state.textContent = "This order expired. Anything sent to it now is refunded automatically."; clearInterval(timer); }
        };
        const timer = setInterval(tick, 2500); tick();
      </script>`,
    );
  });

  router.get("/sell", (req, res) => {
    const current = signedIn(req);
    html(
      res,
      "Sell here",
      `<h1>Open a shop</h1>
      <p class="muted">You are paid ${100 - feePct}% of every sale, straight from the W-Pay treasury contract, in the same transaction that pays Orbit Market its ${feePct}%. You do not have to trust us to forward your money.</p>
      ${current ? `<p class="muted">You are signed in as <b>${esc(current.name)}</b>. <a href="${base}/seller">Go to your dashboard</a>.</p>` : ""}
      <form method="post" action="${base}/sell" class="card stack">
        <label>Shop name<input name="name" required maxlength="40" placeholder="e.g. Nova Prints"></label>
        <label>Your Stellar address (G…), where sales are paid
          <input name="payout" class="mono" maxlength="56" placeholder="G…  ${opts.testnet ? "(leave empty and we create a testnet account for you)" : ""}"></label>
        <button>Open my shop</button>
      </form>`,
    );
  });

  router.post("/sell", express.urlencoded({ extended: false, limit: "10kb" }), async (req, res) => {
    const name = String(req.body?.name ?? "")
      .trim()
      .slice(0, 40);
    const payout = String(req.body?.payout ?? "").trim();
    if (!name) return html(res, "Sell here", `<h1>Your shop needs a name</h1><p><a href="${base}/sell">Back</a></p>`, 400);
    if (payout && !StrKey.isValidEd25519PublicKey(payout))
      return html(
        res,
        "Sell here",
        `<h1>That is not a Stellar account address</h1><p class="muted">It should start with G and be 56 characters long.</p><p><a href="${base}/sell">Back</a></p>`,
        400,
      );
    if (!payout && !opts.testnet) return html(res, "Sell here", `<h1>Enter the address you want to be paid at</h1>`, 400);
    try {
      const { seller, token } = await openShop(name, payout || null);
      signIn(res, seller, token);
      res.redirect(303, `${base}/seller?new=1&key=${encodeURIComponent(`${seller.id}:${token}`)}`);
    } catch (err) {
      html(res, "Sorry", `<h1>We could not open your shop</h1><p class="muted">${esc(err instanceof Error ? err.message : err)}</p>`, 502);
    }
  });

  // A sample shop, open to anyone who wants to see the seller's side (testnet demo only).
  router.get("/seller/sample/:id", (req, res) => {
    const token = sampleLogins()[req.params.id];
    const seller = token ? q.seller.get(req.params.id) : undefined;
    if (!seller || !token) return html(res, "Not found", "<h1>No such sample shop</h1>", 404);
    signIn(res, seller, token);
    res.redirect(303, `${base}/seller`);
  });

  // A seller's private link: signs this browser in.
  router.get("/seller/login/:key", (req, res) => {
    const [id, token] = req.params.key.split(":");
    const seller = id ? q.seller.get(id) : undefined;
    if (!seller || !token || sha256(token) !== seller.token_hash) return html(res, "Sign in", "<h1>That link is not valid</h1>", 401);
    signIn(res, seller, token);
    res.redirect(303, `${base}/seller`);
  });

  router.post("/seller/listings", express.urlencoded({ extended: false, limit: "10kb" }), (req, res) => {
    const seller = signedIn(req);
    if (!seller) return res.redirect(303, `${base}/sell`);
    const title = String(req.body?.title ?? "")
      .trim()
      .slice(0, 60);
    const blurb = String(req.body?.blurb ?? "")
      .trim()
      .slice(0, 120);
    const usd = String(req.body?.usd ?? "").trim();
    if (!title || !usdOk(usd))
      return html(
        res,
        "Seller",
        `<h1>A listing needs a title and a price in dollars, like 0.25</h1><p><a href="${base}/seller">Back</a></p>`,
        400,
      );
    q.insertListing.run({ id: randomUUID(), seller_id: seller.id, title, blurb, usd, created_at: now() });
    res.redirect(303, `${base}/seller`);
  });

  // What the contract itself holds for one of this seller's orders: who it pays, and in what shares.
  router.get("/seller/orders/:id/onchain", async (req, res) => {
    const seller = signedIn(req);
    const order = q.order.get(req.params.id);
    if (!seller || !order || order.seller_id !== seller.id) return void res.status(404).json({ error: "no such order" });
    try {
      res.json(await withWPay((w) => w.onchainRecord(order.invoice_id)));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/seller", async (req, res) => {
    const seller = signedIn(req);
    if (!seller)
      return html(
        res,
        "Seller dashboard",
        `<h1>Seller dashboard</h1><p class="muted">Open a shop first, or use the private link you were given when you opened it.</p><p><a class="button" href="${base}/sell">Open a shop</a></p>`,
      );
    const listings = q.sellerListings.all(seller.id);
    const orders = q.sellerOrders.all(seller.id).map((o) => ({ ...orderState(o), title: o.title }));
    const bal = await balance(seller.payout_address);
    const earned = orders.filter((o) => o.seller_amount).length;
    const fresh = req.query.new === "1" && typeof req.query.key === "string" ? req.query.key : null;
    const privateLink = fresh ? `${req.protocol}://${req.get("host")}${base}/seller/login/${encodeURIComponent(fresh)}` : null;
    const owed = orders.find((o) => o.status === "PAID");
    const statusPill = (o: Order): string =>
      o.status === "PAID"
        ? `<span class="pill ok">paid</span>`
        : o.status === "EXPIRED"
          ? `<span class="pill muted">expired</span>`
          : `<span class="pill warn">${o.status === "PART_PAID" ? "part paid" : "awaiting payment"}</span>`;
    html(
      res,
      "Seller dashboard",
      `<h1>${esc(seller.name)}</h1>
      ${seller.id in sampleLogins() ? `<p class="muted small">A sample shop that anyone can look around in. <a href="${base}/sell">Open your own</a> to sell something.</p>` : ""}
      ${privateLink ? `<div class="note"><b>Your shop is open.</b><span class="small">Keep this private link: it signs you back in from any browser.</span><code>${esc(privateLink)}</code></div>` : ""}
      <div class="card"><div class="row" style="justify-content:space-between"><span class="muted">You are paid at</span>
        <a class="mono" target="_blank" rel="noopener" href="https://stellar.expert/explorer/testnet/account/${esc(seller.payout_address)}">${esc(short(seller.payout_address, 8, 8))} ↗</a></div>
        ${bal !== null ? `<div class="row" style="justify-content:space-between"><span class="muted">Balance on testnet</span><b>${esc(Number(bal).toLocaleString("en-US", { maximumFractionDigits: 7 }))} XLM</b></div>` : ""}
        <div class="row" style="justify-content:space-between"><span class="muted">Your share of each sale</span><b>${100 - feePct}%</b></div>
        <div class="row" style="justify-content:space-between"><span class="muted">Orders paid out to you</span><b>${earned}</b></div></div>

      <h2>Orders</h2>
      ${
        orders.length
          ? `<div class="scroll"><table><thead><tr><th>Item</th><th>Price</th><th>Status</th><th>You received</th><th>In the contract</th></tr></thead><tbody>
        ${orders
          .map(
            (
              o,
            ) => `<tr><td>${esc(o.title)}<div class="muted small">${esc(new Date(o.created_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }))} UTC</div></td>
          <td>${esc(o.amount)} ${esc(o.asset)}</td><td>${statusPill(o)}</td>
          <td>${o.payout_tx ? `<b>${esc(o.seller_amount ?? "?")} ${esc(o.asset)}</b><div><a class="small" target="_blank" rel="noopener" href="https://stellar.expert/explorer/testnet/tx/${esc(o.payout_tx)}">payout ↗</a></div>` : o.status === "PAID" ? `<span class="muted small">${o.payout_error ? `retrying: ${esc(o.payout_error.slice(0, 60))}` : "on its way"}</span>` : "—"}</td>
          <td>${o.status === "PAID" || o.status === "PART_PAID" ? `<button class="quiet" type="button" data-onchain="${esc(o.id)}">Check the record</button><div class="small" id="rec-${esc(o.id)}"></div>` : "—"}</td></tr>`,
          )
          .join("")}</tbody></table></div>`
          : `<p class="muted">No orders yet. Your listings are on <a href="${base}/">the market</a>; buy one yourself to see the whole flow.</p>`
      }

      <h2>Add a listing</h2>
      <form method="post" action="${base}/seller/listings" class="card stack">
        <label>Title<input name="title" required maxlength="60"></label>
        <label>Short description<input name="blurb" maxlength="120"></label>
        <label>Price in US dollars<input name="usd" required inputmode="decimal" placeholder="0.25"></label>
        <button>Add listing</button>
      </form>
      ${listings.length ? `<div class="grid">${listings.map((l) => `<div class="card"><b>${esc(l.title)}</b><span class="muted small">${esc(l.blurb)}</span><span class="price">$${esc(l.usd)}</span></div>`).join("")}</div>` : ""}

      <div class="note"><h2>If Orbit Market disappeared tomorrow</h2>
        <p class="small">Your money does not wait in our account. It waits in the W-Pay treasury contract, under each order's terms, which name your address and your share. Neither we nor W-Pay can pay it to anyone else. If the service that runs the treasury went silent (14 days on this demo's treasury), you could collect what your orders are owed yourself, signing with your own key:</p>
        <pre>git clone https://github.com/Sandip1608/W-Pay && cd W-Pay && npm install
RECIPIENT_SECRET=${seller.secret ? esc(seller.secret) : "S…your secret key"} npm run collect -- ${esc(owed?.w_address ?? "W…the order's address")}</pre>
        ${seller.secret ? `<p class="muted small">This shop's account was created for you on testnet, so its secret key is shown here. Never share a real one.</p>` : ""}
        <p class="small">Want to see it happen now rather than in 14 days? <a href="/lab">The lab</a> runs the same contract with the operator's key thrown away and a five-minute wait.</p></div>
      <script>
        for (const b of document.querySelectorAll("[data-onchain]")) b.addEventListener("click", async () => {
          const out = document.getElementById("rec-" + b.dataset.onchain);
          out.textContent = "Reading the contract…";
          try {
            const r = await fetch("${base}/seller/orders/" + b.dataset.onchain + "/onchain").then((x) => x.json());
            if (!r.recorded) { out.textContent = "Not recorded in the contract yet."; return; }
            const me = ${JSON.stringify(seller.payout_address)};
            out.replaceChildren(...r.recipients.map((x) => { const d = document.createElement("div");
              d.textContent = (x.to === me ? "You" : x.to.slice(0, 6) + "… (Orbit Market)") + ": " + x.percent + "%"; if (x.to === me) d.className = "ok"; return d; }));
            const s = document.createElement("div"); s.className = "muted";
            s.textContent = "credited " + r.credited + ", paid out " + r.paidOut + (Number(r.owedToRecipients) > 0 ? ", still owed " + r.owedToRecipients : "");
            out.append(s);
          } catch { out.textContent = "Could not read the contract just now."; }
        });
      </script>`,
    );
  });

  return router;
};
