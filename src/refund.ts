import type { Attestation } from "./attest";
import type { Book } from "./book";
import { type Config, log } from "./config";
import type { Db, RefundRow } from "./db";
import {
  depositReference,
  fromStroops,
  StellarError,
  submitTreasuryGiveBack,
  submitTreasuryRefund,
  submitTreasuryWithdraw,
} from "./stellar";
import type { WebhookDispatcher } from "./webhook";

/** Refunds paid out of an invoice's own credited money; the others return deposits that were never credited. */
export const FROM_INVOICE: readonly string[] = ["OVERPAYMENT", "MERCHANT", "TAB_CLOSED"];

/** Overpayment and merchant refunds that are sent or possibly in flight: this money is not the merchant's. */
export const invoiceRefundStroops = (rows: RefundRow[]): bigint =>
  rows
    .filter((r) => (r.reason === "OVERPAYMENT" || r.reason === "MERCHANT") && r.status !== "FAILED")
    .reduce((sum, r) => sum + BigInt(r.amount), 0n);

/**
 * Sends queued refunds from the treasury back to the address that paid. Rows are created by the
 * poller inside the same transaction that records the deposit, so this module only submits.
 */
/** The treasury calls a refund can make. Tests pass a fake; the service uses Stellar. */
export interface RefundChain {
  refund: typeof submitTreasuryRefund;
  giveBack: typeof submitTreasuryGiveBack;
  withdraw: typeof submitTreasuryWithdraw;
}
const stellarRefundChain: RefundChain = {
  refund: submitTreasuryRefund,
  giveBack: submitTreasuryGiveBack,
  withdraw: submitTreasuryWithdraw,
};

export const createRefunder = (
  db: Db,
  config: Config,
  webhooks: WebhookDispatcher,
  book: Book,
  attestation: Attestation,
  chain: RefundChain = stellarRefundChain,
) => {
  const adminSecret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;
  const inFlight = new Set<Promise<void>>();

  const send = async (refundId: number): Promise<void> => {
    if (!adminSecret) return;
    const queued = db.getRefund(refundId);
    // Still inside its hold: a merchant may yet register the address this was paid to.
    if (queued?.hold_until && Date.parse(queued.hold_until) > Date.now()) return;
    const source = queued?.invoice_id && FROM_INVOICE.includes(queued.reason) ? db.getInvoice(queued.invoice_id) : undefined;
    if (source) {
      // The contract refunds only what it has on record for this invoice and this payer. If that
      // cannot be recorded now, the refund stays queued and is tried again on the next start.
      try {
        await book.flush(source.id);
      } catch {
        return;
      }
    }
    // A deposit that was never credited goes back only to the sender the watchtower noted: wait
    // for that note, and leave the refund queued for the next start if it does not come.
    if (!source && queued?.event_id) {
      try {
        await attestation.wait(depositReference(queued.event_id));
      } catch (err) {
        log("warn", "refund waits for the watchtower's note of the deposit", {
          refundId,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    // Claim it first: a refund is submitted at most once unless it definitely failed. Without this,
    // a restart in mid-send (resumeQueued) or the hold timer would send the same refund again.
    if (!db.markRefundAttempted(refundId)) return;
    const row = db.getRefund(refundId);
    if (!row) return;

    try {
      const net = {
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        adminSecret,
        treasuryContractId: config.TREASURY_CONTRACT_ID,
        to: row.to_address,
        stroops: BigInt(row.amount),
      };
      const tx = source
        ? await chain.refund({ ...net, muxedId: source.muxed_id })
        : row.event_id
          ? // Marked in the contract as dealt with, so a watchtower note for it can never pay it again.
            await chain.giveBack({ ...net, assetContractId: row.asset_contract_id, reference: depositReference(row.event_id) })
          : await chain.withdraw({ ...net, assetContractId: row.asset_contract_id });
      db.updateRefund(row.id, "SENT", tx.txHash, null);
      log("info", "refund sent", {
        refundId: row.id,
        reason: row.reason,
        to: row.to_address,
        amount: fromStroops(row.amount),
        txHash: tx.txHash,
        invoiceId: row.invoice_id,
      });

      const invoice = row.invoice_id ? db.getInvoice(row.invoice_id) : undefined;
      if (invoice?.webhook_url) {
        webhooks.dispatch(
          webhooks.enqueue(invoice.id, invoice.webhook_url, {
            type: "invoice.refunded",
            createdAt: new Date().toISOString(),
            invoice: {
              id: invoice.id,
              orderRef: invoice.order_ref,
              status: invoice.status,
              assetContractId: invoice.asset_contract_id,
              expectedAmount: fromStroops(invoice.expected_amount),
              receivedAmount: fromStroops(invoice.received_amount),
              muxedId: invoice.muxed_id,
              wAddress: invoice.w_address,
            },
            refund: {
              id: row.id,
              reason: row.reason,
              to: row.to_address,
              amount: fromStroops(row.amount),
              assetContractId: row.asset_contract_id,
              txHash: tx.txHash,
              ledger: tx.ledger,
              eventId: row.event_id,
            },
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const definite =
        err instanceof StellarError &&
        ["SIMULATION_FAILED", "SUBMIT_FAILED", "TX_FAILED", "SIGNER_NOT_FOUND", "INVALID_PAYOUT_ADDRESS"].includes(err.code);
      // Unknown outcome stays PENDING (and attempted), so it is never sent twice.
      if (definite) db.updateRefund(row.id, "FAILED", null, message);
      log("error", "refund failed", { refundId: row.id, error: message, definite });
    }
  };

  const dispatch = (refundId: number): void => {
    const p = send(refundId).finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  let holdTimer: NodeJS.Timeout | undefined;

  return {
    enabled: Boolean(adminSecret) && config.AUTO_REFUND,
    dispatch,
    /** Sends held refunds once their hold is over and nobody claimed the deposit. */
    startHoldTimer: (everyMs = 15_000): void => {
      if (holdTimer || config.UNKNOWN_HOLD_MINUTES <= 0) return;
      holdTimer = setInterval(() => {
        for (const row of db.maturedHeldRefunds()) dispatch(row.id);
      }, everyMs);
      holdTimer.unref();
    },
    stopHoldTimer: (): void => {
      clearInterval(holdTimer);
      holdTimer = undefined;
    },
    /** Refunds queued by a previous process that never reached submission. */
    resumeQueued: (): void => {
      for (const row of db.unattemptedRefunds()) dispatch(row.id);
    },
    idle: async (): Promise<void> => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
};

export type Refunder = ReturnType<typeof createRefunder>;
