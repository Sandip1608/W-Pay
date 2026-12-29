import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { Attestation } from "../src/attest";
import type { Book } from "../src/book";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { createRefunder, type RefundChain } from "../src/refund";
import { createSettler, type SettleChain, SettlementError } from "../src/settlement";
import { encodeWAddress, StellarError, type TxResult } from "../src/stellar";
import { createWebhookDispatcher } from "../src/webhook";

// Refunds and payouts move money out of the treasury. These tests run the real modules against a
// real (in-memory) database with a fake chain, to check that each is sent once and only once.

const TREASURY = "CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3";
const ASSET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const MERCHANT = Keypair.random().publicKey();
const PAYER = Keypair.random().publicKey();

const setup = () => {
  const db = openDb(":memory:");
  const config = loadConfig({
    TREASURY_CONTRACT_ID: TREASURY,
    DB_PATH: ":memory:",
    WEBHOOK_SECRET: "s",
    USDC_CONTRACT_ID: "",
    AUTO_REFUND: "true",
    TREASURY_ADMIN_SECRET: Keypair.random().secret(),
  });
  db.insertMerchant({ id: "m", name: "Shop", api_key_hash: "h", payout_address: MERCHANT });
  let next = 1n;
  const invoice = (received: bigint) => {
    const id = `inv-${next}`;
    db.insertInvoice({
      id,
      merchant_id: "m",
      order_ref: id,
      asset_contract_id: ASSET,
      expected_amount: "1000",
      muxed_id: next.toString(),
      w_address: encodeWAddress(TREASURY, next),
      webhook_url: null,
    });
    db.updateInvoice(id, received.toString(), received >= 1000n ? "PAID" : "UNDERPAID");
    next++;
    return id;
  };
  const book = {
    flush: async () => {},
    termsFor: () => [{ to: MERCHANT, bps: 10_000, label: "merchant" }],
  } as unknown as Book;
  const attestation = { wait: async () => {} } as unknown as Attestation;
  const webhooks = createWebhookDispatcher(db, "s");
  return { db, config, invoice, book, attestation, webhooks };
};

/** A chain call that takes a little while, like a real one, and counts how often it was made. */
const slowTx = (calls: string[], name: string, outcome?: () => never) => async (): Promise<TxResult> => {
  calls.push(name);
  await new Promise((r) => setTimeout(r, 30));
  if (outcome) outcome();
  return { txHash: `${name}-${calls.length}`, ledger: 1, from: "G" };
};

test("a refund dispatched twice at once is sent once", async () => {
  const { db, config, invoice, book, attestation, webhooks } = setup();
  const id = invoice(1000n);
  const refundId = db.insertRefund({
    event_id: null,
    invoice_id: id,
    reason: "MERCHANT",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "300",
  });
  assert.ok(refundId);
  const calls: string[] = [];
  const chain: RefundChain = { refund: slowTx(calls, "refund"), giveBack: slowTx(calls, "giveBack"), withdraw: slowTx(calls, "withdraw") };
  const refunder = createRefunder(db, config, webhooks, book, attestation, chain);

  refunder.dispatch(refundId);
  refunder.dispatch(refundId);
  await refunder.idle();
  assert.deepEqual(calls, ["refund"]);
  assert.equal(db.getRefund(refundId)?.status, "SENT");
});

test("a refund in flight when the server restarts is not sent again", async () => {
  const { db, config, invoice, book, attestation, webhooks } = setup();
  const refundId = db.insertRefund({
    event_id: null,
    invoice_id: invoice(1000n),
    reason: "MERCHANT",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "300",
  });
  assert.ok(refundId);
  const calls: string[] = [];
  // The first process submits, then dies before it learns the outcome (not a definite failure).
  const crashing: RefundChain = {
    refund: slowTx(calls, "refund", () => {
      throw new Error("process stopped while waiting for inclusion");
    }),
    giveBack: slowTx(calls, "giveBack"),
    withdraw: slowTx(calls, "withdraw"),
  };
  const first = createRefunder(db, config, webhooks, book, attestation, crashing);
  first.dispatch(refundId);
  await first.idle();
  assert.equal(db.getRefund(refundId)?.status, "PENDING"); // outcome unknown: left for a human

  // The next process resumes what was queued: this refund was attempted, so it is left alone.
  const second = createRefunder(db, config, webhooks, book, attestation, {
    refund: slowTx(calls, "refund"),
    giveBack: slowTx(calls, "giveBack"),
    withdraw: slowTx(calls, "withdraw"),
  });
  second.resumeQueued();
  await second.idle();
  assert.deepEqual(calls, ["refund"]);
});

