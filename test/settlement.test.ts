import assert from "node:assert/strict";
import { test } from "node:test";
import type { SettlementRow } from "../src/db";
import { settledStroops } from "../src/settlement";

const row = (amount: string, status: SettlementRow["status"]): SettlementRow => ({
  id: 1, invoice_id: "i", amount, to_address: "G", tx_hash: null, status, error: null, created_at: "", updated_at: "",
});

test("sent and in-flight payouts count as settled; failed ones do not", () => {
  assert.equal(settledStroops([]), 0n);
  assert.equal(settledStroops([row("100", "SENT"), row("50", "PENDING"), row("999", "FAILED")]), 150n);
});
