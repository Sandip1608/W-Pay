import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db, InvoiceRow, RefundRow } from "../src/db";
import { earnedStroops } from "../src/settlement";
import { type OnChainInvoice, owedToRecipients } from "../src/stellar";

const record = (credited: bigint, paidOut: bigint, refunded: bigint, earned: bigint): OnChainInvoice => ({
  token: "C",
  recipients: [],
  credited,
  paidOut,
  refunded,
  earned,
});

test("what an invoice owes its recipients follows the contract's rule", () => {
  // Overpaid 120 for 100: recipients are owed 100, the other 20 is the payer's.
  assert.equal(owedToRecipients(record(120n, 0n, 0n, 100n)), 100n);
  // 60 of the 100 earned was already paid out.
  assert.equal(owedToRecipients(record(100n, 60n, 0n, 100n)), 40n);
  // A refund left the invoice holding less than was reported as earned: never more than it holds.
  assert.equal(owedToRecipients(record(100n, 0n, 30n, 100n)), 70n);
  // More paid out than was ever reported as earned: nothing further is owed.
  assert.equal(owedToRecipients(record(100n, 50n, 0n, 20n)), 0n);
  // A record from before earnings were reported.
  assert.equal(owedToRecipients(record(100n, 0n, 0n, 0n)), 0n);
});

const fakeDb = (spent: string | undefined, refunds: Partial<RefundRow>[]): Db =>
  ({
    getTab: () => (spent === undefined ? undefined : { spent }),
    refundsForInvoices: () => refunds,
  }) as unknown as Db;
const invoice = (kind: InvoiceRow["kind"], received: string): InvoiceRow => ({ id: "i", kind, received_amount: received }) as InvoiceRow;

test("a tab has earned only what was spent; an invoice everything received that is not going back", () => {
  assert.equal(earnedStroops(fakeDb("300", []), invoice("tab", "1000")), 300n);
  assert.equal(earnedStroops(fakeDb(undefined, []), invoice("tab", "1000")), 0n);
  assert.equal(earnedStroops(fakeDb(undefined, []), invoice("invoice", "1000")), 1000n);
  // 200 of an overpayment is queued to go back to the payer.
  assert.equal(
    earnedStroops(
      fakeDb(undefined, [{ invoice_id: "i", reason: "OVERPAYMENT", amount: "200", status: "PENDING" }]),
      invoice("invoice", "1200"),
    ),
    1000n,
  );
});
