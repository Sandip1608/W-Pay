import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";

process.env.LOG_SILENT = "1";

// The HTTP layer only: the app is served without starting the poller, so no network is needed.
const TREASURY = StrKey.encodeContract(crypto.randomBytes(32));
const USDC = StrKey.encodeContract(crypto.randomBytes(32));
const FEE_ADDRESS = Keypair.random().publicKey();
const config = loadConfig({
  TREASURY_CONTRACT_ID: TREASURY,
  USDC_CONTRACT_ID: USDC,
  DB_PATH: ":memory:",
  STELLAR_RPC_URL: "http://127.0.0.1:9",
  PLATFORM_FEE_ADDRESS: FEE_ADDRESS,
  PLATFORM_FEE_BPS: "250",
  PRICE_STATIC: JSON.stringify({ XLM: { USD: 0.125, EUR: 0.1 }, USDC: { USD: 1 } }),
  PAYWALL_PRICE: "0.05",
});
const server = createApp(config);
let base = "";
let http: ReturnType<typeof server.app.listen>;

before(async () => {
  await new Promise<void>((r) => {
    http = server.app.listen(0, "127.0.0.1", () => r());
  });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => http.close(() => r()));
  server.db.close();
});

const call = async (method: string, url: string, body?: unknown, key?: string, extra: Record<string, string> = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test helper for arbitrary JSON response bodies
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, type: res.headers.get("content-type") ?? "" };
};
const signup = async (name: string) =>
  (await call("POST", "/api/merchants", { name, payoutAddress: Keypair.random().publicKey() })).json as {
    id: string;
    apiKey: string;
    payoutAddress: string;
  };

test("merchant signup returns an API key once and stores only its hash", async () => {
  const m = await signup("Shop A");
  assert.match(m.apiKey, /^wpay_[A-Za-z0-9_-]{32}$/);
  const me = await call("GET", "/api/merchants/me", undefined, m.apiKey);
  assert.equal(me.status, 200);
  assert.equal(me.json.name, "Shop A");
  assert.equal(me.json.apiKey, undefined);
  const stored = server.db.getMerchant(m.id);
  assert.ok(stored && !JSON.stringify(stored).includes(m.apiKey));
});

test("signup rejects payout addresses that are not G... or C...", async () => {
  for (const payoutAddress of ["", "nope", "WANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EVQDSUFBBGME6PRDU"]) {
    assert.equal((await call("POST", "/api/merchants", { name: "x", payoutAddress })).status, 400, payoutAddress);
  }
});

test("merchant endpoints refuse missing or wrong keys", async () => {
  for (const [method, url] of [
    ["GET", "/api/invoices"],
    ["POST", "/api/invoices"],
    ["GET", "/api/deliveries"],
    ["GET", "/api/events"],
    ["GET", "/api/merchants/me"],
  ] as const) {
    assert.equal((await call(method, url, method === "POST" ? {} : undefined)).status, 401, `${method} ${url} no key`);
    assert.equal((await call(method, url, method === "POST" ? {} : undefined, "wpay_wrong")).status, 401, `${method} ${url} bad key`);
  }
});

test("invoices take an asset code or a contract id, and each gets a unique W address on the treasury", async () => {
  const m = await signup("Shop B");
  const xlm = await call("POST", "/api/invoices", { orderRef: "o1", asset: "xlm", expectedAmount: "1.5" }, m.apiKey);
  const usdc = await call("POST", "/api/invoices", { orderRef: "o2", asset: "USDC", expectedAmount: "25" }, m.apiKey);
  const custom = await call("POST", "/api/invoices", { orderRef: "o3", assetContractId: TREASURY, expectedAmount: 3 }, m.apiKey);
  assert.deepEqual([xlm.status, usdc.status, custom.status], [201, 201, 201]);
  assert.equal(xlm.json.asset, "XLM");
  assert.equal(usdc.json.asset, "USDC");
  assert.equal(usdc.json.assetContractId, USDC);
  assert.equal(new Set([xlm.json.wAddress, usdc.json.wAddress, custom.json.wAddress]).size, 3);
  for (const inv of [xlm.json, usdc.json, custom.json]) {
    const d = await call("GET", `/api/decode/${inv.wAddress}`);
    assert.equal(d.json.contractId, TREASURY);
    assert.equal(d.json.muxedId, inv.muxedId);
    assert.equal(inv.status, "PENDING");
    assert.equal(inv.checkoutPath, `/pay/${inv.id}`);
  }
  assert.equal(
    (await call("POST", "/api/invoices", { orderRef: "o4", asset: "DOGE", expectedAmount: "1" }, m.apiKey)).json.code,
    "UNKNOWN_ASSET",
  );
  assert.equal((await call("POST", "/api/invoices", { orderRef: "o5", expectedAmount: "1" }, m.apiKey)).status, 400);
  assert.equal((await call("POST", "/api/invoices", { orderRef: "o6", asset: "XLM", expectedAmount: "0" }, m.apiKey)).status, 400);
});

