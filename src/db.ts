import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type InvoiceStatus = "PENDING" | "UNDERPAID" | "PAID" | "OVERPAID";
export type DeliveryStatus = "PENDING" | "DELIVERED" | "FAILED";
export type SettlementStatus = "PENDING" | "SENT" | "FAILED";
export type EventMatch = "MATCHED" | "NO_MUXED_ID" | "UNKNOWN_MUXED_ID" | "ASSET_MISMATCH" | "EXPIRED";
export type RefundReason = "OVERPAYMENT" | "UNKNOWN_INVOICE" | "WRONG_ASSET" | "EXPIRED";
export type RefundStatus = "PENDING" | "SENT" | "FAILED";

// uint64 ids and i128 amounts do not fit SQLite's signed 64-bit INTEGER, so both are stored as decimal TEXT.
export interface MerchantRow {
  id: string;
  name: string;
  api_key_hash: string;
  payout_address: string;
  created_at: string;
}

export interface SettlementRow {
  id: number;
  invoice_id: string;
  amount: string;
  to_address: string;
  tx_hash: string | null;
  status: SettlementStatus;
  error: string | null;
  /** JSON array of { to, amount, label } actually paid in the payout transaction. */
  breakdown: string | null;
  created_at: string;
  updated_at: string;
}

