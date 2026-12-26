import { Address, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { type Config, log } from "./config";
import type { Db, EventMatch, InvoiceRow, InvoiceStatus, RefundReason } from "./db";
import { fromStroops, isValidPayoutAddress, toStroops, UINT64_MAX } from "./stellar";
import { subscriptionState } from "./subscription";
import type { WebhookDispatcher } from "./webhook";

const CURSOR_KEY = "events_cursor";
const PAGE_LIMIT = 200;
const MAX_PAGES_PER_TICK = 25;

export const computeStatus = (received: bigint, expected: bigint): InvoiceStatus => {
  if (received <= 0n) return "PENDING";
  if (received < expected) return "UNDERPAID";
  return received === expected ? "PAID" : "OVERPAID";
};

/** RPC cursors are `<TOID>-<index>`; the ledger sequence is the high 32 bits of the TOID. */
export const cursorLedger = (cursor: string): number | undefined => {
  const toid = /^(\d+)-\d+$/.exec(cursor)?.[1];
  return toid === undefined ? undefined : Number(BigInt(toid) >> 32n);
};

/** Side effects a reconciled deposit asks for, started only after its transaction commits. */
interface AppliedEvent {
  deliveryIds: number[];
  /** Set when the deposit was credited to an invoice and must be attested to the treasury contract. */
  creditEventId?: string;
  statusChange?: { invoiceId: string; status: InvoiceStatus };
  refundId?: number;
}

interface DecodedTransfer {
  from: string;
  amount: bigint;
  /** uint64 from the CAP-67 data map; undefined when the payer used the bare C... address. */
  toMuxedId: bigint | undefined;
}

/**
 * CAP-67 unified `transfer` event:
 *   topics = [Symbol("transfer"), from: Address, to: Address, (sep0011_asset: String — SAC only)]
 *   data   = i128 amount                                  — destination was not muxed
 *          | Map { amount: i128, to_muxed_id: u64 | .. }  — destination was muxed
 * CAP-84: the `to` topic is always the BASE C... address; the uint64 from W... is surfaced
 * only as `to_muxed_id` in the data map.
 */
export const decodeTransferEvent = (event: rpc.Api.EventResponse, treasury: string): DecodedTransfer | undefined => {
  const [name, fromVal, toVal] = event.topic;
  if (!name || !fromVal || !toVal) return undefined;
  if (scValToNative(name) !== "transfer") return undefined;
  const from: unknown = scValToNative(fromVal);
  const to: unknown = scValToNative(toVal);
  if (typeof from !== "string" || to !== treasury) return undefined;

  const data: unknown = scValToNative(event.value);
  if (typeof data === "bigint") return { from, amount: data, toMuxedId: undefined };
  if (typeof data !== "object" || data === null) return undefined;

  const { amount, to_muxed_id: muxed } = data as Record<string, unknown>;
  if (typeof amount !== "bigint") return undefined;
  // Classic M... destinations can carry text/hash memos here; only a u64 can identify a W... invoice.
  const toMuxedId = typeof muxed === "bigint" && muxed >= 0n && muxed <= UINT64_MAX ? muxed : undefined;
  return { from, amount, toMuxedId };
};

export interface PollerHooks {
  /** Called after commit when a deposit moved an invoice to a new status. */
  onStatusChange?: (invoiceId: string, status: InvoiceStatus) => void;
  /** Called after commit when a deposit was credited to an invoice. */
  onCredited?: (eventId: string) => void;
  /** Called after commit when a refund row was queued for a deposit. */
  onRefundQueued?: (refundId: number) => void;
}

/**
 * How much of a deposit goes back to the payer, and why. Pure, so it can be tested directly.
 *  - unknown id, wrong (but real) asset, or an expired invoice: all of it — nothing was credited;
 *  - a credited deposit that pushes the invoice past its expected amount: only the excess.
 * Transfers to the bare C... address are left alone (they may be deliberate treasury top-ups), and
 * so are transfer events from contracts we do not know: the treasury holds nothing real for those.
 */
export const refundFor = (p: {
  match: EventMatch;
  amount: bigint;
  assetKnown: boolean;
  receivedBefore: bigint;
  expected: bigint;
  min: bigint;
}): { amount: bigint; reason: RefundReason } | undefined => {
  let out: { amount: bigint; reason: RefundReason } | undefined;
  if (p.match === "UNKNOWN_MUXED_ID" && p.assetKnown) out = { amount: p.amount, reason: "UNKNOWN_INVOICE" };
  else if (p.match === "ASSET_MISMATCH" && p.assetKnown) out = { amount: p.amount, reason: "WRONG_ASSET" };
  else if (p.match === "EXPIRED") out = { amount: p.amount, reason: "EXPIRED" };
  else if (p.match === "MATCHED") {
    // Only what THIS deposit pushed past the expected amount; earlier excess belongs to earlier deposits.
    const alreadyCovered = p.receivedBefore >= p.expected;
    const excess = alreadyCovered ? p.amount : p.receivedBefore + p.amount - p.expected;
    if (excess > 0n) out = { amount: excess, reason: "OVERPAYMENT" };
  }
  return out && out.amount >= p.min ? out : undefined;
};

export const createPoller = (db: Db, config: Config, webhooks: WebhookDispatcher, hooks: PollerHooks = {}) => {
  const server = new rpc.Server(config.STELLAR_RPC_URL, {
    timeout: 15_000,
    allowHttp: config.STELLAR_RPC_URL.startsWith("http://"),
  });
  const treasury = config.TREASURY_CONTRACT_ID;
  const knownAssets = new Set([config.DEMO_ASSET_CONTRACT_ID, ...(config.USDC_CONTRACT_ID ? [config.USDC_CONTRACT_ID] : [])]);
  const autoRefund = config.AUTO_REFUND && Boolean(config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET);
  const refundMin = toStroops(config.REFUND_MIN);
  const holdMs = config.UNKNOWN_HOLD_MINUTES * 60_000;

  // No contractIds filter: any asset can pay the treasury. Each event's emitting contract is
  // checked against the invoice's asset afterwards, so a look-alike contract cannot fake a payment.
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      topics: [[nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"), "*", new Address(treasury).toScVal().toXDR("base64"), "**"]],
    },
  ];

  const status = {
    running: false,
    lastTickAt: null as string | null,
    latestLedger: null as number | null,
    cursor: null as string | null,
    lastError: null as string | null,
  };
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<void> | undefined;

  interface Deposit {
    eventId: string;
    txHash: string;
    ledger: number;
    from: string;
    amount: bigint;
  }

  /**
   * Credits one deposit to its invoice: totals, status, the on-chain record and the webhook. Runs
   * inside the caller's transaction. Used when a payment arrives, and when a merchant registers a
   * derived address that was paid before the server knew it.
   */
  const creditDeposit = (result: AppliedEvent, invoice: InvoiceRow, dep: Deposit): void => {
    // Deposit addresses and tabs have no expected amount: every deposit is credited in full.
    const open = invoice.kind !== "invoice";
    db.insertCredit(dep.eventId, invoice.id);
    result.creditEventId = dep.eventId;
    const received = BigInt(invoice.received_amount) + dep.amount;
    const next = open ? "PAID" : computeStatus(received, BigInt(invoice.expected_amount));
    db.updateInvoice(invoice.id, received.toString(), next);
    // Unused tab balance goes back to whoever funded it first, unless the opener named an address.
    if (invoice.kind === "tab" && isValidPayoutAddress(dep.from)) db.setTabRefundAddress(invoice.id, dep.from);
    log("info", "payment reconciled", {
      invoiceId: invoice.id,
      orderRef: invoice.order_ref,
      from: invoice.status,
      to: next,
      txHash: dep.txHash,
      toMuxedId: invoice.muxed_id,
    });

    // A deposit address reports every deposit; an invoice reports changes of status.
    const notify = invoice.kind === "deposit" || next !== invoice.status;
    if (notify) result.statusChange = { invoiceId: invoice.id, status: next };
    // A subscription's deposit also says where the subscription stands after it.
    const plan = invoice.kind === "deposit" ? db.getSubscription(invoice.id) : undefined;
    const subscription = plan
      ? subscriptionState(
          db.eventsForInvoices([invoice.id]).map((e) => ({ at: e.ledger_closed_at, amount: BigInt(e.amount) })),
          BigInt(plan.price),
          plan.period_seconds,
          new Date(),
        )
      : undefined;
    if (notify && invoice.webhook_url) {
      result.deliveryIds.push(
        webhooks.enqueue(invoice.id, invoice.webhook_url, {
          type: subscription ? "subscription.paid" : invoice.kind === "deposit" ? "deposit.received" : "invoice.status_changed",
          ...(subscription
            ? {
                subscription: {
                  status: subscription.status,
                  active: subscription.active,
                  paidThrough: subscription.paidThrough,
                  periodsPaid: subscription.periodsPaid,
                  credit: fromStroops(subscription.credit),
                  dueForNextPeriod: fromStroops(subscription.dueForNextPeriod),
                },
              }
            : {}),
          createdAt: new Date().toISOString(),
          invoice: {
            id: invoice.id,
            kind: invoice.kind,
            orderRef: invoice.order_ref,
            status: next,
            previousStatus: invoice.status,
            assetContractId: invoice.asset_contract_id,
            expectedAmount: fromStroops(invoice.expected_amount),
            receivedAmount: fromStroops(received),
            muxedId: invoice.muxed_id,
            wAddress: invoice.w_address,
          },
          payment: {
            eventId: dep.eventId,
            txHash: dep.txHash,
            ledger: dep.ledger,
            from: dep.from,
            amount: fromStroops(dep.amount),
          },
        }),
      );
    }
  };

  /** Starts what a committed deposit asked for. */
  const afterCommit = (outcome: AppliedEvent): void => {
    for (const id of outcome.deliveryIds) webhooks.dispatch(id);
    // The on-chain credit goes first: payouts and refunds of this money wait for it.
    if (outcome.creditEventId !== undefined) hooks.onCredited?.(outcome.creditEventId);
    // Refund first: its reservation is already committed, so a payout triggered below cannot spend it.
    if (outcome.refundId !== undefined) hooks.onRefundQueued?.(outcome.refundId);
    if (outcome.statusChange) hooks.onStatusChange?.(outcome.statusChange.invoiceId, outcome.statusChange.status);
  };

  const applyEvent = (event: rpc.Api.EventResponse): void => {
    const assetContractId = event.contractId?.contractId();
    const decoded = decodeTransferEvent(event, treasury);
    if (!assetContractId || !decoded || decoded.amount <= 0n) return;

    // Everything the deposit changes is written in one transaction; the side effects it calls for
    // (webhook, refund, payout) are returned and only started after it commits.
    const outcome = db.transaction((): AppliedEvent => {
      const result: AppliedEvent = { deliveryIds: [] };
      const invoice: InvoiceRow | undefined =
        decoded.toMuxedId === undefined ? undefined : db.getInvoiceByMuxedId(decoded.toMuxedId.toString());
      const match: EventMatch =
        decoded.toMuxedId === undefined
          ? "NO_MUXED_ID"
          : !invoice
            ? "UNKNOWN_MUXED_ID"
            : invoice.asset_contract_id !== assetContractId
              ? "ASSET_MISMATCH"
              : // Judged by the ledger close time of the payment, not by when we happened to poll it.
                (invoice.expires_at && Date.parse(event.ledgerClosedAt) > Date.parse(invoice.expires_at)) ||
                  // A closed tab takes no more money: whatever arrives goes straight back.
                  (invoice.kind === "tab" && db.getTab(invoice.id)?.closed_at)
                ? "EXPIRED"
                : "MATCHED";
      // Deposit addresses and tabs have no expected amount: every deposit is credited in full.
      const open = invoice !== undefined && invoice.kind !== "invoice";

      const inserted = db.insertEvent({
        id: event.id,
        invoice_id: match === "MATCHED" ? (invoice?.id ?? null) : null,
        match,
        tx_hash: event.txHash,
        ledger: event.ledger,
        ledger_closed_at: event.ledgerClosedAt,
        asset_contract_id: assetContractId,
        from_address: decoded.from,
        amount: decoded.amount.toString(),
        to_muxed_id: decoded.toMuxedId?.toString() ?? null,
      });
      if (!inserted) return result; // duplicate event id — already reconciled

      if (autoRefund && isValidPayoutAddress(decoded.from)) {
        const refund = refundFor({
          match,
          amount: decoded.amount,
          // For a credited deposit the merchant chose the asset; otherwise only refund tokens we know are real.
          assetKnown: knownAssets.has(assetContractId),
          receivedBefore: BigInt(invoice?.received_amount ?? "0"),
          // No expected amount means nothing can be "too much".
          expected: open ? decoded.amount + BigInt(invoice?.received_amount ?? "0") : BigInt(invoice?.expected_amount ?? "0"),
          min: refundMin,
        });
        if (refund) {
          result.refundId = db.insertRefund({
            event_id: event.id,
            invoice_id: invoice?.id ?? null,
            reason: refund.reason,
            asset_contract_id: assetContractId,
            to_address: decoded.from,
            amount: refund.amount.toString(),
            // Nobody knows this address yet. Its owner may be about to register it, so wait a while.
            hold_until: refund.reason === "UNKNOWN_INVOICE" && holdMs > 0 ? new Date(Date.now() + holdMs).toISOString() : null,
          });
        }
      }

      if (match !== "MATCHED" || !invoice) {
        log("warn", "transfer to treasury not matched to an invoice", { eventId: event.id, match, txHash: event.txHash });
        return result;
      }

      creditDeposit(result, invoice, {
        eventId: event.id,
        txHash: event.txHash,
        ledger: event.ledger,
        from: decoded.from,
        amount: decoded.amount,
      });
      return result;
    });

    afterCommit(outcome);
  };

  const tick = async (): Promise<void> => {
    const health = await server.getHealth();
    let cursor = db.getState(CURSOR_KEY);
    let startLedger: number | undefined;

    if (cursor === undefined) {
      startLedger = health.latestLedger;
      log("warn", "no saved cursor (first boot): starting from the latest ledger", { startLedger });
    } else {
      const ledger = cursorLedger(cursor);
      if (ledger === undefined || ledger < health.oldestLedger) {
        startLedger = health.latestLedger;
        log("warn", "saved cursor is behind RPC retention: resetting to the latest ledger — deposits in the gap were NOT reconciled", {
          cursor,
          cursorLedger: ledger,
          oldestLedger: health.oldestLedger,
          startLedger,
        });
        cursor = undefined;
        db.delState(CURSOR_KEY);
      }
    }

    for (let page = 0; page < MAX_PAGES_PER_TICK; page++) {
      const res: rpc.Api.GetEventsResponse = await server.getEvents(
        cursor !== undefined
          ? { filters, cursor, limit: PAGE_LIMIT }
          : { filters, startLedger: startLedger ?? health.latestLedger, limit: PAGE_LIMIT },
      );
      for (const event of res.events) applyEvent(event);
      // Persist only after the page is applied: a crash replays the page, and the events PK dedups it.
      cursor = res.cursor;
      db.setState(CURSOR_KEY, cursor);
      status.latestLedger = res.latestLedger;
      status.cursor = cursor;
      if (res.events.length < PAGE_LIMIT) break;
    }
  };

  const loop = (): void => {
    ticking = tick()
      .then(() => {
        status.lastError = null;
      })
      .catch((err: unknown) => {
        status.lastError = err instanceof Error ? err.message : JSON.stringify(err);
        log("error", "poll tick failed (will retry)", { error: status.lastError });
      })
      .finally(() => {
        status.lastTickAt = new Date().toISOString();
        if (status.running) timer = setTimeout(loop, config.POLL_INTERVAL_MS);
      });
  };

  /**
   * A merchant has just registered an address. Payments that reached it while nobody knew it, and
   * whose refund is still on hold, are credited to the new invoice as if they had arrived now.
   * Returns how many deposits were claimed.
   */
  const claimHeld = (invoiceId: string): number => {
    let claimed = 0;
    const outcomes: AppliedEvent[] = [];
    db.transaction(() => {
      const registered = db.getInvoice(invoiceId);
      if (!registered) return;
      for (const event of db.heldEvents(registered.muxed_id)) {
        const invoice = db.getInvoice(invoiceId);
        if (!invoice) return;
        // The rules of a normal payment still apply: right asset, and not after the invoice expired.
        if (event.asset_contract_id !== invoice.asset_contract_id) continue;
        if (invoice.expires_at && Date.parse(event.ledger_closed_at) > Date.parse(invoice.expires_at)) continue;
        // Only if the refund has not started. Otherwise the money is already going back.
        if (!db.claimHeldEvent(event.id, invoice.id)) continue;
        const amount = BigInt(event.amount);
        const result: AppliedEvent = { deliveryIds: [] };
        const open = invoice.kind !== "invoice";
        if (autoRefund && !open && isValidPayoutAddress(event.from_address)) {
          const refund = refundFor({
            match: "MATCHED",
            amount,
            assetKnown: true,
            receivedBefore: BigInt(invoice.received_amount),
            expected: BigInt(invoice.expected_amount),
            min: refundMin,
          });
          if (refund) {
            result.refundId = db.insertRefund({
              event_id: event.id,
              invoice_id: invoice.id,
              reason: refund.reason,
              asset_contract_id: event.asset_contract_id,
              to_address: event.from_address,
              amount: refund.amount.toString(),
            });
          }
        }
        creditDeposit(result, invoice, {
          eventId: event.id,
          txHash: event.tx_hash,
          ledger: event.ledger,
          from: event.from_address,
          amount,
        });
        log("info", "held deposit claimed by a newly registered address", {
          invoiceId: invoice.id,
          eventId: event.id,
          txHash: event.tx_hash,
        });
        outcomes.push(result);
        claimed += 1;
      }
    });
    for (const outcome of outcomes) afterCommit(outcome);
    return claimed;
  };

  return {
    claimHeld,
    status: () => ({ ...status }),
    start: (): void => {
      if (status.running) return;
      status.running = true;
      loop();
    },
    stop: async (): Promise<void> => {
      status.running = false;
      clearTimeout(timer);
      await ticking;
    },
  };
};

export type Poller = ReturnType<typeof createPoller>;