test("a merchant cannot see or settle another merchant's invoices", async () => {
  const a = await signup("A");
  const b = await signup("B");
  const inv = (await call("POST", "/api/invoices", { orderRef: "private", asset: "XLM", expectedAmount: "1" }, a.apiKey)).json;
  assert.equal((await call("GET", "/api/invoices", undefined, a.apiKey)).json.invoices.length, 1);
  assert.equal((await call("GET", "/api/invoices", undefined, b.apiKey)).json.invoices.length, 0);
  assert.equal((await call("GET", `/api/invoices/${inv.id}`, undefined, a.apiKey)).status, 200);
  assert.equal((await call("GET", `/api/invoices/${inv.id}`, undefined, b.apiKey)).status, 404);
  assert.equal((await call("POST", `/api/invoices/${inv.id}/settle`, {}, b.apiKey)).status, 404);
});

test("settling an invoice with nothing received is refused without touching the network", async () => {
  const m = await signup("C");
  const inv = (await call("POST", "/api/invoices", { orderRef: "empty", asset: "XLM", expectedAmount: "1" }, m.apiKey)).json;
  const r = await call("POST", `/api/invoices/${inv.id}/settle`, {}, m.apiKey);
  assert.ok([409, 503].includes(r.status)); // 503 when no admin key is configured in this environment
  assert.equal(server.db.settlementsForInvoices([inv.id]).length, 0);
});

