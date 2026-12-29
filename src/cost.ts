/**
 * What it costs on chain to tell customers' payments apart, three ways. All amounts in stroops.
 *
 * The W-Pay figures are network fees actually charged on Stellar testnet on 2026-12-29 for this
 * repository's treasury contract (see README, "What it costs"). They are spent, not locked. The
 * account figures follow from the network's base reserve, which is locked while the account exists.
 */
export const MEASURED_FEES = {
  /** The watchtower's note of a deposit: the second word the contract needs. Paid by the watchtower, once per deposit. */
  depositNote: 602_469n,
  /** First deposit to an address: the contract writes the invoice's terms, the payer and the deposit. */
  firstDepositRecord: 1_372_021n,
  /** Every later deposit to the same address. */
  repeatDepositRecord: 263_137n,
  /** One payout from the treasury. */
  payout: 9_957n,
  /** A classic payment or account creation at the minimum base fee. */
  classicOperation: 100n,
} as const;

export interface CostInput {
  customers: number;
  depositsPerCustomer: number;
  /** Network base reserve in stroops (0.5 XLM on mainnet and testnet today). */
  baseReserve: bigint;
  /** Customers hold an asset other than XLM, e.g. USDC: one trustline each in the account model. */
  trustline: boolean;
}

export interface CostRow {
  approach: string;
  /** Held in reserves: recoverable only by closing every account. */
  locked: bigint;
  /** Paid in network fees: gone. */
  spent: bigint;
  keysToGuard: number;
  note: string;
}

export const compareCosts = ({ customers, depositsPerCustomer, baseReserve, trustline }: CostInput): CostRow[] => {
  if (!Number.isInteger(customers) || customers < 1) throw new Error("customers must be a positive whole number");
  if (!Number.isInteger(depositsPerCustomer) || depositsPerCustomer < 1)
    throw new Error("depositsPerCustomer must be a positive whole number");
  const n = BigInt(customers);
  const d = BigInt(depositsPerCustomer);
  const f = MEASURED_FEES;
  // An account must hold two base reserves, plus one for each trustline.
  const perAccount = baseReserve * (trustline ? 3n : 2n);
  return [
    {
      approach: "Shared address + memo",
      locked: 0n,
      spent: 0n,
      keysToGuard: 1,
      note: "Free on chain. The cost is every deposit sent with a missing or wrong memo.",
    },
    {
      approach: "One account per customer",
      locked: n * perAccount,
      // Create each account (and its trustline), then sweep every deposit to the main account.
      spent: n * f.classicOperation * (trustline ? 2n : 1n) + n * d * f.classicOperation,
      keysToGuard: customers,
      note: "Reserves stay locked until each account is merged back.",
    },
    {
      approach: "W-Pay (W... address per customer)",
      locked: 0n,
      spent: n * (f.firstDepositRecord + (d - 1n) * f.repeatDepositRecord + d * f.depositNote + f.payout),
      keysToGuard: 1,
      note: "An address costs nothing until it is paid. Fees are for the watchtower's note and the contract's own record of each deposit.",
    },
  ];
};

/**
 * Deposits per customer after which W-Pay's fees add up to more than the reserve an account would
 * have locked. Below this W-Pay ties up less money; far above it, accounts are cheaper to run.
 */
export const breakEvenDeposits = (baseReserve: bigint, trustline: boolean): number => {
  const f = MEASURED_FEES;
  const reserve = baseReserve * (trustline ? 3n : 2n);
  const afterFirst = reserve - f.firstDepositRecord - f.depositNote - f.payout;
  return afterFirst <= 0n ? 1 : Number(afterFirst / (f.repeatDepositRecord + f.depositNote)) + 2;
};
