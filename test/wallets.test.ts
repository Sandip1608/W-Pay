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
process.env.DEMO_PAYER_SECRET = Keypair.random().secret();

const server = createApp(
  loadConfig({
    TREASURY_CONTRACT_ID: StrKey.encodeContract(crypto.randomBytes(32)),
    DB_PATH: ":memory:",
    STELLAR_RPC_URL: "http://127.0.0.1:9",
    PORT: "0",
  }),
);
let base = "";
before(async () => {
  base = `http://127.0.0.1:${await server.start()}`;
});
after(async () => server.stop());

const post = (url: string, body: unknown) =>
  fetch(base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = async (url: string) => (await fetch(base + url)).json();
type Summary = { wallets: { id: string; attempts: number; paid: number; reportedProblems: number; notes: string[] }[] };
const row = async (id: string) => ((await get("/api/public/wallet-checks")) as Summary).wallets.find((w) => w.id === id);

test("a wallet check gives a fresh 0.1 XLM W address, and a report of a refusal is recorded", async () => {
  const started = await post("/api/public/wallet-checks", { wallet: "lobstr" });
  assert.equal(started.status, 201);
  const c = (await started.json()) as { id: string; wAddress: string; amount: string; qrPath: string };
  assert.match(c.wAddress, /^W[A-Z2-7]{68}$/);
  assert.equal(c.amount, "0.1");
  assert.equal((await fetch(base + c.qrPath)).status, 200);
  assert.equal(((await get(`/api/public/wallet-checks/${c.id}`)) as { result: string }).result, "waiting");

  assert.equal((await post(`/api/public/wallet-checks/${c.id}/report`, { outcome: "refused", note: "said invalid address" })).status, 200);
  assert.equal(((await get(`/api/public/wallet-checks/${c.id}`)) as { result: string }).result, "refused");
  assert.deepEqual(await row("lobstr"), {
    id: "lobstr",
    name: "LOBSTR",
    attempts: 1,
    paid: 0,
    lastPayment: null,
    reportedProblems: 1,
    notes: ["said invalid address"],
  });
});

test("a payment that arrives proves the wallet works, and no report can overrule it", async () => {
  const c = (await (await post("/api/public/wallet-checks", { wallet: "varial-extension" })).json()) as { id: string; wAddress: string };
  // What the poller does when the payment is seen: the event, then the invoice's new status.
  const inv = server.db.sql
    .prepare<[string], { id: string; asset_contract_id: string; muxed_id: string }>(
      "SELECT id, asset_contract_id, muxed_id FROM invoices WHERE w_address = ?",
    )
    .get(c.wAddress);
  assert.ok(inv);
  server.db.insertEvent({
    id: "evt-wallet-1",
    invoice_id: inv.id,
    match: "MATCHED",
    tx_hash: "cd".repeat(32),
    ledger: 1,
    ledger_closed_at: new Date().toISOString(),
    asset_contract_id: inv.asset_contract_id,
    from_address: Keypair.random().publicKey(),
    amount: "1000000",
    to_muxed_id: inv.muxed_id,
  });
  server.db.updateInvoice(inv.id, "1000000", "PAID");

  const r = (await get(`/api/public/wallet-checks/${c.id}`)) as { result: string; payment: { txHash: string } };
  assert.equal(r.result, "paid");
  assert.equal(r.payment.txHash, "cd".repeat(32));
  assert.equal((await post(`/api/public/wallet-checks/${c.id}/report`, { outcome: "refused" })).status, 409);
  const summary = await row("varial-extension");
  assert.equal(summary?.paid, 1);
  assert.equal(summary?.reportedProblems, 0);
});

test("a payment from the server's own demo wallet proves nothing about a wallet", async () => {
  const c = (await (await post("/api/public/wallet-checks", { wallet: "albedo" })).json()) as { id: string; wAddress: string };
  const inv = server.db.sql
    .prepare<[string], { id: string; asset_contract_id: string; muxed_id: string }>(
      "SELECT id, asset_contract_id, muxed_id FROM invoices WHERE w_address = ?",
    )
    .get(c.wAddress);
  assert.ok(inv);
  server.db.insertEvent({
    id: "evt-wallet-demo",
    invoice_id: inv.id,
    match: "MATCHED",
    tx_hash: "ef".repeat(32),
    ledger: 1,
    ledger_closed_at: new Date().toISOString(),
    asset_contract_id: inv.asset_contract_id,
    from_address: Keypair.fromSecret(process.env.DEMO_PAYER_SECRET ?? "").publicKey(),
    amount: "1000000",
    to_muxed_id: inv.muxed_id,
  });
  server.db.updateInvoice(inv.id, "1000000", "PAID");
  assert.equal(((await get(`/api/public/wallet-checks/${c.id}`)) as { result: string }).result, "waiting");
  assert.equal((await row("albedo"))?.paid, 0);
});

test("an unknown wallet or outcome is refused", async () => {
  assert.equal((await post("/api/public/wallet-checks", { wallet: "not-a-wallet" })).status, 400);
  const c = (await (await post("/api/public/wallet-checks", { wallet: "xbull" })).json()) as { id: string };
  assert.equal((await post(`/api/public/wallet-checks/${c.id}/report`, { outcome: "it-was-fine" })).status, 400);
  assert.equal((await post("/api/public/wallet-checks/nope/report", { outcome: "refused" })).status, 404);
});
