import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { deriveAddress } from "../sdk";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";

process.env.LOG_SILENT = "1";

// The HTTP layer only: the app is served without starting the poller, so no network is needed.
// A developer's .env must not change what these tests see: no operator key, so nothing is ever submitted.
delete process.env.TREASURY_ADMIN_SECRET;
// A local .env may run the watchtower inside the server; tests never do.
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
delete process.env.DEMO_PAYER_SECRET;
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

test("healthz answers without a key and is never cached", async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = (await res.json()) as { ok: boolean; uptimeSeconds: number; poller: unknown };
  assert.equal(body.ok, true);
  assert.ok(body.uptimeSeconds >= 0);
  assert.ok(body.poller && typeof body.poller === "object");
});

test("pages and API responses carry the security headers, and the checkout page cannot be framed", async () => {
  for (const url of ["/", "/pay/anything", "/api/config", "/api/nope"]) {
    const res = await fetch(base + url);
    await res.arrayBuffer();
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", url);
    assert.equal(res.headers.get("x-frame-options"), "DENY", url);
    assert.equal(res.headers.get("x-powered-by"), null, url);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, url);
  }
});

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
  // A share over 100% is explained in percent, not as a raw number limit.
  const over = await call(
    "POST",
    "/api/invoices",
    { orderRef: "s2b", asset: "XLM", expectedAmount: "10", splits: [{ to: partner, bps: 15000 }] },
    m.apiKey,
  );
  assert.equal(over.status, 400);
  assert.match(JSON.stringify(over.json.details), /share must be 100% or less/);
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
  const script = await call("GET", "/vendor/varial-sdk.js");
  assert.equal(script.status, 200);
  assert.ok(script.text.includes("freighterApi"));
  // The wallet picker, built by `npm run build:wallets` (run before the tests), served from this origin.
  const kit = await call("GET", "/vendor/wallets-kit.js");
  assert.equal(kit.status, 200);
  assert.ok(kit.text.includes("WPayWallets"));
  // Its wallet icons are the only outside images the checkout may load; scripts stay same-origin.
  const csp = (await fetch(`${base}/pay/anything`)).headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("img-src 'self' data: https://stellar.creit.tech https://uni.onekey-asset.com https://scopuly.com"));
  assert.ok(csp.includes("script-src 'self' 'unsafe-inline'"));
});

