import assert from "node:assert/strict";
import { test } from "node:test";
import type { RefundRow, SettlementRow } from "../src/db";
import { invoiceRefundStroops as overpaymentRefundStroops } from "../src/refund";
import { settledStroops, splitPayout } from "../src/settlement";

const row = (amount: string, status: SettlementRow["status"]): SettlementRow => ({
  id: 1,
  invoice_id: "i",
  amount,
  to_address: "G",
  tx_hash: null,
  status,
  error: null,
  breakdown: null,
  created_at: "",
  updated_at: "",
});

test("sent and in-flight payouts count as settled; failed ones do not", () => {
  assert.equal(settledStroops([]), 0n);
  assert.equal(settledStroops([row("100", "SENT"), row("50", "PENDING"), row("999", "FAILED")]), 150n);
});

const refund = (amount: string, reason: RefundRow["reason"], status: RefundRow["status"]): RefundRow => ({
  id: 1,
  event_id: "e",
  invoice_id: "i",
  reason,
  asset_contract_id: "C",
  to_address: "G",
  amount,
  status,
  tx_hash: null,
  error: null,
  attempted_at: null,
  hold_until: null,
  created_at: "",
  updated_at: "",
});

test("only overpayment refunds reduce what the merchant is owed", () => {
  assert.equal(
    overpaymentRefundStroops([
      refund("50", "OVERPAYMENT", "SENT"),
      refund("20", "OVERPAYMENT", "PENDING"),
      refund("7", "OVERPAYMENT", "FAILED"),
      refund("100", "EXPIRED", "SENT"),
      refund("100", "WRONG_ASSET", "SENT"),
    ]),
    70n,
  );
});

test("splitPayout pays fee and partners by share and gives the merchant the remainder", () => {
  const lines = splitPayout(1_000_000n, "MERCHANT", [{ to: "PARTNER", bps: 1000, label: "affiliate" }], { to: "PLATFORM", bps: 250 });
  assert.deepEqual(
    lines.map((l) => [l.to, l.amount, l.label]),
    [
      ["MERCHANT", 875_000n, "merchant"],
      ["PLATFORM", 25_000n, "platform fee"],
      ["PARTNER", 100_000n, "affiliate"],
    ],
  );
  assert.equal(
    lines.reduce((sum, l) => sum + l.amount, 0n),
    1_000_000n,
  );
});

test("splitPayout never loses or invents a stroop to rounding", () => {
  for (const amount of [1n, 3n, 7n, 9_999n, 10_001n, 123_456_789n]) {
    const lines = splitPayout(
      amount,
      "M",
      [
        { to: "A", bps: 3333 },
        { to: "B", bps: 3333 },
      ],
      { to: "P", bps: 1 },
    );
    assert.equal(
      lines.reduce((sum, l) => sum + l.amount, 0n),
      amount,
      String(amount),
    );
    assert.ok(lines.every((l) => l.amount > 0n));
  }
});

test("splitPayout edge cases", () => {
  assert.deepEqual(splitPayout(500n, "M", []), [{ to: "M", amount: 500n, label: "merchant" }]);
  // 100% to partners: the merchant line disappears instead of being a zero transfer.
  assert.deepEqual(
    splitPayout(500n, "M", [{ to: "A", bps: 10_000 }]).map((l) => l.to),
    ["A"],
  );
  // A partner that is also the merchant gets one merged line.
  assert.deepEqual(
    splitPayout(1000n, "M", [{ to: "M", bps: 1000 }]).map((l) => [l.to, l.amount]),
    [["M", 1000n]],
  );
  assert.throws(() => splitPayout(1000n, "M", [{ to: "A", bps: 9000 }], { to: "P", bps: 2000 }), { code: "INVALID_SPLITS" });
});
