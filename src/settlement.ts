import type { Book } from "./book";
import { type Config, log } from "./config";
import type { Db, InvoiceRow, SettlementRow } from "./db";
import { invoiceRefundStroops } from "./refund";
import { fromStroops, type PayoutTerm, StellarError, submitTreasurySettle } from "./stellar";
import type { WebhookDispatcher } from "./webhook";

export class SettlementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "SettlementError";
  }
}

/** Amount already paid out or possibly in flight. FAILED payouts do not count. */
export const settledStroops = (rows: SettlementRow[]): bigint =>
  rows.filter((r) => r.status !== "FAILED").reduce((sum, r) => sum + BigInt(r.amount), 0n);

export interface Split {
  to: string;
  /** Share of every payout in basis points (100 = 1%). */
  bps: number;
  label?: string;
}

export interface PayoutLine {
  to: string;
  amount: bigint;
  label: string;
}

/**
 * Who shares an invoice's payouts, as basis points adding up to 10 000. The merchant comes first
 * and takes whatever the platform fee and the splits leave; shares to the same address are merged.
 * These are the terms written to the treasury contract, which then enforces them.
 */
export const payoutTerms = (merchantAddress: string, splits: Split[], fee?: { to: string; bps: number }): PayoutTerm[] => {
  const others = [...(fee && fee.bps > 0 ? [{ to: fee.to, bps: fee.bps, label: "platform fee" }] : []), ...splits];
  const merged = new Map<string, PayoutTerm>();
  let rest = 10_000;
  for (const part of others) {
    if (part.bps <= 0) continue;
    rest -= part.bps;
    const prev = merged.get(part.to);
    const label = part.label ?? "split";
    merged.set(
      part.to,
      prev ? { to: part.to, bps: prev.bps + part.bps, label: `${prev.label} + ${label}` } : { to: part.to, bps: part.bps, label },
    );
  }
  if (rest < 0) throw new SettlementError("INVALID_SPLITS", "splits and platform fee add up to more than 100%");
  const own = merged.get(merchantAddress);
  merged.delete(merchantAddress);
  const merchantBps = rest + (own?.bps ?? 0);
  return [
    ...(merchantBps > 0 ? [{ to: merchantAddress, bps: merchantBps, label: own ? `merchant + ${own.label}` : "merchant" }] : []),
    ...merged.values(),
  ];
};

/**
 * Divides an amount by the terms exactly as the treasury contract does: every recipient after
 * the first gets floor(amount × bps / 10000) and the first gets the rest, so nothing is lost to
 * rounding. Zero lines are dropped.
 */
export const payoutLines = (amount: bigint, terms: PayoutTerm[]): PayoutLine[] => {
  const [first, ...others] = terms;
  if (!first) throw new SettlementError("INVALID_SPLITS", "payout terms are empty");
  let rest = amount;
  const lines: PayoutLine[] = [];
  for (const t of others) {
    const share = (amount * BigInt(t.bps)) / 10_000n;
    if (share <= 0n) continue;
    lines.push({ to: t.to, amount: share, label: t.label });
    rest -= share;
  }
  if (rest > 0n) lines.unshift({ to: first.to, amount: rest, label: first.label });
  return lines;
};

export const splitPayout = (amount: bigint, merchantAddress: string, splits: Split[], fee?: { to: string; bps: number }): PayoutLine[] =>
  payoutLines(amount, payoutTerms(merchantAddress, splits, fee));

export const parseSplits = (json: string | null): Split[] => (json ? (JSON.parse(json) as Split[]) : []);

/**
 * Pays what an invoice has received, minus what was already paid out or is being refunded, from
 * the pooled treasury to the merchant (and any split recipients) in one atomic transaction. Settlement never changes invoice status: that only follows
 * on-chain deposits seen by the poller.
 */
/**
 * How much of an invoice's money is owed to its recipients in total, counting what was already
 * paid out. A tab's unspent balance still belongs to whoever funded it: only what was spent is
 * earned. For anything else it is what was received, less what is being returned to payers.
 */
export const earnedStroops = (db: Db, invoice: InvoiceRow): bigint =>
  invoice.kind === "tab"
    ? BigInt(db.getTab(invoice.id)?.spent ?? "0")
    : BigInt(invoice.received_amount) - invoiceRefundStroops(db.refundsForInvoices([invoice.id]));

/** The treasury call a payout makes. Tests pass a fake; the service uses Stellar. */
export interface SettleChain {
  settle: typeof submitTreasurySettle;
}

