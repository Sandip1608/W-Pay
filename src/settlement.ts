import { type Config, log } from "./config";
import type { Db, InvoiceRow, SettlementRow } from "./db";
import { overpaymentRefundStroops } from "./refund";
import { fromStroops, StellarError, submitTreasuryPayout } from "./stellar";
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
 * Divides a payout: platform fee and each split take floor(amount × bps / 10000); the merchant
 * gets the remainder, so nothing is lost to rounding. Zero lines are dropped and lines to the
 * same address are merged.
 */
export const splitPayout = (amount: bigint, merchantAddress: string, splits: Split[], fee?: { to: string; bps: number }): PayoutLine[] => {
  const lines: PayoutLine[] = [];
  let rest = amount;
  for (const part of [...(fee && fee.bps > 0 ? [{ to: fee.to, bps: fee.bps, label: "platform fee" }] : []), ...splits]) {
    const share = (amount * BigInt(part.bps)) / 10_000n;
    if (share <= 0n) continue;
    lines.push({ to: part.to, amount: share, label: part.label ?? "split" });
    rest -= share;
  }
  if (rest < 0n) throw new SettlementError("INVALID_SPLITS", "splits and platform fee add up to more than 100%");
  if (rest > 0n) lines.unshift({ to: merchantAddress, amount: rest, label: "merchant" });
  const merged = new Map<string, PayoutLine>();
  for (const l of lines) {
    const prev = merged.get(l.to);
    merged.set(l.to, prev ? { to: l.to, amount: prev.amount + l.amount, label: `${prev.label} + ${l.label}` } : l);
  }
  return [...merged.values()];
};

export const parseSplits = (json: string | null): Split[] => (json ? (JSON.parse(json) as Split[]) : []);

/**
 * Pays what an invoice has received, minus what was already paid out or is being refunded, from
 * the pooled treasury to the merchant (and any split recipients) in one atomic transaction. Settlement never changes invoice status: that only follows
 * on-chain deposits seen by the poller.
 */
export const createSettler = (db: Db, config: Config, webhooks: WebhookDispatcher) => {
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
      // A tab's unspent balance still belongs to whoever funded it: only what was spent is earned.
      const earned =
        invoice.kind === "tab"
          ? BigInt(db.getTab(invoice.id)?.spent ?? "0")
          : BigInt(invoice.received_amount) - overpaymentRefundStroops(db.refundsForInvoices([invoice.id]));
      const amount = earned - settledStroops(db.settlementsForInvoices([invoice.id]));
      if (amount <= 0n) throw new SettlementError("NOTHING_TO_SETTLE", "everything received on this invoice was already paid out");
      const lines = splitPayout(
        amount,
        merchant.payout_address,
        parseSplits(invoice.splits),
        config.PLATFORM_FEE_ADDRESS ? { to: config.PLATFORM_FEE_ADDRESS, bps: config.PLATFORM_FEE_BPS } : undefined,
      );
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
      const tx = await submitTreasuryPayout({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        adminSecret,
        treasuryContractId: config.TREASURY_CONTRACT_ID,
        assetContractId: reserved.invoice.asset_contract_id,
        payments: reserved.lines.map((l) => ({ to: l.to, stroops: l.amount })),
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
        ["SIMULATION_FAILED", "SUBMIT_FAILED", "TX_FAILED", "SIGNER_NOT_FOUND", "INVALID_PAYOUT_ADDRESS"].includes(err.code);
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
