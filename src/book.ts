import type { Attestation } from "./attest";
import { type Config, log } from "./config";
import type { Db, InvoiceRow } from "./db";
import { earnedStroops, parseSplits, payoutTerms } from "./settlement";
import { depositReference, type PayoutTerm, submitTreasuryConfirm, submitTreasuryCredit } from "./stellar";

/**
 * Keeps the treasury contract's book in step with what the poller saw.
 *
 * Every deposit credited to an invoice is attested on-chain with `credit`, which also writes the
 * invoice's payout terms the first time. The contract takes this server's word only so far: the
 * terms must hash to the invoice id the buyer paid, and with a watchtower appointed the deposit
 * must match the watchtower's own note of it. From then on the contract refuses to send that
 * money anywhere but to those recipients or back to its payer. Payouts and refunds therefore wait
 * for the invoice's credits (`flush`) before they are submitted.
 */
const RETRIES = 3;
const RETRY_MS = 4_000;

export const createBook = (db: Db, config: Config, attestation: Attestation) => {
  const adminSecret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;
  const inFlight = new Map<string, Promise<void>>();

  /** The invoice's payout terms: fixed the first time they are needed, then always the same. */
  const termsFor = (invoice: InvoiceRow): PayoutTerm[] => {
    if (invoice.terms) return JSON.parse(invoice.terms) as PayoutTerm[];
    const merchant = invoice.merchant_id ? db.getMerchant(invoice.merchant_id) : undefined;
    if (!merchant) throw new Error("invoice has no merchant to pay out to");
    const terms = payoutTerms(
      merchant.payout_address,
      parseSplits(invoice.splits),
      config.PLATFORM_FEE_ADDRESS ? { to: config.PLATFORM_FEE_ADDRESS, bps: config.PLATFORM_FEE_BPS } : undefined,
    );
    db.setInvoiceTerms(invoice.id, JSON.stringify(terms));
    return terms;
  };

  const send = async (eventId: string): Promise<void> => {
    const row = db.getCredit(eventId);
    if (!row || row.status === "SENT") return;
    if (!adminSecret) throw new Error("set TREASURY_ADMIN_SECRET to record deposits in the treasury contract");
    const event = db.getEvent(eventId);
    const invoice = db.getInvoice(row.invoice_id);
    if (!event || !invoice) throw new Error(`credit ${eventId} has no event or invoice`);
    // What the invoice owes its recipients as of now: the contract uses it to decide who can take
    // what if this service ever goes silent.
    const earned = earnedStroops(db, invoice);
    const reference = depositReference(event.id);
    try {
      // The contract wants the watchtower's note of this deposit first; give it a moment to arrive.
      await attestation.wait(reference);
      const tx = await submitTreasuryCredit({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        adminSecret,
        treasuryContractId: config.TREASURY_CONTRACT_ID,
        muxedId: invoice.muxed_id,
        assetContractId: invoice.asset_contract_id,
        terms: termsFor(invoice),
        from: event.from_address,
        stroops: BigInt(event.amount),
        // The contract ignores a reference it has already credited, so a retry can never double-credit.
        reference,
        earned,
        // Rows made before ids were bound have no salt; the contract still knows their invoices.
        salt: invoice.salt ? Buffer.from(invoice.salt, "hex") : Buffer.alloc(32),
      });
      db.updateCredit(eventId, "SENT", tx.txHash, null);
      if (invoice.kind === "tab") db.setTabReported(invoice.id, earned.toString());
      log("info", "deposit credited on-chain", { invoiceId: invoice.id, eventId, txHash: tx.txHash });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      db.updateCredit(eventId, "PENDING", null, message);
      log("error", "on-chain credit failed (will be retried before any payout or refund)", {
        invoiceId: invoice.id,
        eventId,
        error: message,
      });
      throw err;
    }
  };

  const credit = (eventId: string): Promise<void> => {
    const running = inFlight.get(eventId);
    if (running) return running;
    const p = send(eventId).finally(() => inFlight.delete(eventId));
    inFlight.set(eventId, p);
    return p;
  };

  /**
   * A tab is spent request by request with no deposit to carry the new figure, so it is reported
   * on its own: one `confirm` per tab whose spending moved since the last report.
   */
  const reportTabs = async (): Promise<number> => {
    if (!adminSecret) return 0;
    let sent = 0;
    for (const tab of db.tabsToReport()) {
      const invoice = db.getInvoice(tab.invoice_id);
      if (!invoice) continue;
      try {
        for (const row of db.pendingCreditsForInvoice(invoice.id)) await credit(row.event_id);
        // A credit just sent may already have carried the current figure.
        const fresh = db.getTab(invoice.id);
        if (!fresh || fresh.spent === fresh.reported) continue;
        await submitTreasuryConfirm({
          rpcUrl: config.STELLAR_RPC_URL,
          networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
          adminSecret,
          treasuryContractId: config.TREASURY_CONTRACT_ID,
          muxedId: invoice.muxed_id,
          earned: BigInt(fresh.spent),
        });
        db.setTabReported(invoice.id, fresh.spent);
        sent++;
        log("info", "tab spending reported on-chain", { invoiceId: invoice.id, spent: fresh.spent });
      } catch (err) {
        log("warn", "could not report a tab's spending to the treasury (will retry)", {
          invoiceId: invoice.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return sent;
  };
  let reporter: NodeJS.Timeout | undefined;
  let reporting: Promise<unknown> = Promise.resolve();

  return {
    enabled: Boolean(adminSecret),
    termsFor,
    reportTabs,
    /** Reports tab spending every `everyMs`; 0 turns it off. */
    startReporter: (everyMs: number): void => {
      if (reporter || !adminSecret || everyMs <= 0) return;
      reporter = setInterval(() => {
        reporting = reporting.then(reportTabs);
      }, everyMs);
      reporter.unref();
    },
    stopReporter: async (): Promise<void> => {
      clearInterval(reporter);
      reporter = undefined;
      await reporting;
    },
    /** Fire-and-forget attestation of one deposit, started as soon as the poller has stored it. */
    dispatch: (eventId: string): void => {
      if (!adminSecret) return;
      // A busy RPC or a sequence clash is common and harmless to retry: the contract ignores repeats.
      const attempt = (left: number): void => {
        void credit(eventId).catch(() => {
          if (left > 0) setTimeout(() => attempt(left - 1), RETRY_MS).unref();
        });
      };
      attempt(RETRIES);
    },
    /** Resolves once every deposit of the invoice is credited on-chain; rejects if one cannot be. */
    flush: async (invoiceId: string): Promise<void> => {
      for (const row of db.pendingCreditsForInvoice(invoiceId)) await credit(row.event_id);
    },
    /** Credits left unfinished by a previous process. */
    resumePending: (): void => {
      if (adminSecret) for (const row of db.pendingCredits()) void credit(row.event_id).catch(() => undefined);
    },
    idle: async (): Promise<void> => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    },
  };
};

export type Book = ReturnType<typeof createBook>;
