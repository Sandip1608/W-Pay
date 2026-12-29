import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { attacksOn, classify } from "../src/attacks";
import { loadConfig } from "../src/config";
import { createLab, type LabChain, type LabRun, refusalOf, sharesOf, transferEventId } from "../src/lab";
import { StellarError } from "../src/stellar";

process.env.LOG_SILENT = "1";
delete process.env.DEMO_PAYER_SECRET;
// A local .env may run the watchtower inside the server; tests never do.
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
delete process.env.TREASURY_ADMIN_SECRET;

const contract = (): string => StrKey.encodeContract(crypto.randomBytes(32));
const account = (): string => StrKey.encodeEd25519PublicKey(crypto.randomBytes(32));
const config = (overrides: Record<string, string> = {}) =>
  loadConfig({ TREASURY_CONTRACT_ID: contract(), DB_PATH: ":memory:", DEMO_LAB: "true", LAB_POOL: "2", ...overrides });

const memory = () => {
  const state = new Map<string, string>();
  return { getState: (k: string) => state.get(k), setState: (k: string, v: string) => void state.set(k, v), state };
};

let made = 0;
const fakeRun = (): LabRun => {
  made += 1;
  return {
    id: `run${made}`,
    treasury: contract(),
    wasmHash: "ab".repeat(32),
    muxedId: "7",
    wAddress: "W",
    token: contract(),
    operator: account(),
    payer: { publicKey: account(), secret: "S-payer" },
    merchant: { publicKey: account(), secret: "S-merchant" },
    thief: account(),
    paid: "120000000",
    earned: "100000000",
    txs: { deploy: "d", period: "p", payment: "pay", credit: "c" },
    lastSeen: 1000,
    reclaimAfter: 300,
    createdAt: new Date().toISOString(),
  };
};

const fakeChain = (over: Partial<LabChain> = {}): LabChain => ({
  prepare: async () => fakeRun(),
  collect: async (run) => `collect-${run.id}`,
  reclaim: async (run) => `reclaim-${run.id}`,
  state: async (run) => ({ invoice: undefined, lastSeen: run.lastSeen, reclaimAfter: run.reclaimAfter }),
  attacks: async () => [],
  ...over,
});

/** Lets the background preparation that `start` and each finished run kick off settle. */
const settle = async (lab: { stop: () => Promise<void> }): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  await lab.stop();
};

test("a contract error is a refusal by the contract's own rules, with its meaning", () => {
  const v = classify({ error: "HostError: Error(Contract, #7)\n\nEvent log (newest first): ..." });
  assert.deepEqual([v.refused, v.refused && v.by, v.refused && v.by === "contract" && v.code], [true, "contract", 7]);
  assert.match(v.reason, /did not pay this invoice/);
});

test("a call the rules allow is refused for the signature the caller lacks", () => {
  const admin = account();
  const v = classify({ needs: [admin] }, { error: "HostError: Error(Auth, InvalidAction)" });
  assert.equal(v.refused && v.by, "signature");
  assert.match(v.reason, new RegExp(admin.slice(0, 5)));
});

test("a call that passes both simulations is reported as not refused", () => {
  assert.equal(classify({ needs: [] }, {}).refused, false);
});

test("every attack names a call, and the stolen-key ones are sent as the operator", () => {
  const t = {
    treasury: contract(),
    muxedId: "7",
    token: contract(),
    paid: 120000000n,
    operator: account(),
    payer: account(),
    merchant: account(),
    thief: account(),
    wasmHash: "ab".repeat(32),
  };
  const attacks = attacksOn(t);
  assert.equal(new Set(attacks.map((a) => a.key)).size, attacks.length);
  for (const a of attacks) assert.equal(a.source, a.who === "operator-key" ? t.operator : t.thief);
});

test("a transfer event's id is its ledger position, as the network reports it", () => {
  // Checked against an event read from testnet RPC: ledger 6471743, 21st transaction.
  assert.equal(transferEventId(6471743, 21), "0027795924533202944-0000000000");
});

