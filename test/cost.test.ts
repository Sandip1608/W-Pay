import assert from "node:assert/strict";
import { test } from "node:test";
import { breakEvenDeposits, compareCosts, MEASURED_FEES } from "../src/cost";

const RESERVE = 5_000_000n; // 0.5 XLM

test("an account per customer locks two reserves each, three with a trustline; the others lock nothing", () => {
  const [memo, accounts, wpay] = compareCosts({ customers: 10_000, depositsPerCustomer: 1, baseReserve: RESERVE, trustline: false });
  assert.deepEqual([memo?.locked, accounts?.locked, wpay?.locked], [0n, 100_000_000_000n, 0n]); // 10,000 XLM
  assert.deepEqual([memo?.keysToGuard, accounts?.keysToGuard, wpay?.keysToGuard], [1, 10_000, 1]);
  const usdc = compareCosts({ customers: 10_000, depositsPerCustomer: 1, baseReserve: RESERVE, trustline: true });
  assert.equal(usdc[1]?.locked, 150_000_000_000n); // 15,000 XLM
});

test("W-Pay's cost is fees: a note and a first record and a payout per customer, a note and a cheaper record for each later deposit", () => {
  const once = compareCosts({ customers: 100, depositsPerCustomer: 1, baseReserve: RESERVE, trustline: false })[2];
  assert.equal(once?.spent, 100n * (MEASURED_FEES.depositNote + MEASURED_FEES.firstDepositRecord + MEASURED_FEES.payout));
  const five = compareCosts({ customers: 100, depositsPerCustomer: 5, baseReserve: RESERVE, trustline: false })[2];
  assert.equal((five?.spent ?? 0n) - (once?.spent ?? 0n), 100n * 4n * (MEASURED_FEES.repeatDepositRecord + MEASURED_FEES.depositNote));
});

test("break-even is the first deposit count at which W-Pay's fees pass the account's reserve", () => {
  for (const trustline of [false, true]) {
    const n = breakEvenDeposits(RESERVE, trustline);
    const at = (d: number) => compareCosts({ customers: 1, depositsPerCustomer: d, baseReserve: RESERVE, trustline });
    assert.ok((at(n)[2]?.spent ?? 0n) > (at(n)[1]?.locked ?? 0n), `over at ${n}`);
    assert.ok((at(n - 1)[2]?.spent ?? 0n) <= (at(n - 1)[1]?.locked ?? 0n), `not over at ${n - 1}`);
  }
});

test("nonsense inputs are refused", () => {
  assert.throws(() => compareCosts({ customers: 0, depositsPerCustomer: 1, baseReserve: RESERVE, trustline: false }));
  assert.throws(() => compareCosts({ customers: 10, depositsPerCustomer: 1.5, baseReserve: RESERVE, trustline: false }));
});