test("a refund the network definitely refused is marked FAILED, not left pending", async () => {
  const { db, config, invoice, book, attestation, webhooks } = setup();
  const refundId = db.insertRefund({
    event_id: null,
    invoice_id: invoice(1000n),
    reason: "MERCHANT",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "300",
  });
  assert.ok(refundId);
  const calls: string[] = [];
  const refunder = createRefunder(db, config, webhooks, book, attestation, {
    refund: slowTx(calls, "refund", () => {
      throw new StellarError("TX_FAILED", "refused");
    }),
    giveBack: slowTx(calls, "giveBack"),
    withdraw: slowTx(calls, "withdraw"),
  });
  refunder.dispatch(refundId);
  await refunder.idle();
  assert.equal(db.getRefund(refundId)?.status, "FAILED");
});

test("a deposit that was never credited goes back through give_back, and one with no event through withdraw", async () => {
  const { db, config, book, attestation, webhooks } = setup();
  const calls: string[] = [];
  const refunder = createRefunder(db, config, webhooks, book, attestation, {
    refund: slowTx(calls, "refund"),
    giveBack: slowTx(calls, "giveBack"),
    withdraw: slowTx(calls, "withdraw"),
  });
  db.insertEvent({
    id: "evt-1",
    invoice_id: null,
    match: "UNKNOWN_MUXED_ID",
    tx_hash: "t",
    ledger: 1,
    ledger_closed_at: new Date().toISOString(),
    asset_contract_id: ASSET,
    from_address: PAYER,
    amount: "50",
    to_muxed_id: "999",
  });
  const unknown = db.insertRefund({
    event_id: "evt-1",
    invoice_id: null,
    reason: "UNKNOWN_INVOICE",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "50",
  });
  const loose = db.insertRefund({
    event_id: null,
    invoice_id: null,
    reason: "TAB_CLOSED",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "20",
  });
  assert.ok(unknown && loose);
  refunder.dispatch(unknown);
  refunder.dispatch(loose);
  await refunder.idle();
  assert.deepEqual(calls.sort(), ["giveBack", "withdraw"]);
});

test("two payouts of one invoice at once pay it once", async () => {
  const { db, config, invoice, book, webhooks } = setup();
  const id = invoice(1000n);
  const calls: string[] = [];
  const settler = createSettler(db, config, webhooks, book, { settle: slowTx(calls, "settle") } satisfies SettleChain);
  const results = await Promise.allSettled([settler.settle(id), settler.settle(id)]);
  assert.deepEqual(calls, ["settle"]);
  const refused = results.find((r) => r.status === "rejected");
  assert.ok(refused?.status === "rejected" && refused.reason instanceof SettlementError && refused.reason.code === "NOTHING_TO_SETTLE");
});

test("a payout the network refused can be retried; one with an unknown outcome cannot", async () => {
  const { db, config, invoice, book, webhooks } = setup();
  const calls: string[] = [];

  // Definite failure: the reservation is released and a second try pays.
  const refusedOnce = invoice(1000n);
  let first = true;
  const flaky = createSettler(db, config, webhooks, book, {
    settle: async () => {
      if (first) {
        first = false;
        throw new StellarError("SUBMIT_FAILED", "node said no");
      }
      return slowTx(calls, "settle")();
    },
  });
  await assert.rejects(flaky.settle(refusedOnce), /node said no/);
  assert.equal((await flaky.settle(refusedOnce)).status, "SENT");

  // Unknown outcome: the money stays reserved, so a retry cannot pay it a second time.
  const unknown = invoice(1000n);
  const timingOut = createSettler(db, config, webhooks, book, {
    settle: slowTx(calls, "settle", () => {
      throw new Error("timed out waiting for inclusion");
    }),
  });
  await assert.rejects(timingOut.settle(unknown), /outcome unknown/);
  await assert.rejects(timingOut.settle(unknown), (e: unknown) => e instanceof SettlementError && e.code === "NOTHING_TO_SETTLE");
});

test("a merchant refund reduces what a later payout sends", async () => {
  const { db, config, invoice, book, attestation, webhooks } = setup();
  const id = invoice(1000n);
  const calls: string[] = [];
  const paid: bigint[] = [];
  const refunder = createRefunder(db, config, webhooks, book, attestation, {
    refund: slowTx(calls, "refund"),
    giveBack: slowTx(calls, "giveBack"),
    withdraw: slowTx(calls, "withdraw"),
  });
  const refundId = db.insertRefund({
    event_id: null,
    invoice_id: id,
    reason: "MERCHANT",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "300",
  });
  assert.ok(refundId);
  refunder.dispatch(refundId);
  await refunder.idle();
  const settler = createSettler(db, config, webhooks, book, {
    settle: async (p) => {
      paid.push(p.stroops);
      return { txHash: "s", ledger: 1, from: "G" };
    },
  });
  await settler.settle(id);
  assert.deepEqual(paid, [700n]);
});