export interface RefundRow {
  id: number;
  event_id: string;
  invoice_id: string | null;
  reason: RefundReason;
  asset_contract_id: string;
  to_address: string;
  amount: string;
  status: RefundStatus;
  tx_hash: string | null;
  error: string | null;
  /** Set just before the transaction is submitted; NULL means it is safe to (re)submit. */
  attempted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvoiceRow {
  id: string;
  merchant_id: string | null;
  order_ref: string;
  asset_contract_id: string;
  expected_amount: string;
  received_amount: string;
  muxed_id: string;
  w_address: string;
  status: InvoiceStatus;
  webhook_url: string | null;
  /** ISO time after which payments are refunded instead of credited. */
  expires_at: string | null;
  /** JSON array of { to, bps, label } paid alongside the merchant on settlement. */
  splits: string | null;
  /** Set when the invoice was priced in fiat: the amount, its currency, and the locked asset price. */
  fiat_amount: string | null;
  fiat_currency: string | null;
  fiat_rate: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventRow {
  id: string;
  invoice_id: string | null;
  match: EventMatch;
  tx_hash: string;
  ledger: number;
  ledger_closed_at: string;
  asset_contract_id: string;
  from_address: string;
  amount: string;
  to_muxed_id: string | null;
  created_at: string;
}

export interface DeliveryRow {
  id: number;
  invoice_id: string;
  url: string;
  payload: string;
  signature: string;
  status: DeliveryStatus;
  attempts: number;
  status_code: number | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const SCHEMA = `
-- Only the SHA-256 of the API key is stored; the key itself is shown once at signup.
CREATE TABLE IF NOT EXISTS merchants (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  api_key_hash   TEXT NOT NULL UNIQUE,
  payout_address TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
  id                TEXT PRIMARY KEY,
  merchant_id       TEXT REFERENCES merchants (id),
  order_ref         TEXT NOT NULL,
  asset_contract_id TEXT NOT NULL,
  expected_amount   TEXT NOT NULL,
  received_amount   TEXT NOT NULL DEFAULT '0',
  muxed_id          TEXT NOT NULL UNIQUE,
  w_address         TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','UNDERPAID','PAID','OVERPAID')),
  webhook_url       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices (created_at DESC);

CREATE TABLE IF NOT EXISTS sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- id is the RPC event id (TOID-index): the PRIMARY KEY is the dedup guarantee.
CREATE TABLE IF NOT EXISTS events (
  id                TEXT PRIMARY KEY,
  invoice_id        TEXT REFERENCES invoices (id),
  match             TEXT NOT NULL,
  tx_hash           TEXT NOT NULL,
  ledger            INTEGER NOT NULL,
  ledger_closed_at  TEXT NOT NULL,
  asset_contract_id TEXT NOT NULL,
  from_address      TEXT NOT NULL,
  amount            TEXT NOT NULL,
  to_muxed_id       TEXT,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_invoice ON events (invoice_id);

CREATE TABLE IF NOT EXISTS deliveries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id  TEXT NOT NULL REFERENCES invoices (id),
  url         TEXT NOT NULL,
  payload     TEXT NOT NULL,
  signature   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','FAILED')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER,
  error       TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries (status);

-- Payouts from the treasury to the merchant. PENDING + SENT rows count as already paid out,
-- so a payout whose outcome is unknown (crash mid-submit) is never sent twice.
CREATE TABLE IF NOT EXISTS settlements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id TEXT NOT NULL REFERENCES invoices (id),
  amount     TEXT NOT NULL,
  to_address TEXT NOT NULL,
  tx_hash    TEXT,
  status     TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED')),
  error      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_settlements_invoice ON settlements (invoice_id);

-- Money sent back to the payer. One refund per deposit event (UNIQUE event_id), so a replayed
-- event can never be refunded twice. The row is inserted in the same transaction as the event.
CREATE TABLE IF NOT EXISTS refunds (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id          TEXT NOT NULL UNIQUE REFERENCES events (id),
  invoice_id        TEXT REFERENCES invoices (id),
  reason            TEXT NOT NULL,
  asset_contract_id TEXT NOT NULL,
  to_address        TEXT NOT NULL,
  amount            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED')),
  tx_hash           TEXT,
  error             TEXT,
  attempted_at      TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_invoice ON refunds (invoice_id);

-- Pay-per-request: an invoice buys exactly one response.
CREATE TABLE IF NOT EXISTS paywall_access (
  invoice_id  TEXT PRIMARY KEY REFERENCES invoices (id),
  resource    TEXT NOT NULL,
  consumed_at TEXT
);
`;

const now = (): string => new Date().toISOString();

export const openDb = (dbPath: string) => {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const sql = new Database(dbPath);
  sql.pragma("journal_mode = WAL");
  sql.pragma("foreign_keys = ON");
  sql.exec(SCHEMA);
  // Databases created before merchants existed: add the column in place.
  const invoiceCols = sql.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('invoices')").all();
  if (!invoiceCols.some((c) => c.name === "merchant_id"))
    sql.exec("ALTER TABLE invoices ADD COLUMN merchant_id TEXT REFERENCES merchants (id)");
  if (!invoiceCols.some((c) => c.name === "expires_at")) sql.exec("ALTER TABLE invoices ADD COLUMN expires_at TEXT");
  if (!invoiceCols.some((c) => c.name === "splits")) sql.exec("ALTER TABLE invoices ADD COLUMN splits TEXT");
  for (const col of ["fiat_amount", "fiat_currency", "fiat_rate"]) {
    if (!invoiceCols.some((c) => c.name === col)) sql.exec(`ALTER TABLE invoices ADD COLUMN ${col} TEXT`);
  }
  const settlementCols = sql.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('settlements')").all();
  if (!settlementCols.some((c) => c.name === "breakdown")) sql.exec("ALTER TABLE settlements ADD COLUMN breakdown TEXT");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_invoices_merchant ON invoices (merchant_id, created_at DESC)");

  const stmts = {
    insertInvoice: sql.prepare(
      `INSERT INTO invoices (id, merchant_id, order_ref, asset_contract_id, expected_amount, muxed_id, w_address, webhook_url, expires_at, splits, fiat_amount, fiat_currency, fiat_rate, created_at, updated_at)
       VALUES (@id, @merchant_id, @order_ref, @asset_contract_id, @expected_amount, @muxed_id, @w_address, @webhook_url, @expires_at, @splits, @fiat_amount, @fiat_currency, @fiat_rate, @ts, @ts)`,
    ),
    invoiceById: sql.prepare<[string], InvoiceRow>("SELECT * FROM invoices WHERE id = ?"),
    invoiceByMuxedId: sql.prepare<[string], InvoiceRow>("SELECT * FROM invoices WHERE muxed_id = ?"),
    listInvoices: sql.prepare<[string, number], InvoiceRow>(
      "SELECT * FROM invoices WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ),
    insertMerchant: sql.prepare("INSERT INTO merchants (id, name, api_key_hash, payout_address, created_at) VALUES (?, ?, ?, ?, ?)"),
    merchantById: sql.prepare<[string], MerchantRow>("SELECT * FROM merchants WHERE id = ?"),
    merchantByKeyHash: sql.prepare<[string], MerchantRow>("SELECT * FROM merchants WHERE api_key_hash = ?"),
    insertSettlement: sql.prepare(
      "INSERT INTO settlements (invoice_id, amount, to_address, breakdown, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    insertRefund: sql.prepare(
      `INSERT OR IGNORE INTO refunds (event_id, invoice_id, reason, asset_contract_id, to_address, amount, created_at, updated_at)
       VALUES (@event_id, @invoice_id, @reason, @asset_contract_id, @to_address, @amount, @ts, @ts)`,
    ),
    refundById: sql.prepare<[number], RefundRow>("SELECT * FROM refunds WHERE id = ?"),
    markRefundAttempted: sql.prepare(
      "UPDATE refunds SET attempted_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING' AND attempted_at IS NULL",
    ),
    updateRefund: sql.prepare("UPDATE refunds SET status = ?, tx_hash = ?, error = ?, updated_at = ? WHERE id = ?"),
    refundsForInvoices: sql.prepare<[string], RefundRow>(
      "SELECT r.* FROM refunds r, json_each(?) j WHERE r.invoice_id = j.value ORDER BY r.id",
    ),
    unattemptedRefunds: sql.prepare<[], RefundRow>("SELECT * FROM refunds WHERE status = 'PENDING' AND attempted_at IS NULL ORDER BY id"),
    listRefundsForMerchant: sql.prepare<[string, number], RefundRow>(
      `SELECT r.* FROM refunds r LEFT JOIN invoices i ON i.id = r.invoice_id
       WHERE r.invoice_id IS NULL OR i.merchant_id = ? ORDER BY r.id DESC LIMIT ?`,
    ),
    insertAccess: sql.prepare("INSERT INTO paywall_access (invoice_id, resource) VALUES (?, ?)"),
    getAccess: sql.prepare<[string], { invoice_id: string; resource: string; consumed_at: string | null }>(
      "SELECT * FROM paywall_access WHERE invoice_id = ?",
    ),
    consumeAccess: sql.prepare("UPDATE paywall_access SET consumed_at = ? WHERE invoice_id = ? AND consumed_at IS NULL"),
    updateSettlement: sql.prepare("UPDATE settlements SET status = ?, tx_hash = ?, error = ?, updated_at = ? WHERE id = ?"),
    settlementById: sql.prepare<[number], SettlementRow>("SELECT * FROM settlements WHERE id = ?"),
    settlementsForInvoices: sql.prepare<[string], SettlementRow>(
      "SELECT s.* FROM settlements s, json_each(?) j WHERE s.invoice_id = j.value ORDER BY s.id",
    ),
    updateInvoice: sql.prepare("UPDATE invoices SET received_amount = ?, status = ?, updated_at = ? WHERE id = ?"),
    insertEvent: sql.prepare(
      `INSERT OR IGNORE INTO events (id, invoice_id, match, tx_hash, ledger, ledger_closed_at, asset_contract_id, from_address, amount, to_muxed_id, created_at)
       VALUES (@id, @invoice_id, @match, @tx_hash, @ledger, @ledger_closed_at, @asset_contract_id, @from_address, @amount, @to_muxed_id, @created_at)`,
    ),
    eventsForInvoices: sql.prepare<[string], EventRow>(
      "SELECT e.* FROM events e, json_each(?) j WHERE e.invoice_id = j.value ORDER BY e.ledger, e.id",
    ),
    listEvents: sql.prepare<[number], EventRow>("SELECT * FROM events ORDER BY ledger DESC, id DESC LIMIT ?"),
    // A merchant sees payments to its own invoices plus transfers nobody could be credited for.
    listEventsForMerchant: sql.prepare<[string, number], EventRow>(
      `SELECT e.* FROM events e LEFT JOIN invoices i ON i.id = e.invoice_id
       WHERE e.invoice_id IS NULL OR i.merchant_id = ? ORDER BY e.ledger DESC, e.id DESC LIMIT ?`,
    ),
    getState: sql.prepare<[string], { value: string }>("SELECT value FROM sync_state WHERE key = ?"),
    setState: sql.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    delState: sql.prepare("DELETE FROM sync_state WHERE key = ?"),
    insertDelivery: sql.prepare(
      "INSERT INTO deliveries (invoice_id, url, payload, signature, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    deliveryById: sql.prepare<[number], DeliveryRow>("SELECT * FROM deliveries WHERE id = ?"),
    pendingDeliveries: sql.prepare<[], DeliveryRow>("SELECT * FROM deliveries WHERE status = 'PENDING' ORDER BY id"),
    listDeliveries: sql.prepare<[number], DeliveryRow>("SELECT * FROM deliveries ORDER BY id DESC LIMIT ?"),
    listDeliveriesForMerchant: sql.prepare<[string, number], DeliveryRow>(
      "SELECT d.* FROM deliveries d JOIN invoices i ON i.id = d.invoice_id WHERE i.merchant_id = ? ORDER BY d.id DESC LIMIT ?",
    ),
    updateDelivery: sql.prepare("UPDATE deliveries SET status = ?, attempts = ?, status_code = ?, error = ?, updated_at = ? WHERE id = ?"),
  };

  return {
    sql,
    close: () => sql.close(),
    transaction: <T>(fn: () => T): T => sql.transaction(fn)(),

    insertMerchant: (m: Pick<MerchantRow, "id" | "name" | "api_key_hash" | "payout_address">) =>
      stmts.insertMerchant.run(m.id, m.name, m.api_key_hash, m.payout_address, now()),
    getMerchant: (id: string) => stmts.merchantById.get(id),
    getMerchantByKeyHash: (hash: string) => stmts.merchantByKeyHash.get(hash),

    insertInvoice: (
      i: Pick<InvoiceRow, "id" | "order_ref" | "asset_contract_id" | "expected_amount" | "muxed_id" | "w_address" | "webhook_url"> &
        Partial<Pick<InvoiceRow, "merchant_id" | "expires_at" | "splits" | "fiat_amount" | "fiat_currency" | "fiat_rate">>,
    ) =>
      stmts.insertInvoice.run({
        merchant_id: null,
        expires_at: null,
        splits: null,
        fiat_amount: null,
        fiat_currency: null,
        fiat_rate: null,
        ...i,
        ts: now(),
      }),
    getInvoice: (id: string) => stmts.invoiceById.get(id),
    getInvoiceByMuxedId: (muxedId: string) => stmts.invoiceByMuxedId.get(muxedId),
    listInvoices: (merchantId: string, limit: number) => stmts.listInvoices.all(merchantId, limit),
    updateInvoice: (id: string, received: string, status: InvoiceStatus) => stmts.updateInvoice.run(received, status, now(), id),

    /** Returns false when the event id was already stored (duplicate). */
    insertEvent: (e: Omit<EventRow, "created_at">): boolean => stmts.insertEvent.run({ ...e, created_at: now() }).changes === 1,
    eventsForInvoices: (ids: string[]) => stmts.eventsForInvoices.all(JSON.stringify(ids)),
    listEvents: (limit: number) => stmts.listEvents.all(limit),
    listEventsForMerchant: (merchantId: string, limit: number) => stmts.listEventsForMerchant.all(merchantId, limit),

    insertSettlement: (invoiceId: string, amount: string, to: string, breakdown: string | null = null): number => {
      const ts = now();
      return Number(stmts.insertSettlement.run(invoiceId, amount, to, breakdown, ts, ts).lastInsertRowid);
    },

    /** Returns the new refund id, or undefined when this event already has a refund. */
    insertRefund: (
      r: Pick<RefundRow, "event_id" | "invoice_id" | "reason" | "asset_contract_id" | "to_address" | "amount">,
    ): number | undefined => {
      const res = stmts.insertRefund.run({ ...r, ts: now() });
      return res.changes === 1 ? Number(res.lastInsertRowid) : undefined;
    },
    getRefund: (id: number) => stmts.refundById.get(id),
    /** Claims a refund for submission. False if it was already attempted or is no longer pending. */
    markRefundAttempted: (id: number): boolean => {
      const ts = now();
      return stmts.markRefundAttempted.run(ts, ts, id).changes === 1;
    },
    updateRefund: (id: number, status: RefundStatus, txHash: string | null, error: string | null) =>
      stmts.updateRefund.run(status, txHash, error, now(), id),
    refundsForInvoices: (ids: string[]) => stmts.refundsForInvoices.all(JSON.stringify(ids)),
    unattemptedRefunds: () => stmts.unattemptedRefunds.all(),
    listRefundsForMerchant: (merchantId: string, limit: number) => stmts.listRefundsForMerchant.all(merchantId, limit),

    insertAccess: (invoiceId: string, resource: string) => stmts.insertAccess.run(invoiceId, resource),
    getAccess: (invoiceId: string) => stmts.getAccess.get(invoiceId),
    /** True exactly once per invoice. */
    consumeAccess: (invoiceId: string): boolean => stmts.consumeAccess.run(now(), invoiceId).changes === 1,
    updateSettlement: (id: number, status: SettlementStatus, txHash: string | null, error: string | null) =>
      stmts.updateSettlement.run(status, txHash, error, now(), id),
    getSettlement: (id: number) => stmts.settlementById.get(id),
    settlementsForInvoices: (ids: string[]) => stmts.settlementsForInvoices.all(JSON.stringify(ids)),

    getState: (key: string) => stmts.getState.get(key)?.value,
    setState: (key: string, value: string) => stmts.setState.run(key, value),
    delState: (key: string) => stmts.delState.run(key),

    insertDelivery: (invoiceId: string, url: string, payload: string, signature: string): number => {
      const ts = now();
      return Number(stmts.insertDelivery.run(invoiceId, url, payload, signature, ts, ts).lastInsertRowid);
    },
    getDelivery: (id: number) => stmts.deliveryById.get(id),
    pendingDeliveries: () => stmts.pendingDeliveries.all(),
    listDeliveries: (limit: number) => stmts.listDeliveries.all(limit),
    listDeliveriesForMerchant: (merchantId: string, limit: number) => stmts.listDeliveriesForMerchant.all(merchantId, limit),
    updateDelivery: (id: number, status: DeliveryStatus, attempts: number, statusCode: number | null, error: string | null) =>
      stmts.updateDelivery.run(status, attempts, statusCode, error, now(), id),
  };
};

export type Db = ReturnType<typeof openDb>;
