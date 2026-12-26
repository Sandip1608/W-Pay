import assert from "node:assert/strict";
import { test } from "node:test";
import { subscriptionState } from "../src/subscription";

const DAY = 86_400;
const t = (day: number): string => new Date(Date.UTC(2027, 0, 1) + day * DAY * 1000).toISOString();
const at = (day: number): Date => new Date(t(day));
const PRICE = 50_000_000n; // 5 units

test("nothing paid: pending, the whole price is due", () => {
  const s = subscriptionState([], PRICE, 30 * DAY, at(0));
  assert.deepEqual([s.status, s.active, s.paidThrough, s.periodsPaid], ["PENDING", false, null, 0]);
  assert.equal(s.dueForNextPeriod, PRICE);
});

test("one payment of the price buys one period from the time it was paid", () => {
  const s = subscriptionState([{ at: t(2), amount: PRICE }], PRICE, 30 * DAY, at(10));
  assert.deepEqual([s.status, s.paidThrough, s.periodsPaid, s.credit], ["ACTIVE", t(32), 1, 0n]);
});

test("paying early extends from the current end, not from the day of payment", () => {
  const s = subscriptionState(
    [
      { at: t(0), amount: PRICE },
      { at: t(20), amount: PRICE },
    ],
    PRICE,
    30 * DAY,
    at(21),
  );
  assert.deepEqual([s.status, s.paidThrough, s.periodsPaid], ["ACTIVE", t(60), 2]);
});

test("after a lapse the new period starts when the payment arrives", () => {
  const deposits = [
    { at: t(0), amount: PRICE },
    { at: t(45), amount: PRICE },
  ];
  assert.equal(subscriptionState(deposits.slice(0, 1), PRICE, 30 * DAY, at(40)).status, "LAPSED");
  const s = subscriptionState(deposits, PRICE, 30 * DAY, at(46));
  assert.deepEqual([s.status, s.paidThrough], ["ACTIVE", t(75)]);
});

test("part payments add up, and the remainder counts towards the next period", () => {
  const s = subscriptionState(
    [
      { at: t(0), amount: 20_000_000n },
      { at: t(1), amount: 20_000_000n },
      { at: t(3), amount: 20_000_000n },
    ],
    PRICE,
    30 * DAY,
    at(4),
  );
  // The period starts on day 3, when the price was reached.
  assert.deepEqual([s.status, s.paidThrough, s.periodsPaid, s.credit, s.dueForNextPeriod], ["ACTIVE", t(33), 1, 10_000_000n, 40_000_000n]);
  const before = subscriptionState([{ at: t(0), amount: 20_000_000n }], PRICE, 30 * DAY, at(1));
  assert.deepEqual([before.status, before.credit, before.dueForNextPeriod], ["PENDING", 20_000_000n, 30_000_000n]);
});

test("one payment of several prices buys several periods; deposit order does not matter", () => {
  const s = subscriptionState([{ at: t(0), amount: PRICE * 12n }], PRICE, 30 * DAY, at(100));
  assert.deepEqual([s.status, s.paidThrough, s.periodsPaid], ["ACTIVE", t(360), 12]);
  const shuffled = subscriptionState(
    [
      { at: t(20), amount: PRICE },
      { at: t(0), amount: PRICE },
    ],
    PRICE,
    30 * DAY,
    at(21),
  );
  assert.equal(shuffled.paidThrough, t(60));
});

test("the end of a period is exclusive, and bad plans are refused", () => {
  assert.equal(subscriptionState([{ at: t(0), amount: PRICE }], PRICE, 30 * DAY, at(30)).status, "LAPSED");
  assert.throws(() => subscriptionState([], 0n, DAY, at(0)));
  assert.throws(() => subscriptionState([], PRICE, 0, at(0)));
});