test("public checkout exposes what a payer needs and nothing about the merchant's account", async () => {
  const m = await signup("Corner Shop");
  const inv = (
    await call(
      "POST",
      "/api/invoices",
      { orderRef: "ORDER-77", asset: "USDC", expectedAmount: "12.5", webhookUrl: "https://example.com/hook" },
      m.apiKey,
    )
  ).json;
  const pub = await call("GET", `/api/public/invoices/${inv.id}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.merchantName, "Corner Shop");
  assert.equal(pub.json.wAddress, inv.wAddress);
  assert.equal(pub.json.remainingAmount, "12.5");
  assert.equal(pub.json.asset, "USDC");
  for (const secret of [m.apiKey, m.payoutAddress, "example.com", m.id]) assert.ok(!pub.text.includes(secret), secret);
  assert.equal((await call("GET", "/api/public/invoices/00000000-0000-0000-0000-000000000000")).status, 404);
});

test("checkout QR is an SVG and the checkout page is served", async () => {
  const m = await signup("QR");
  const inv = (await call("POST", "/api/invoices", { orderRef: "qr", asset: "XLM", expectedAmount: "1" }, m.apiKey)).json;
  const qr = await call("GET", `/api/public/invoices/${inv.id}/qr.svg`);
  assert.equal(qr.status, 200);
  assert.match(qr.type, /image\/svg\+xml/);
  assert.match(qr.text, /^<svg/);
  const page = await call("GET", `/pay/${inv.id}`);
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
});

test("invoices accept an expiry and splits, and reject splits above 100% including the platform fee", async () => {
  const m = await signup("Marketplace");
  const partner = Keypair.random().publicKey();
  const ok = await call(
    "POST",
    "/api/invoices",
    { orderRef: "s1", asset: "XLM", expectedAmount: "10", expiresInMinutes: 15, splits: [{ to: partner, bps: 1000, label: "seller" }] },
    m.apiKey,
  );
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.json.splits, [{ to: partner, bps: 1000, label: "seller" }]);
  assert.equal(ok.json.expired, false);
  const minutes = (Date.parse(ok.json.expiresAt) - Date.now()) / 60_000;
  assert.ok(minutes > 14 && minutes <= 15);
  // 9800 + the 250 bps platform fee configured for this test is over 100%.
  assert.equal(
    (
      await call(
        "POST",
        "/api/invoices",
        { orderRef: "s2", asset: "XLM", expectedAmount: "10", splits: [{ to: partner, bps: 9800 }] },
        m.apiKey,
      )
    ).json.code,
    "INVALID_SPLITS",
  );
  assert.equal(
    (
      await call(
        "POST",
        "/api/invoices",
        { orderRef: "s3", asset: "XLM", expectedAmount: "10", splits: [{ to: "nope", bps: 100 }] },
        m.apiKey,
      )
    ).status,
    400,
  );
  const pub = await call("GET", `/api/public/invoices/${ok.json.id}`);
  assert.ok(!pub.text.includes(partner)); // who shares the money is not the payer's business
});

test("an expired unpaid invoice is reported as expired", async () => {
  const m = await signup("Expiry");
  const inv = (
    await call("POST", "/api/invoices", { orderRef: "e1", asset: "XLM", expectedAmount: "1", expiresInMinutes: 0.0005 }, m.apiKey)
  ).json;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await call("GET", `/api/invoices/${inv.id}`, undefined, m.apiKey)).json.expired, true);
  assert.equal((await call("GET", `/api/public/invoices/${inv.id}`)).json.expired, true);
});

test("pay-per-request: 402 with a one-time address, 200 once paid, and one response per payment", async () => {
  const url = "/api/paywall/premium";
  const first = await call("GET", url);
  assert.equal(first.status, 402);
  assert.equal(first.json.code, "PAYMENT_REQUIRED");
  const d = first.json.details;
  assert.equal(d.amount, "0.05");
  assert.equal(d.asset, "XLM");
  assert.equal((await call("GET", `/api/decode/${d.payTo}`)).json.contractId, TREASURY);
  assert.deepEqual([d.retry.header, d.retry.value], ["X-Payment-Invoice", d.invoiceId]);

  // Every request is a different invoice and address.
  const second = await call("GET", url);
  assert.notEqual(second.json.details.payTo, d.payTo);

  const header = { "X-Payment-Invoice": d.invoiceId };
  const unpaid = await call("GET", url, undefined, undefined, header);
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.json.details.invoiceId, d.invoiceId); // same request, not a new one

  assert.equal((await call("GET", url, undefined, undefined, { "X-Payment-Invoice": "not-an-invoice" })).status, 400);
  // An ordinary merchant invoice cannot be presented as payment for this resource.
  const m = await signup("Other");
  const foreign = (await call("POST", "/api/invoices", { orderRef: "x", asset: "XLM", expectedAmount: "0.05" }, m.apiKey)).json;
  server.db.updateInvoice(foreign.id, "500000", "PAID");
  assert.equal((await call("GET", url, undefined, undefined, { "X-Payment-Invoice": foreign.id })).status, 400);

  // What the poller does when it sees the on-chain payment.
  server.db.updateInvoice(d.invoiceId, "500000", "PAID");
  const paid = await call("GET", url, undefined, undefined, header);
  assert.equal(paid.status, 200);
  assert.equal(paid.json.paidWith.invoiceId, d.invoiceId);
  const reused = await call("GET", url, undefined, undefined, header);
  assert.equal(reused.status, 409);
  assert.equal(reused.json.code, "PAYMENT_ALREADY_USED");
});

test("fiat-priced invoices convert at the current rate, lock it, and expire", async () => {
  const m = await signup("Fiat");
  const xlm = await call("POST", "/api/invoices", { orderRef: "f1", asset: "XLM", fiatAmount: "12.50", fiatCurrency: "usd" }, m.apiKey);
  assert.equal(xlm.status, 201);
  assert.equal(xlm.json.expectedAmount, "100"); // 12.50 USD at 0.125 USD per XLM
  assert.deepEqual(xlm.json.fiat, { amount: "12.50", currency: "USD", rate: "0.12500000" });
  const lock = (Date.parse(xlm.json.expiresAt) - Date.now()) / 60_000;
  assert.ok(lock > 14 && lock <= 15, "rate is locked for the default window");

  const eur = await call(
    "POST",
    "/api/invoices",
    { orderRef: "f2", asset: "XLM", fiatAmount: 5, fiatCurrency: "EUR", expiresInMinutes: 60 },
    m.apiKey,
  );
  assert.equal(eur.json.expectedAmount, "50");
  assert.ok((Date.parse(eur.json.expiresAt) - Date.now()) / 60_000 > 59);

  assert.equal(
    (await call("POST", "/api/invoices", { orderRef: "f3", asset: "USDC", fiatAmount: "20" }, m.apiKey)).json.expectedAmount,
    "20",
  );
  const pub = (await call("GET", `/api/public/invoices/${xlm.json.id}`)).json;
  assert.deepEqual(pub.fiat, { amount: "12.50", currency: "USD", rate: "0.12500000" });

  // exactly one way of giving the amount; known currency; an asset that has a price
  assert.equal(
    (await call("POST", "/api/invoices", { orderRef: "f4", asset: "XLM", fiatAmount: "1", expectedAmount: "1" }, m.apiKey)).status,
    400,
  );
  assert.equal(
    (await call("POST", "/api/invoices", { orderRef: "f5", asset: "XLM", fiatAmount: "1", fiatCurrency: "JPY" }, m.apiKey)).status,
    400,
  );
  assert.equal(
    (await call("POST", "/api/invoices", { orderRef: "f6", asset: "USDC", fiatAmount: "1", fiatCurrency: "EUR" }, m.apiKey)).json.code,
    "RATE_UNAVAILABLE",
  );
  assert.equal(
    (await call("POST", "/api/invoices", { orderRef: "f7", assetContractId: TREASURY, fiatAmount: "1" }, m.apiKey)).json.code,
    "FIAT_UNSUPPORTED_ASSET",
  );
});

test("CSV export lists only the merchant's invoices and neutralises spreadsheet formulas", async () => {
  const m = await signup("Books");
  const other = await signup("Someone else");
  await call("POST", "/api/invoices", { orderRef: '=HYPERLINK("http://evil")', asset: "XLM", expectedAmount: "1" }, m.apiKey);
  await call("POST", "/api/invoices", { orderRef: "plain, with comma", asset: "USDC", fiatAmount: "20" }, m.apiKey);
  await call("POST", "/api/invoices", { orderRef: "not-mine", asset: "XLM", expectedAmount: "1" }, other.apiKey);
  const csv = await call("GET", "/api/export/invoices.csv", undefined, m.apiKey);
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  const lines = csv.text.trim().split("\r\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[0]?.startsWith("invoice_id,order_ref,"));
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(csv.text.includes('"plain, with comma"'));
  assert.ok(csv.text.includes(",20,USD,1.00000000,"));
  assert.ok(!csv.text.includes("not-mine"));
  assert.equal((await call("GET", "/api/export/invoices.csv")).status, 401);
});

test("wallet payment endpoints validate the payer and refuse foreign transactions", async () => {
  const m = await signup("Wallet");
  const inv = (await call("POST", "/api/invoices", { orderRef: "w1", asset: "XLM", expectedAmount: "1" }, m.apiKey)).json;
  assert.equal((await call("POST", `/api/public/invoices/${inv.id}/payment-tx`, { from: "nope" })).status, 400);
  assert.equal(
    (await call("POST", `/api/public/invoices/${inv.id}/payment-tx/submit`, { signedXdr: "AAAA" })).json.code,
    "UNSUPPORTED_TRANSACTION",
  );
  assert.equal(
    (await call("POST", "/api/public/invoices/00000000-0000-0000-0000-000000000000/payment-tx", { from: Keypair.random().publicKey() }))
      .status,
    404,
  );
  const script = await call("GET", "/vendor/freighter-api.js");
  assert.equal(script.status, 200);
  assert.ok(script.text.includes("freighterApi"));
});