test("subscriptions: a permanent address with a price per period, kept apart from deposit addresses", async () => {
  const m = await signup("SaaS");
  const other = await signup("Other SaaS");
  const created = await call("POST", "/api/subscriptions", { customerRef: "user-7", asset: "USDC", price: "5", periodDays: 30 }, m.apiKey);
  assert.equal(created.status, 201);
  const sub = created.json;
  assert.deepEqual(
    [sub.status, sub.active, sub.paidThrough, sub.price, sub.periodDays, sub.dueForNextPeriod, sub.customerRef],
    ["PENDING", false, null, "5", 30, "5", "user-7"],
  );
  assert.equal(sub.managePath, `/subscribe/${sub.id}`);
  assert.equal((await call("GET", `/api/decode/${sub.payTo}`)).json.isTreasury, true);

  // Listed under subscriptions, not under plain deposit addresses.
  assert.equal((await call("GET", "/api/subscriptions", undefined, m.apiKey)).json.subscriptions.length, 1);
  assert.equal((await call("GET", "/api/deposit-addresses", undefined, m.apiKey)).json.depositAddresses.length, 0);

  // Only its merchant can read the merchant view; the subscriber's view leaves out the merchant's reference.
  assert.equal((await call("GET", `/api/subscriptions/${sub.id}`, undefined, m.apiKey)).status, 200);
  assert.equal((await call("GET", `/api/subscriptions/${sub.id}`, undefined, other.apiKey)).status, 404);
  assert.equal((await call("GET", `/api/subscriptions/${sub.id}`)).status, 401);
  const pub = await call("GET", `/api/public/subscriptions/${sub.id}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.payTo, sub.payTo);
  assert.equal(pub.json.customerRef, undefined);
  assert.equal(pub.json.payments, undefined);
  assert.equal((await call("GET", "/api/public/subscriptions/nope")).status, 404);
  // A plain invoice is not a subscription.
  const inv = (await call("POST", "/api/invoices", { orderRef: "x", asset: "XLM", expectedAmount: "1" }, m.apiKey)).json;
  assert.equal((await call("GET", `/api/public/subscriptions/${inv.id}`)).status, 404);

  for (const bad of [{ price: "0" }, { price: "5", periodDays: 0 }, { price: "5", asset: "DOGE" }, {}]) {
    const r = await call("POST", "/api/subscriptions", { customerRef: "u", asset: "USDC", ...bad }, m.apiKey);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  const page = await call("GET", `/subscribe/${sub.id}`);
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
});

test("derived addresses: the merchant computes the address offline and the server arrives at the same one", async () => {
  const signupBody = { name: "Bulk Invoicer", payoutAddress: Keypair.random().publicKey() };
  const m = (await call("POST", "/api/merchants", signupBody)).json as {
    apiKey: string;
    addressKey: string;
    terms: { to: string; bps: number }[];
  };
  assert.match(m.addressKey, /^wak_[A-Za-z0-9_-]{43}$/);
  // Who this merchant's addresses pay, for deriving them offline.
  assert.equal(m.terms[0]?.to, signupBody.payoutAddress);
  assert.equal(
    m.terms.reduce((sum, t) => sum + t.bps, 0),
    10_000,
  );
  assert.equal((await call("GET", "/api/merchants/me", undefined, m.apiKey)).json.addressKey, undefined);

  // Computed before the server has heard of the order.
  const offline = deriveAddress({ treasuryContractId: TREASURY, addressKey: m.addressKey, orderRef: "INV-2027-0042", terms: m.terms });
  const inv = await call(
    "POST",
    "/api/invoices",
    { orderRef: "INV-2027-0042", asset: "XLM", expectedAmount: "3", derived: true },
    m.apiKey,
  );
  assert.equal(inv.status, 201);
  assert.deepEqual([inv.json.wAddress, inv.json.muxedId], [offline.wAddress, offline.muxedId]);

  // The reference fixes the address, so it can be registered once.
  const again = await call(
    "POST",
    "/api/invoices",
    { orderRef: "INV-2027-0042", asset: "XLM", expectedAmount: "3", derived: true },
    m.apiKey,
  );
  assert.deepEqual([again.status, again.json.code], [409, "ADDRESS_IN_USE"]);
  // Without `derived` the same reference still gets a random address, as before.
  const random = await call("POST", "/api/invoices", { orderRef: "INV-2027-0042", asset: "XLM", expectedAmount: "3" }, m.apiKey);
  assert.equal(random.status, 201);
  assert.notEqual(random.json.wAddress, offline.wAddress);

  // Another merchant with the same reference gets another address: the key differs.
  const other = (await call("POST", "/api/merchants", { ...signupBody, name: "Other" })).json as { apiKey: string; addressKey: string };
  const theirs = await call(
    "POST",
    "/api/invoices",
    { orderRef: "INV-2027-0042", asset: "XLM", expectedAmount: "3", derived: true },
    other.apiKey,
  );
  assert.equal(theirs.status, 201);
  assert.notEqual(theirs.json.wAddress, offline.wAddress);

  // A customer's permanent deposit address can be derived the same way.
  const dep = await call("POST", "/api/deposit-addresses", { customerRef: "user-9001", asset: "USDC", derived: true }, m.apiKey);
  assert.equal(
    dep.json.wAddress,
    deriveAddress({ treasuryContractId: TREASURY, addressKey: m.addressKey, orderRef: "user-9001", terms: m.terms }).wAddress,
  );
});

test("deposit addresses: permanent per customer, listed apart from invoices, owned by one merchant", async () => {
  const m = await signup("Exchange");
  const other = await signup("Rival");
  const a = await call("POST", "/api/deposit-addresses", { customerRef: "user-1042", asset: "USDC" }, m.apiKey);
  assert.equal(a.status, 201);
  assert.equal(a.json.kind, "deposit");
  assert.equal(a.json.customerRef, "user-1042");
  assert.equal(a.json.expectedAmount, undefined);
  assert.equal((await call("GET", `/api/decode/${a.json.wAddress}`)).json.contractId, TREASURY);
  const b = (await call("POST", "/api/deposit-addresses", { customerRef: "user-1043", asset: "USDC" }, m.apiKey)).json;
  assert.notEqual(a.json.wAddress, b.wAddress);

  // What the poller does on two deposits: the address stays open and keeps its total.
  server.db.updateInvoice(a.json.id, "250000000", "PAID");
  const list = (await call("GET", "/api/deposit-addresses", undefined, m.apiKey)).json.depositAddresses;
  assert.deepEqual(list.map((d: { customerRef: string }) => d.customerRef).sort(), ["user-1042", "user-1043"]);
  assert.equal(list.find((d: { id: string }) => d.id === a.json.id).receivedAmount, "25");
  assert.equal((await call("GET", "/api/invoices", undefined, m.apiKey)).json.invoices.length, 0);
  assert.equal((await call("GET", "/api/deposit-addresses", undefined, other.apiKey)).json.depositAddresses.length, 0);
  assert.equal((await call("POST", `/api/invoices/${a.json.id}/settle`, undefined, other.apiKey)).status, 404);
  assert.equal((await call("GET", `/api/public/invoices/${a.json.id}`)).json.kind, "deposit");
  // No fixed amount, so a prepared payment must name one.
  const noAmount = await call("POST", `/api/public/invoices/${a.json.id}/payment-tx`, { from: Keypair.random().publicKey() });
  assert.equal(noAmount.json.code, "AMOUNT_REQUIRED");
  assert.equal((await call("POST", "/api/deposit-addresses", { customerRef: "x", asset: "USDC" })).status, 401);
});

test("payment links mint a fresh invoice per visit and can be switched off", async () => {
  const m = await signup("Cafe");
  const link = await call(
    "POST",
    "/api/payment-links",
    { title: "Flat white", asset: "XLM", fiatAmount: "5", fiatCurrency: "USD" },
    m.apiKey,
  );
  assert.equal(link.status, 201);
  assert.match(link.json.url, /\/l\/[\w-]{12}$/);
  const visit = async () => {
    const res = await fetch(`${base}/l/${link.json.id}`, { redirect: "manual" });
    return { status: res.status, to: res.headers.get("location") ?? "" };
  };
  const [v1, v2] = [await visit(), await visit()];
  assert.equal(v1.status, 303);
  assert.match(v1.to, /^\/pay\//);
  assert.notEqual(v1.to, v2.to);
  const invoices = (await call("GET", "/api/invoices", undefined, m.apiKey)).json.invoices;
  assert.deepEqual(invoices.map((i: { orderRef: string }) => i.orderRef).sort(), ["Flat white #1", "Flat white #2"]);
  assert.ok(
    invoices.every((i: { expectedAmount: string; fiat: { amount: string } }) => i.expectedAmount === "40" && i.fiat.amount === "5"),
  );
  assert.notEqual(invoices[0].wAddress, invoices[1].wAddress);
  assert.equal((await call("GET", "/api/payment-links", undefined, m.apiKey)).json.paymentLinks[0].uses, 2);

  const fixed = (await call("POST", "/api/payment-links", { title: "Tip", asset: "XLM", amount: "2" }, m.apiKey)).json;
  assert.equal(fixed.amount, "2");
  assert.equal((await call("POST", "/api/payment-links", { title: "Bad", asset: "XLM" }, m.apiKey)).status, 400);
  const other = await signup("Stranger");
  assert.equal((await call("DELETE", `/api/payment-links/${link.json.id}`, undefined, other.apiKey)).status, 404);
  assert.equal((await call("DELETE", `/api/payment-links/${link.json.id}`, undefined, m.apiKey)).status, 204);
  assert.equal((await visit()).status, 404);
});

test("prepaid tab: fund once, pay per request with no transaction, refund what is left on close", async () => {
  const tabAuth = (token: string) => ({ authorization: `Tab ${token}` });
  const opened = await call("POST", "/api/tabs", {});
  assert.equal(opened.status, 201);
  const { id, token, payTo } = opened.json;
  assert.match(token, /^wtab_/);
  assert.equal((await call("GET", `/api/decode/${payTo}`)).json.contractId, TREASURY);
  assert.equal(server.db.getTab(id)?.token_hash.length, 64); // only the hash is stored

  const url = "/api/paywall/premium";
  const empty = await call("GET", url, undefined, undefined, tabAuth(token));
  assert.equal(empty.status, 402);
  assert.deepEqual([empty.json.details.payTo, empty.json.details.balance], [payTo, "0"]);
  assert.equal((await call("GET", url, undefined, undefined, tabAuth("wtab_nope"))).status, 401);
  assert.equal((await call("GET", `/api/tabs/${id}`)).status, 404);
  const second = (await call("POST", "/api/tabs", {})).json;
  assert.equal((await call("GET", `/api/tabs/${id}`, undefined, undefined, tabAuth(second.token))).status, 404);

  // What the poller does when a 0.12 XLM top-up lands: credit it and remember the funder.
  const funder = Keypair.random().publicKey();
  server.db.insertEvent({
    id: "0000000000000001-0000000001",
    invoice_id: id,
    match: "MATCHED",
    tx_hash: "ab".repeat(32),
    ledger: 1,
    ledger_closed_at: new Date().toISOString(),
    asset_contract_id: server.db.getInvoice(id)?.asset_contract_id ?? "",
    from_address: funder,
    amount: "1200000",
    to_muxed_id: server.db.getInvoice(id)?.muxed_id ?? null,
  });
  server.db.updateInvoice(id, "1200000", "PAID");
  server.db.setTabRefundAddress(id, funder);

  // 0.12 buys two 0.05 requests; the third is refused, and nothing was sent on-chain for any of them.
  const r1 = await call("GET", url, undefined, undefined, tabAuth(token));
  const r2 = await call("GET", url, undefined, undefined, tabAuth(token));
  assert.deepEqual([r1.status, r1.json.paidWith.balanceLeft, r2.status, r2.json.paidWith.balanceLeft], [200, "0.07", 200, "0.02"]);
  const r3 = await call("GET", url, undefined, undefined, tabAuth(token));
  assert.deepEqual([r3.status, r3.json.details.balance], [402, "0.02"]);
  const state = (await call("GET", `/api/tabs/${id}`, undefined, undefined, tabAuth(token))).json;
  assert.deepEqual([state.deposited, state.spent, state.balance, state.requests], ["0.12", "0.1", "0.02", 2]);

  // Closing queues exactly the unspent 0.02 back to the funder, and the tab stops working.
  const closed = await call("POST", `/api/tabs/${id}/close`, undefined, undefined, tabAuth(token));
  assert.equal(closed.status, 200);
  assert.deepEqual(
    [closed.json.closed, closed.json.balance, closed.json.refund.amount, closed.json.refund.to],
    [true, "0", "0.02", funder],
  );
  assert.equal((await call("GET", url, undefined, undefined, tabAuth(token))).json.code, "TAB_CLOSED");
  assert.equal((await call("POST", `/api/tabs/${id}/close`, undefined, undefined, tabAuth(token))).status, 409);
  assert.equal(server.db.refundsForInvoices([id]).length, 1);
  await server.refunder.idle();
});

test("merchant refund: only to an address that paid, only up to what is still refundable", async () => {
  const m = await signup("Refund Shop");
  const inv = (await call("POST", "/api/invoices", { orderRef: "R-1", asset: "XLM", expectedAmount: "3" }, m.apiKey)).json;
  const refund = (body: unknown, key = m.apiKey) => call("POST", `/api/invoices/${inv.id}/refund`, body, key);

  const none = await refund({});
  assert.deepEqual([none.status, none.json.code], [409, "NOTHING_TO_REFUND"]);

  const payer = Keypair.random().publicKey();
  server.db.insertEvent({
    id: "0000000000000007-0000000001",
    invoice_id: inv.id,
    match: "MATCHED",
    tx_hash: "cd".repeat(32),
    ledger: 7,
    ledger_closed_at: new Date().toISOString(),
    asset_contract_id: inv.assetContractId,
    from_address: payer,
    amount: "30000000",
    to_muxed_id: inv.muxedId,
  });
  server.db.updateInvoice(inv.id, "30000000", "PAID");

  const stranger = await refund({ to: Keypair.random().publicKey() });
  assert.deepEqual([stranger.status, stranger.json.code], [400, "NOT_A_PAYER"]);
  const tooMuch = await refund({ amount: "3.0000001" });
  assert.deepEqual([tooMuch.status, tooMuch.json.code], [409, "EXCEEDS_REFUNDABLE"]);
  assert.equal((await refund({}, (await signup("Other Shop")).apiKey)).status, 404);

  const part = await refund({ amount: "1.25" });
  assert.equal(part.status, 202);
  assert.deepEqual([part.json.reason, part.json.amount, part.json.to], ["MERCHANT", "1.25", payer]);
  // What is reserved for a refund can be neither refunded again nor paid out.
  const rest = await refund({ amount: "1.7500001" });
  assert.deepEqual([rest.status, rest.json.code], [409, "EXCEEDS_REFUNDABLE"]);
  assert.equal((await call("GET", `/api/invoices/${inv.id}`, undefined, m.apiKey)).json.unsettledAmount, "1.75");
  await server.refunder.idle();
});

test("each merchant's webhooks are signed with that merchant's own secret", async () => {
  const signupFull = async (name: string) =>
    (await call("POST", "/api/merchants", { name, payoutAddress: Keypair.random().publicKey() })).json;
  const a = await signupFull("Secret A");
  const b = await signupFull("Secret B");
  assert.match(a.webhookSecret, /^whsec_[A-Za-z0-9_-]{32}$/);
  assert.notEqual(a.webhookSecret, b.webhookSecret);
  assert.equal((await call("GET", "/api/merchants/me", undefined, a.apiKey)).json.webhookSecret, undefined);

  const inv = (
    await call(
      "POST",
      "/api/invoices",
      { orderRef: "W-1", asset: "XLM", expectedAmount: "1", webhookUrl: `${base}/api/demo-webhook` },
      a.apiKey,
    )
  ).json;
  const id = server.webhooks.enqueue(inv.id, `${base}/api/demo-webhook`, { type: "invoice.status_changed", invoice: { id: inv.id } });
  const row = server.db.getDelivery(id);
  assert.ok(row);
  const sign = (secret: string) => `sha256=${crypto.createHmac("sha256", secret).update(row.payload).digest("hex")}`;
  assert.equal(row.signature, sign(a.webhookSecret));
  assert.notEqual(row.signature, sign(b.webhookSecret));
  assert.notEqual(row.signature, sign(config.WEBHOOK_SECRET));

  // The demo receiver accepts it only with the right merchant's signature.
  const deliver = async (signature: string) =>
    (
      await fetch(`${base}/api/demo-webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-signature-256": signature },
        body: row.payload,
      })
    ).status;
  assert.deepEqual([await deliver(row.signature), await deliver(sign(b.webhookSecret))], [200, 401]);
});

