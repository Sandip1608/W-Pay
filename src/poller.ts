import { Address, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { log, type Config } from "./config";
import type { Db, EventMatch, InvoiceRow, InvoiceStatus } from "./db";
import { UINT64_MAX, fromStroops } from "./stellar";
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
}

export const createPoller = (db: Db, config: Config, webhooks: WebhookDispatcher, hooks: PollerHooks = {}) => {
  const server = new rpc.Server(config.STELLAR_RPC_URL, {
    timeout: 15_000,
    allowHttp: config.STELLAR_RPC_URL.startsWith("http://"),
  });
  const treasury = config.TREASURY_CONTRACT_ID;

  // No contractIds filter: any asset can pay the treasury. Each event's emitting contract is
  // checked against the invoice's asset afterwards, so a look-alike contract cannot fake a payment.
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      topics: [[nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"), "*", new Address(treasury).toScVal().toXDR("base64"), "**"]],
    },
  ];

  const status = { running: false, lastTickAt: null as string | null, latestLedger: null as number | null, cursor: null as string | null, lastError: null as string | null };
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<void> | undefined;

  const applyEvent = (event: rpc.Api.EventResponse): void => {
    const assetContractId = event.contractId?.contractId();
    const decoded = decodeTransferEvent(event, treasury);
    if (!assetContractId || !decoded || decoded.amount <= 0n) return;

    const deliveryIds: number[] = [];
    let changed: { invoiceId: string; status: InvoiceStatus } | undefined;
    db.transaction(() => {
      const invoice: InvoiceRow | undefined =
        decoded.toMuxedId === undefined ? undefined : db.getInvoiceByMuxedId(decoded.toMuxedId.toString());
      const match: EventMatch =
        decoded.toMuxedId === undefined ? "NO_MUXED_ID"
        : !invoice ? "UNKNOWN_MUXED_ID"
        : invoice.asset_contract_id !== assetContractId ? "ASSET_MISMATCH"
        : "MATCHED";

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
      if (!inserted) return; // duplicate event id — already reconciled

      if (match !== "MATCHED" || !invoice) {
        log("warn", "transfer to treasury not matched to an invoice", { eventId: event.id, match, txHash: event.txHash });
        return;
      }

      const received = BigInt(invoice.received_amount) + decoded.amount;
      const next = computeStatus(received, BigInt(invoice.expected_amount));
      db.updateInvoice(invoice.id, received.toString(), next);
      log("info", "payment reconciled", { invoiceId: invoice.id, orderRef: invoice.order_ref, from: invoice.status, to: next, txHash: event.txHash, toMuxedId: invoice.muxed_id });

      if (next !== invoice.status) changed = { invoiceId: invoice.id, status: next };
      if (next !== invoice.status && invoice.webhook_url) {
        deliveryIds.push(
          webhooks.enqueue(invoice.id, invoice.webhook_url, {
            type: "invoice.status_changed",
            createdAt: new Date().toISOString(),
            invoice: {
              id: invoice.id,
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
              eventId: event.id,
              txHash: event.txHash,
              ledger: event.ledger,
              from: decoded.from,
              amount: fromStroops(decoded.amount),
            },
          }),
        );
      }
    });
    for (const id of deliveryIds) webhooks.dispatch(id); // after commit
    // TS cannot see the assignment inside the transaction callback.
    const moved = changed as { invoiceId: string; status: InvoiceStatus } | undefined;
    if (moved) hooks.onStatusChange?.(moved.invoiceId, moved.status);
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
          cursor, cursorLedger: ledger, oldestLedger: health.oldestLedger, startLedger,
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
      .then(() => { status.lastError = null; })
      .catch((err: unknown) => {
        status.lastError = err instanceof Error ? err.message : JSON.stringify(err);
        log("error", "poll tick failed (will retry)", { error: status.lastError });
      })
      .finally(() => {
        status.lastTickAt = new Date().toISOString();
        if (status.running) timer = setTimeout(loop, config.POLL_INTERVAL_MS);
      });
  };

  return {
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
