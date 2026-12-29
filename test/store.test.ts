import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";

process.env.LOG_SILENT = "1";
delete process.env.TREASURY_ADMIN_SECRET;
// A local .env may run the watchtower inside the server; tests never do.
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
// The shop signs up with the server's demo account as its payout address.
process.env.DEMO_PAYER_SECRET = Keypair.random().secret();

// The example shop mounted on a W-Pay server, used over HTTP like a browser and like W-Pay's webhooks would.
const server = createApp(
  loadConfig({
    TREASURY_CONTRACT_ID: StrKey.encodeContract(crypto.randomBytes(32)),
    DB_PATH: ":memory:",
    STELLAR_RPC_URL: "http://127.0.0.1:9",
    PRICE_STATIC: JSON.stringify({ XLM: { USD: 0.125 }, USDC: { USD: 1 } }),
    DEMO_STORE: "true",
    PORT: "0",
  }),
);
let base = "";

before(async () => {
  // start() also starts the poller; it only logs that the RPC is unreachable.
  base = `http://127.0.0.1:${await server.start()}`;
});
after(async () => server.stop());

const post = (url: string, form: Record<string, string> = {}) =>
  fetch(base + url, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });

const sign = (secret: string, body: string): string => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

test("the shop lists its products and the membership", async () => {
  const res = await fetch(`${base}/store/`);
  const html = await res.text();
  assert.equal(res.status, 200);
  for (const text of ["Printable star map", "Soroban field notes", "/store/buy/icon-pack", "/store/join"])
    assert.ok(html.includes(text), text);
});

test("buying creates a W-Pay invoice priced in dollars, and only a signed webhook releases the goods", async () => {
  const bought = await post("/store/buy/soroban-notes", { asset: "XLM" });
  assert.equal(bought.status, 303);
  const orderPath = bought.headers.get("location") ?? "";
  assert.match(orderPath, /^\/store\/order\/[0-9a-f-]{36}$/);

  const html = await (await fetch(base + orderPath)).text();
  const invoiceId = /data-invoice="([^"]+)"/.exec(html)?.[1] ?? "";
  // 0.25 USD at 0.125 USD per XLM.
  assert.ok(html.includes("2 XLM"), "price converted at the locked rate");
  const invoice = server.db.getInvoice(invoiceId);
  assert.ok(invoice?.merchant_id);
  assert.equal(invoice.expected_amount, "20000000");
  const merchant = server.db.getMerchant(invoice.merchant_id);
  assert.equal(merchant?.name, "Orbit Supply");

  const status = async () => (await (await fetch(`${base}${orderPath}/status`)).json()) as { status: string; licenceKey: string | null };
  assert.deepEqual(await status(), { status: "AWAITING_PAYMENT", licenceKey: null });

  const event = (invoiceStatus: string) =>
    JSON.stringify({
      type: "invoice.status_changed",
      createdAt: new Date().toISOString(),
      invoice: { id: invoiceId, orderRef: "x", status: invoiceStatus },
    });
  const deliver = (body: string, signature: string) =>
    fetch(`${base}/store/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-signature-256": signature }, body });

  // Forged: right shape, wrong secret. Nothing is released.
  assert.equal((await deliver(event("PAID"), sign("not-the-secret", event("PAID")))).status, 401);
  assert.equal((await status()).licenceKey, null);

  const secret = merchant?.webhook_secret ?? "";
  const part = event("UNDERPAID");
  assert.equal((await deliver(part, sign(secret, part))).status, 200);
  assert.deepEqual(await status(), { status: "PART_PAID", licenceKey: null });

  const paid = event("PAID");
  assert.equal((await deliver(paid, sign(secret, paid))).status, 200);
  const first = await status();
  assert.equal(first.status, "PAID");
  assert.match(first.licenceKey ?? "", /^ORBIT-[0-9A-F]{16}$/);
  // Delivered twice: the same key, not a second one.
  await deliver(paid, sign(secret, paid));
  assert.equal((await status()).licenceKey, first.licenceKey);
});

test("joining creates a subscription, and the members' page stays shut until it is paid", async () => {
  const joined = await post("/store/join");
  assert.equal(joined.status, 303);
  const memberPath = joined.headers.get("location") ?? "";
  const subId = memberPath.split("/").pop() ?? "";
  assert.ok(server.db.getSubscription(subId));
  const html = await (await fetch(base + memberPath)).text();
  assert.ok(html.includes("not started yet"));
  assert.ok(html.includes(`/subscribe/${subId}`));
  assert.ok(!html.includes("This month's letter"));
});

test("unknown products, orders and memberships are 404", async () => {
  assert.equal((await post("/store/buy/nope")).status, 404);
  assert.equal((await fetch(`${base}/store/order/nope`)).status, 404);
  assert.equal((await fetch(`${base}/store/member/nope`)).status, 404);
});
