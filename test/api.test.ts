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
const config = loadConfig({ TREASURY_CONTRACT_ID: TREASURY, USDC_CONTRACT_ID: USDC, DB_PATH: ":memory:", STELLAR_RPC_URL: "http://127.0.0.1:9" });
const server = createApp(config);
let base = "";
let http: ReturnType<typeof server.app.listen>;

before(async () => {
  await new Promise<void>((r) => { http = server.app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => http.close(() => r()));
  server.db.close();
});

const call = async (method: string, url: string, body?: unknown, key?: string) => {
  const res = await fetch(base + url, {
    method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, type: res.headers.get("content-type") ?? "" };
};
const signup = async (name: string) => (await call("POST", "/api/merchants", { name, payoutAddress: Keypair.random().publicKey() })).json as { id: string; apiKey: string; payoutAddress: string };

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
  for (const [method, url] of [["GET", "/api/invoices"], ["POST", "/api/invoices"], ["GET", "/api/deliveries"], ["GET", "/api/events"], ["GET", "/api/merchants/me"]] as const) {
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
  assert.equal((await call("POST", "/api/invoices", { orderRef: "o4", asset: "DOGE", expectedAmount: "1" }, m.apiKey)).json.code, "UNKNOWN_ASSET");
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
  const inv = (await call("POST", "/api/invoices", { orderRef: "ORDER-77", asset: "USDC", expectedAmount: "12.5", webhookUrl: "https://example.com/hook" }, m.apiKey)).json;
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
