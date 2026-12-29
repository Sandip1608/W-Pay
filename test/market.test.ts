import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";

process.env.LOG_SILENT = "1";
delete process.env.TREASURY_ADMIN_SECRET;
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
// Off testnet helpers, the platform's fee goes to the server's demo account.
const PLATFORM = Keypair.random();
process.env.DEMO_PAYER_SECRET = PLATFORM.secret();

// Orbit Market mounted on a W-Pay server, used over HTTP like a browser and like W-Pay's webhooks.
const server = createApp(
  loadConfig({
    TREASURY_CONTRACT_ID: StrKey.encodeContract(crypto.randomBytes(32)),
    DB_PATH: ":memory:",
    STELLAR_RPC_URL: "http://127.0.0.1:9",
    PRICE_STATIC: JSON.stringify({ XLM: { USD: 0.125 }, USDC: { USD: 1 } }),
    DEMO_STORE: "true",
    MARKET_TESTNET_HELPERS: "false", // no friendbot, no Horizon: no network in tests
    MARKET_FEE_BPS: "500",
    PORT: "0",
  }),
);
let base = "";
before(async () => {
  base = `http://127.0.0.1:${await server.start()}`;
});
after(async () => server.stop());

const form = (url: string, body: Record<string, string>, cookie = "") =>
  fetch(base + url, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(body),
  });
const get = (url: string, cookie = "") => fetch(base + url, { headers: cookie ? { cookie } : {} });
const sign = (secret: string, body: string): string => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
const cookieOf = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

const openShop = async (name: string) => {
  const address = Keypair.random().publicKey();
  const res = await form("/market/sell", { name, payout: address });
  assert.equal(res.status, 303);
  const cookie = cookieOf(res);
  assert.match(cookie, /^market_seller=/);
  return { address, cookie, location: res.headers.get("location") ?? "" };
};

test("a seller opens a shop, lists an item, and a buyer's order is bound to the seller's share", async () => {
  const shop = await openShop("Nova Prints");
  assert.match(shop.location, /^\/market\/seller\?new=1&key=/);
  const dashboard = await (await get(shop.location, shop.cookie)).text();
  assert.ok(dashboard.includes("Your shop is open"), "private sign-in link shown once");

  assert.equal((await form("/market/seller/listings", { title: "Nebula poster", blurb: "A2", usd: "0.25" }, shop.cookie)).status, 303);
  const home = await (await get("/market/")).text();
  const listingId = /\/market\/buy\/([0-9a-f-]{36})/.exec(home)?.[1] ?? "";
  assert.ok(home.includes("Nebula poster") && home.includes("by Nova Prints"));

  const bought = await form(`/market/buy/${listingId}`, { asset: "XLM" });
  assert.equal(bought.status, 303);
  const orderPath = bought.headers.get("location") ?? "";
  const page = await (await get(orderPath)).text();
  const invoiceId = /data-invoice="([^"]+)"/.exec(page)?.[1] ?? "";
  const invoice = server.db.getInvoice(invoiceId);
  assert.ok(invoice);
  // 0.25 USD at 0.125 USD per XLM.
  assert.equal(invoice.expected_amount, "20000000");
  assert.ok(page.includes(invoice.w_address), "the order page shows the address the buyer pays");
  // The address pays the seller 95 % and the platform (the merchant) the rest: its 5 % fee.
  assert.deepEqual(JSON.parse(invoice.splits ?? "[]"), [{ to: shop.address, bps: 9500, label: "seller" }]);
  assert.equal(server.db.getMerchant(invoice.merchant_id ?? "")?.payout_address, PLATFORM.publicKey());

  const status = async () => (await (await get(`${orderPath}/status`)).json()) as { status: string };
  assert.equal((await status()).status, "AWAITING_PAYMENT");

  const secret = server.db.getMerchant(invoice.merchant_id ?? "")?.webhook_secret ?? "";
  const event = JSON.stringify({
    type: "invoice.status_changed",
    createdAt: "",
    invoice: { id: invoiceId, orderRef: "x", status: "PAID" },
  });
  const deliver = (sig: string) =>
    fetch(`${base}/market/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature-256": sig },
      body: event,
    });
  assert.equal((await deliver(sign("forged", event))).status, 401);
  assert.equal((await status()).status, "AWAITING_PAYMENT");
  assert.equal((await deliver(sign(secret, event))).status, 200);
  assert.equal((await status()).status, "PAID");

  // The payout's breakdown, as W-Pay reports it, is what the seller sees.
  const settled = JSON.stringify({
    type: "invoice.settled",
    createdAt: "",
    invoice: { id: invoiceId, orderRef: "x", status: "PAID" },
    settlement: {
      txHash: "ab".repeat(32),
      breakdown: [
        { to: shop.address, amount: "1.9", label: "seller" },
        { to: PLATFORM.publicKey(), amount: "0.1", label: "merchant" },
      ],
    },
  });
  await fetch(`${base}/market/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature-256": sign(secret, settled) },
    body: settled,
  });
  const after = (await (await get(`${orderPath}/status`)).json()) as { sellerAmount: string; platformAmount: string; payoutTx: string };
  assert.deepEqual([after.sellerAmount, after.platformAmount, after.payoutTx], ["1.9", "0.1", "ab".repeat(32)]);
  const mine = await (await get("/market/seller", shop.cookie)).text();
  assert.ok(mine.includes("1.9 XLM"), "the seller's dashboard shows what it received");
});