export const createSettler = (
  db: Db,
  config: Config,
  webhooks: WebhookDispatcher,
  book: Book,
  chain: SettleChain = { settle: submitTreasurySettle },
) => {
  const adminSecret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;

  const settle = async (invoiceId: string): Promise<SettlementRow> => {
    if (!adminSecret) throw new SettlementError("TREASURY_ADMIN_NOT_CONFIGURED", "set TREASURY_ADMIN_SECRET to enable payouts");

    // Read the outstanding amount and reserve it in one synchronous step, so two concurrent
    // calls for the same invoice cannot both pay it out.
    const reserved = db.transaction((): { id: number; invoice: InvoiceRow; to: string; amount: bigint; lines: PayoutLine[] } => {
      const invoice = db.getInvoice(invoiceId);
      if (!invoice) throw new SettlementError("INVOICE_NOT_FOUND", "invoice not found");
      const merchant = invoice.merchant_id ? db.getMerchant(invoice.merchant_id) : undefined;
      if (!merchant) throw new SettlementError("NO_MERCHANT", "invoice has no merchant to pay out to");
      const amount = earnedStroops(db, invoice) - settledStroops(db.settlementsForInvoices([invoice.id]));
      if (amount <= 0n) throw new SettlementError("NOTHING_TO_SETTLE", "everything received on this invoice was already paid out");
      // The same terms the contract holds for this invoice, so the breakdown recorded here is what it pays.
      const lines = payoutLines(amount, book.termsFor(invoice));
      const breakdown = JSON.stringify(lines.map((l) => ({ to: l.to, amount: l.amount.toString(), label: l.label })));
      return {
        id: db.insertSettlement(invoice.id, amount.toString(), merchant.payout_address, breakdown),
        invoice,
        to: merchant.payout_address,
        amount,
        lines,
      };
    });

    try {
      // The contract pays only money it has on record for this invoice: make sure it is recorded.
      await book.flush(invoiceId).catch((err: unknown) => {
        throw new StellarError(
          "CREDIT_FAILED",
          `deposit could not be recorded in the treasury contract: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      const tx = await chain.settle({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        adminSecret,
        treasuryContractId: config.TREASURY_CONTRACT_ID,
        muxedId: reserved.invoice.muxed_id,
        stroops: reserved.amount,
      });
      db.updateSettlement(reserved.id, "SENT", tx.txHash, null);
      log("info", "invoice settled", {
        invoiceId,
        settlementId: reserved.id,
        to: reserved.to,
        amount: fromStroops(reserved.amount),
        txHash: tx.txHash,
      });

      if (reserved.invoice.webhook_url) {
        const fresh = db.getInvoice(invoiceId) ?? reserved.invoice;
        webhooks.dispatch(
          webhooks.enqueue(invoiceId, reserved.invoice.webhook_url, {
            type: "invoice.settled",
            createdAt: new Date().toISOString(),
            invoice: {
              id: fresh.id,
              orderRef: fresh.order_ref,
              status: fresh.status,
              assetContractId: fresh.asset_contract_id,
              expectedAmount: fromStroops(fresh.expected_amount),
              receivedAmount: fromStroops(fresh.received_amount),
              muxedId: fresh.muxed_id,
              wAddress: fresh.w_address,
            },
            settlement: {
              id: reserved.id,
              to: reserved.to,
              amount: fromStroops(reserved.amount),
              breakdown: reserved.lines.map((l) => ({ to: l.to, amount: fromStroops(l.amount), label: l.label })),
              txHash: tx.txHash,
              ledger: tx.ledger,
            },
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // SUBMIT_FAILED / TX_FAILED / simulation errors mean nothing was paid: release the reservation.
      // Anything else (e.g. a timeout while waiting for inclusion) is unknown: keep it PENDING so it
      // is not paid twice, and leave it for a human to check.
      const definite =
        err instanceof StellarError &&
        ["SIMULATION_FAILED", "SUBMIT_FAILED", "TX_FAILED", "SIGNER_NOT_FOUND", "INVALID_PAYOUT_ADDRESS", "CREDIT_FAILED"].includes(
          err.code,
        );
      if (definite) db.updateSettlement(reserved.id, "FAILED", null, message);
      log("error", "settlement failed", { invoiceId, settlementId: reserved.id, error: message, released: definite });
      throw new SettlementError(
        err instanceof StellarError ? err.code : "SETTLEMENT_FAILED",
        definite ? message : `${message} (payout outcome unknown: left PENDING, check the treasury before retrying)`,
        err instanceof StellarError ? err.details : undefined,
      );
    }
    const row = db.getSettlement(reserved.id);
    if (!row) throw new SettlementError("SETTLEMENT_FAILED", "settlement row disappeared");
    return row;
  };

  return {
    enabled: Boolean(adminSecret),
    settle,
    /** Fire-and-forget payout used by AUTO_SETTLE; failures are logged and stay visible on the invoice. */
    settleInBackground: (invoiceId: string): void => {
      void settle(invoiceId).catch(() => undefined);
    },
  };
};

export type Settler = ReturnType<typeof createSettler>;