test("what an invoice holds is split between the merchant and the payer", () => {
  const invoice = { token: "C", recipients: [], credited: 120n, paidOut: 0n, refunded: 0n, earned: 100n };
  assert.deepEqual(sharesOf(invoice), { holds: 120n, owedToMerchant: 100n, payersRest: 20n });
  assert.deepEqual(sharesOf(undefined), { holds: 0n, owedToMerchant: 0n, payersRest: 0n });
});

test("a refusal from the contract is put in plain words", () => {
  const early = refusalOf(new StellarError("SIMULATION_FAILED", "treasury collect simulation failed", "HostError: Error(Contract, #8)"));
  assert.equal(early.code, 8);
  assert.match(early.reason, /still active/);
});

test("the lab keeps LAB_POOL runs waiting and hands out the oldest", async () => {
  const store = memory();
  const lab = createLab(config(), store, fakeChain());
  lab.start();
  await settle(lab);
  assert.equal(lab.status().waiting, 2);
  const first = lab.current();
  assert.ok(first);
  assert.equal((JSON.parse(store.state.get("lab_runs") ?? "[]") as LabRun[]).length, 2);

  // Runs survive a restart: a second lab on the same store prepares nothing new.
  let prepared = 0;
  const again = createLab(
    config(),
    store,
    fakeChain({
      prepare: async () => {
        prepared += 1;
        return fakeRun();
      },
    }),
  );
  again.start();
  await settle(again);
  assert.equal(prepared, 0);
  assert.equal(again.current()?.id, first.id);
});

test("a run is finished when both sides have been paid, and the next one takes its place", async () => {
  const lab = createLab(config({ LAB_POOL: "1" }), memory(), fakeChain());
  lab.start();
  await settle(lab);
  const run = lab.current();
  assert.ok(run);
  assert.deepEqual(await lab.collect(run.id), { ok: true, txHash: `collect-${run.id}` });
  assert.equal(lab.current()?.id, run.id, "half done: still the current run");
  assert.deepEqual(await lab.reclaim(run.id), { ok: true, txHash: `reclaim-${run.id}` });
  // Asking again returns the same transaction and sends nothing.
  assert.deepEqual(await lab.reclaim(run.id), { ok: true, txHash: `reclaim-${run.id}` });
  assert.notEqual(lab.current()?.id, run.id);
  assert.equal(lab.find(run.id)?.collectTx, `collect-${run.id}`, "the finished run can still be looked up");
});

test("a refused collect is reported, and the run stays usable", async () => {
  const refuse = async (): Promise<string> => {
    throw new StellarError("SIMULATION_FAILED", "simulation failed", "Error(Contract, #8)");
  };
  const lab = createLab(config({ LAB_POOL: "1" }), memory(), fakeChain({ collect: refuse }));
  lab.start();
  await settle(lab);
  const run = lab.current();
  assert.ok(run);
  const outcome = await lab.collect(run.id);
  assert.deepEqual([outcome?.ok, outcome && !outcome.ok && outcome.code], [false, 8]);
  assert.equal(lab.current()?.id, run.id);
  assert.equal(await lab.collect("no-such-run"), undefined);
});

test("the lab stays off unless asked for, and never runs off testnet", async () => {
  let prepared = 0;
  const chain = fakeChain({
    prepare: async () => {
      prepared += 1;
      return fakeRun();
    },
  });
  const off = createLab(config({ DEMO_LAB: "false" }), memory(), chain);
  off.start();
  await settle(off);
  const custom = createLab(config({ STELLAR_NETWORK_PASSPHRASE: "Standalone Network ; February 2017" }), memory(), chain);
  custom.start();
  await settle(custom);
  assert.deepEqual([off.enabled, custom.enabled, prepared], [false, false, 0]);
});

test("a failed preparation is reported and does not stop the server", async () => {
  const lab = createLab(
    config({ LAB_POOL: "1" }),
    memory(),
    fakeChain({ prepare: async () => Promise.reject(new Error("friendbot is down")) }),
  );
  lab.start();
  await settle(lab);
  assert.equal(lab.current(), undefined);
  assert.equal(lab.status().lastError, "friendbot is down");
});