test("a seller sees only their own orders, and nobody else can read them", async () => {
  const a = await openShop("Shop A");
  const b = await openShop("Shop B");
  await form("/market/seller/listings", { title: "Only A sells this", usd: "0.1" }, a.cookie);
  const listingId =
    server.db.sql.prepare<[string], { id: string }>("SELECT id FROM market_listings WHERE title = ?").get("Only A sells this")?.id ?? "";
  assert.ok((await (await get("/market/")).text()).includes(`/market/buy/${listingId}`), "listed on the market");
  const bought = await form(`/market/buy/${listingId}`, { asset: "XLM" });
  assert.equal(bought.status, 303, "the order was really placed");
  const orderId = (bought.headers.get("location") ?? "").split("/").pop() ?? "";
  assert.match(orderId, /^[0-9a-f-]{36}$/);
  assert.equal((await get(`/market/seller/orders/${orderId}/onchain`, a.cookie)).status === 404, false, "A can read its own order");
  assert.ok(!(await (await get("/market/seller", b.cookie)).text()).includes("Only A sells this"));
  assert.equal((await get(`/market/seller/orders/${orderId}/onchain`, b.cookie)).status, 404);
  assert.equal((await get(`/market/seller/orders/${orderId}/onchain`)).status, 404);
  // A forged cookie for A's id signs nobody in.
  const [, id] = /market_seller=([^%]+)/.exec(a.cookie) ?? [];
  assert.ok(!(await (await get("/market/seller", `market_seller=${id}%3Aguess`)).text()).includes("Shop A"));
});

test("bad input is refused with a clear message", async () => {
  assert.equal((await form("/market/sell", { name: "X", payout: "GNOTANADDRESS" })).status, 400);
  assert.equal((await form("/market/sell", { name: "", payout: Keypair.random().publicKey() })).status, 400);
  // Off testnet there is no account to create: an address is required.
  assert.equal((await form("/market/sell", { name: "No address" })).status, 400);
  const shop = await openShop("Prices");
  assert.equal((await form("/market/seller/listings", { title: "Free?", usd: "0" }, shop.cookie)).status, 400);
  assert.equal((await form("/market/seller/listings", { title: "Too precise", usd: "0.123" }, shop.cookie)).status, 400);
  assert.equal((await form("/market/buy/nope", { asset: "XLM" })).status, 404);
  assert.equal((await get("/market/order/nope")).status, 404);
});

test("a sample shop can be looked around in by anyone, and only a sample shop", async () => {
  const shop = await openShop("Sample Shop");
  const id = decodeURIComponent(shop.cookie.split("=")[1] ?? "").split(":")[0] ?? "";
  const token = decodeURIComponent(shop.cookie.split("=")[1] ?? "").split(":")[1] ?? "";
  // Not a sample shop yet: no public way in.
  assert.equal((await fetch(`${base}/market/seller/sample/${id}`, { redirect: "manual" })).status, 404);
  server.db.sql
    .prepare("INSERT INTO market_state (key, value) VALUES ('sample_logins', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify({ [id]: token }));
  assert.ok((await (await get("/market/")).text()).includes(`/market/seller/sample/${id}`), "linked from the market");
  const entered = await fetch(`${base}/market/seller/sample/${id}`, { redirect: "manual" });
  assert.equal(entered.status, 303);
  const page = await (await get("/market/seller", cookieOf(entered))).text();
  assert.ok(page.includes("Sample Shop") && page.includes("A sample shop that anyone can look around in"));
});
