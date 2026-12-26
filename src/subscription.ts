/**
 * Subscriptions without permission to pull. A subscriber gets one permanent W... address; every
 * payment of the price to it buys one more period. Nothing is stored about the state: it follows
 * from the deposits, so it cannot drift from what was actually paid.
 */
export type SubscriptionStatus = "PENDING" | "ACTIVE" | "LAPSED";

export interface SubscriptionState {
  /** PENDING until the first full period is paid, then ACTIVE while `paidThrough` is in the future. */
  status: SubscriptionStatus;
  active: boolean;
  /** End of the last paid period (ISO time), or null when no period has been paid yet. */
  paidThrough: string | null;
  periodsPaid: number;
  /** Paid but not yet enough for another period, in stroops. It counts towards the next one. */
  credit: bigint;
  /** What is still missing for the next period, in stroops. */
  dueForNextPeriod: bigint;
}

export interface SubscriptionDeposit {
  /** Ledger close time of the payment. */
  at: string;
  amount: bigint;
}

/**
 * Replays the deposits in order. A payment made while the subscription is active extends it from
 * the current end; a payment made after it lapsed starts a new period at the time of that payment,
 * so nobody pays for days they were not subscribed.
 */
export const subscriptionState = (deposits: SubscriptionDeposit[], price: bigint, periodSeconds: number, now: Date): SubscriptionState => {
  if (price <= 0n) throw new Error("subscription price must be positive");
  if (!(periodSeconds > 0)) throw new Error("subscription period must be positive");
  const periodMs = periodSeconds * 1000;
  let credit = 0n;
  let periodsPaid = 0;
  let through: number | undefined;
  for (const d of [...deposits].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    credit += d.amount;
    const periods = credit / price;
    if (periods === 0n) continue;
    credit -= periods * price;
    const start = Math.max(through ?? 0, Date.parse(d.at));
    through = start + Number(periods) * periodMs;
    periodsPaid += Number(periods);
  }
  const active = through !== undefined && through > now.getTime();
  return {
    status: through === undefined ? "PENDING" : active ? "ACTIVE" : "LAPSED",
    active,
    paidThrough: through === undefined ? null : new Date(through).toISOString(),
    periodsPaid,
    credit,
    dueForNextPeriod: price - credit,
  };
};
