/**
 * End-to-end CLI demo against REAL Stellar testnet. Self-contained: boots its own API + poller
 * on a random port with a throwaway SQLite file, plus a local webhook receiver.
 *
 *   1. POST /api/invoices            -> W... address
 *   2. GET  /api/decode/:w           -> round-trip check
 *   3. POST /api/invoices/:id/pay-test -> real SAC transfer(from G..., to W..., amount)
 *   4. wait for the poller to flip PENDING -> PAID via to_muxed_id
 *   5. verify the HMAC-signed webhook arrived
 *   6. settle: treasury.withdraw pays the merchant, invoice.settled webhook
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";
import { verifySignature } from "../src/webhook";

const step = (msg: string) => console.log(`\n▸ ${msg}`);
const fail = (msg: string): never => {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w-pay-demo-"));
process.env.LOG_SILENT = "1";
const config = loadConfig({ PORT: "0", HOST: "127.0.0.1", DB_PATH: path.join(tmpDir, "demo.db") });
if (!config.DEMO_PAYER_SECRET) fail("DEMO_PAYER_SECRET is not set. Run `npm run setup` first.");

interface Received {
  signatureValid: boolean;
  body: { type: string; invoice: { id: string; status: string } };
}
const received: Received[] = [];
// Each merchant has its own webhook secret, handed out once at signup; the receiver verifies with that one.
let webhookSecret = config.WEBHOOK_SECRET;
const hook = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const header = req.headers["x-signature-256"];
    received.push({
      signatureValid: verifySignature(webhookSecret, raw, typeof header === "string" ? header : undefined),
      body: JSON.parse(raw.toString("utf8")) as Received["body"],
    });
    res.writeHead(200).end("ok");
  });
});
await new Promise<void>((r) => hook.listen(0, "127.0.0.1", r));
const hookAddr = hook.address();
const hookUrl = `http://127.0.0.1:${typeof hookAddr === "object" && hookAddr ? hookAddr.port : 0}/hook`;

const server = createApp(config);
const port = await server.start();
const api = `http://127.0.0.1:${port}/api`;

let apiKey = "";
const call = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
  const res = await fetch(`${api}${url}`, {
    method,
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  if (!res.ok) fail(`${method} ${url} -> HTTP ${res.status}: ${JSON.stringify(json)}`);
  return json;
};

interface Invoice {
  id: string;
  status: string;
  wAddress: string;
  muxedId: string;
  expectedAmount: string;
  receivedAmount: string;
  settledAmount: string;
  checkoutPath: string;
  txHashes: string[];
}

let exitCode = 0;
try {
  console.log(`W-Pay e2e demo — treasury ${config.TREASURY_CONTRACT_ID} on ${config.STELLAR_RPC_URL}`);
  // Let the poller take its first cursor before paying, so the payment ledger is inside its window.
  for (let i = 0; i < 40 && server.poller.status().cursor === null; i++) await new Promise((r) => setTimeout(r, 250));
  if (server.poller.status().cursor === null) fail(`poller could not reach RPC: ${server.poller.status().lastError}`);

  const payout = (await call<{ demoPayer: string }>("GET", "/config")).demoPayer;
  const merchant = await call<{ id: string; apiKey: string; webhookSecret: string }>("POST", "/merchants", {
    name: "Demo Store",
    payoutAddress: payout,
  });
  apiKey = merchant.apiKey;
  webhookSecret = merchant.webhookSecret;

  step("1. create invoice");
  const invoice = await call<Invoice>("POST", "/invoices", {
    orderRef: `DEMO-${Date.now()}`,
    asset: "XLM",
    expectedAmount: "1.5",
    webhookUrl: hookUrl,
  });
  console.log(
    `   id        ${invoice.id}\n   muxed_id  ${invoice.muxedId}\n   W address ${invoice.wAddress}\n   status    ${invoice.status}`,
  );

  step("2. decode W... address (round trip)");
  const decoded = await call<{ contractId: string; muxedId: string }>("GET", `/decode/${invoice.wAddress}`);
  if (decoded.contractId !== config.TREASURY_CONTRACT_ID || decoded.muxedId !== invoice.muxedId) fail("round-trip decode mismatch");
  console.log(`   -> ${decoded.contractId} + ${decoded.muxedId}  ✓`);

  step("3. submit real testnet SAC transfer(from G..., to W..., 1.5)");
  const t0 = Date.now();
  const pay = await call<{ txHash: string; ledger: number; from: string; explorerUrl: string }>(
    "POST",
    `/invoices/${invoice.id}/pay-test`,
    {},
  );
  console.log(`   from      ${pay.from}\n   tx hash   ${pay.txHash}\n   ledger    ${pay.ledger}\n   explorer  ${pay.explorerUrl}`);

  step("4. wait for getEvents poller to reconcile via to_muxed_id");
  let current: Invoice | undefined;
  for (let i = 0; i < 60; i++) {
    const { invoices } = await call<{ invoices: Invoice[] }>("GET", "/invoices");
    current = invoices.find((x) => x.id === invoice.id);
    if (current && current.status !== "PENDING") break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (current?.status !== "PAID") fail(`invoice not PAID after 60s (status: ${current?.status})`);
  console.log(
    `   status    ${current?.status}  (received ${current?.receivedAmount} / ${current?.expectedAmount}) — ${((Date.now() - t0) / 1000).toFixed(1)}s from submit to reconciled`,
  );
  if (!current?.txHashes.includes(pay.txHash)) fail("matched tx hash differs from the submitted one");

  step("5. verify signed webhook");
  for (let i = 0; i < 20 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 250));
  const got = received[0];
  if (!got) fail("no webhook received");
  if (!got?.signatureValid) fail("webhook X-Signature-256 did not verify");
  console.log(`   ${got?.body.type} -> ${got?.body.invoice.status}, X-Signature-256 valid ✓`);

  step("6. settle: pay the merchant out of the treasury");
  const settled = await call<{ amount: string; to: string; txHash: string; explorerUrl: string }>(
    "POST",
    `/invoices/${invoice.id}/settle`,
    {},
  );
  console.log(`   paid out  ${settled.amount} -> ${settled.to}\n   tx hash   ${settled.txHash}`);
  const after = await call<Invoice>("GET", `/invoices/${invoice.id}`);
  if (after.settledAmount !== after.receivedAmount) fail(`settled ${after.settledAmount} != received ${after.receivedAmount}`);
  for (let i = 0; i < 20 && !received.some((r) => r.body.type === "invoice.settled"); i++) await new Promise((r) => setTimeout(r, 250));
  if (!received.some((r) => r.body.type === "invoice.settled" && r.signatureValid)) fail("no signed invoice.settled webhook received");
  console.log("   invoice.settled webhook, X-Signature-256 valid ✓");

  console.log(`\n✓ reconciled and settled. payment tx: ${pay.txHash}  payout tx: ${settled.txHash}`);
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await server.webhooks.idle();
  await server.stop();
  hook.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(exitCode);