test("the unpaid 402 also carries a standard x402 v2 challenge", async () => {
  const res = await fetch(`${base}/api/paywall/premium`);
  assert.equal(res.status, 402);
  const challenge = JSON.parse(Buffer.from(res.headers.get("payment-required") ?? "", "base64").toString("utf8"));
  assert.equal(challenge.x402Version, 2);
  assert.equal(challenge.resource.url, `${base}/api/paywall/premium`);
  assert.deepEqual(
    challenge.accepts.map((a: Record<string, unknown>) => [a.scheme, a.network, a.asset, a.amount, a.payTo]),
    [
      ["exact", "stellar:testnet", USDC, "100000", TREASURY],
      ["exact", "stellar:testnet", config.DEMO_ASSET_CONTRACT_ID, "500000", TREASURY],
    ],
  );
  assert.ok(challenge.accepts.every((a: { extra: { areFeesSponsored: boolean } }) => a.extra.areFeesSponsored === true));

  const pay = async (payload: unknown) => {
    const header = typeof payload === "string" ? payload : Buffer.from(JSON.stringify(payload)).toString("base64");
    const r = await fetch(`${base}/api/paywall/premium`, { headers: { "payment-signature": header } });
    const receipt = r.headers.get("payment-response");
    return { status: r.status, receipt: receipt ? JSON.parse(Buffer.from(receipt, "base64").toString("utf8")) : null };
  };
  // Unreadable, wrong version, and terms the resource never offered: none of them reaches the chain.
  assert.equal((await pay("@@not-base64-json@@")).status, 400);
  assert.equal((await pay({ x402Version: 1, accepted: challenge.accepts[0], payload: {} })).status, 400);
  const cheap = await pay({ x402Version: 2, accepted: { ...challenge.accepts[0], amount: "1" }, payload: { transaction: "AAAA" } });
  assert.deepEqual([cheap.status, cheap.receipt.success, cheap.receipt.errorReason], [402, false, "invalid_payment_requirements"]);
  const elsewhere = await pay({
    x402Version: 2,
    accepted: { ...challenge.accepts[0], payTo: FEE_ADDRESS },
    payload: { transaction: "AAAA" },
  });
  assert.equal(elsewhere.status, 402);
  const junk = await pay({ x402Version: 2, accepted: challenge.accepts[0], payload: { transaction: "AAAA" } });
  assert.deepEqual([junk.status, junk.receipt.success], [402, false]);
});

test("keyless endpoints are rate limited per client", async () => {
  const limited = createApp(
    loadConfig({
      TREASURY_CONTRACT_ID: TREASURY,
      DB_PATH: ":memory:",
      STELLAR_RPC_URL: "http://127.0.0.1:9",
      PLATFORM_FEE_ADDRESS: FEE_ADDRESS,
      RATE_LIMIT_PER_MINUTE: "3",
    }),
  );
  const srv = await new Promise<ReturnType<typeof limited.app.listen>>((r) => {
    const s = limited.app.listen(0, "127.0.0.1", () => r(s));
  });
  try {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const open = () => fetch(`${url}/api/tabs`, { method: "POST" });
    assert.deepEqual([(await open()).status, (await open()).status, (await open()).status], [201, 201, 201]);
    const fourth = await open();
    assert.equal(fourth.status, 429);
    assert.equal(((await fourth.json()) as { code: string }).code, "RATE_LIMITED");
    assert.ok(Number(fourth.headers.get("retry-after")) >= 1);
    // Another group of endpoints has its own allowance.
    assert.equal((await fetch(`${url}/api/paywall/premium`)).status, 402);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    limited.db.close();
  }
});
