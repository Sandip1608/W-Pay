import { type Config, log } from "./config";
import type { Db, RefundRow } from "./db";
import { fromStroops, StellarError, submitTreasuryWithdraw } from "./stellar";
import type { WebhookDispatcher } from "./webhook";

/** Overpayment refunds that are sent or possibly in flight: this money is not the merchant's. */
export const overpaymentRefundStroops = (rows: RefundRow[]): bigint =>
  rows.filter((r) => r.reason === "OVERPAYMENT" && r.status !== "FAILED").reduce((sum, r) => sum + BigInt(r.amount), 0n);

/**
 * Sends queued refunds from the treasury back to the address that paid. Rows are created by the
 * poller inside the same transaction that records the deposit, so this module only submits.
 */
export const createRefunder = (db: Db, config: Config, webhooks: WebhookDispatcher) => {
  const adminSecret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;
  const inFlight = new Set<Promise<void>>();

  const send = async (refundId: number): Promise<void> => {
    if (!adminSecret) return;
    // Claim it first: a refund is submitted at most once unless it definitely failed.
    if (!db.markRefundAttempted(refundId)) return;
    const row = db.getRefund(refundId);
    if (!row) return;

    try {
      const tx = await submitTreasuryWithdraw({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        adminSecret,
        treasuryContractId: config.TREASURY_CONTRACT_ID,
        assetContractId: row.asset_contract_id,
        to: row.to_address,
        stroops: BigInt(row.amount),
      });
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

  return {
    enabled: Boolean(adminSecret) && config.AUTO_REFUND,
    dispatch,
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
