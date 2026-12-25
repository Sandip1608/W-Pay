import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type InvoiceStatus = "PENDING" | "UNDERPAID" | "PAID" | "OVERPAID";
export type DeliveryStatus = "PENDING" | "DELIVERED" | "FAILED";
export type EventMatch = "MATCHED" | "NO_MUXED_ID" | "UNKNOWN_MUXED_ID" | "ASSET_MISMATCH";

// uint64 ids and i128 amounts do not fit SQLite's signed 64-bit INTEGER, so both are stored as decimal TEXT.
export interface InvoiceRow {
  id: string;
  order_ref: string;
  asset_contract_id: string;
  expected_amount: string;
  received_amount: string;
  muxed_id: string;
  w_address: string;
  status: InvoiceStatus;
  webhook_url: string | null;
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
CREATE TABLE IF NOT EXISTS invoices (
  id                TEXT PRIMARY KEY,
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
`;

const now = (): string => new Date().toISOString();

export const openDb = (dbPath: string) => {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const sql = new Database(dbPath);
  sql.pragma("journal_mode = WAL");
  sql.pragma("foreign_keys = ON");
  sql.exec(SCHEMA);

  const stmts = {
    insertInvoice: sql.prepare(
      `INSERT INTO invoices (id, order_ref, asset_contract_id, expected_amount, muxed_id, w_address, webhook_url, created_at, updated_at)
       VALUES (@id, @order_ref, @asset_contract_id, @expected_amount, @muxed_id, @w_address, @webhook_url, @ts, @ts)`,
    ),
    invoiceById: sql.prepare<[string], InvoiceRow>("SELECT * FROM invoices WHERE id = ?"),
    invoiceByMuxedId: sql.prepare<[string], InvoiceRow>("SELECT * FROM invoices WHERE muxed_id = ?"),
    listInvoices: sql.prepare<[number], InvoiceRow>("SELECT * FROM invoices ORDER BY created_at DESC, rowid DESC LIMIT ?"),
    updateInvoice: sql.prepare("UPDATE invoices SET received_amount = ?, status = ?, updated_at = ? WHERE id = ?"),
    insertEvent: sql.prepare(
      `INSERT OR IGNORE INTO events (id, invoice_id, match, tx_hash, ledger, ledger_closed_at, asset_contract_id, from_address, amount, to_muxed_id, created_at)
       VALUES (@id, @invoice_id, @match, @tx_hash, @ledger, @ledger_closed_at, @asset_contract_id, @from_address, @amount, @to_muxed_id, @created_at)`,
    ),
    eventsForInvoices: sql.prepare<[string], EventRow>(
      "SELECT e.* FROM events e, json_each(?) j WHERE e.invoice_id = j.value ORDER BY e.ledger, e.id",
    ),
    listEvents: sql.prepare<[number], EventRow>("SELECT * FROM events ORDER BY ledger DESC, id DESC LIMIT ?"),
    getState: sql.prepare<[string], { value: string }>("SELECT value FROM sync_state WHERE key = ?"),
    setState: sql.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    delState: sql.prepare("DELETE FROM sync_state WHERE key = ?"),
    insertDelivery: sql.prepare(
      "INSERT INTO deliveries (invoice_id, url, payload, signature, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    deliveryById: sql.prepare<[number], DeliveryRow>("SELECT * FROM deliveries WHERE id = ?"),
    pendingDeliveries: sql.prepare<[], DeliveryRow>("SELECT * FROM deliveries WHERE status = 'PENDING' ORDER BY id"),
    listDeliveries: sql.prepare<[number], DeliveryRow>("SELECT * FROM deliveries ORDER BY id DESC LIMIT ?"),
    updateDelivery: sql.prepare(
      "UPDATE deliveries SET status = ?, attempts = ?, status_code = ?, error = ?, updated_at = ? WHERE id = ?",
    ),
  };

  return {
    sql,
    close: () => sql.close(),
    transaction: <T>(fn: () => T): T => sql.transaction(fn)(),

    insertInvoice: (i: Pick<InvoiceRow, "id" | "order_ref" | "asset_contract_id" | "expected_amount" | "muxed_id" | "w_address" | "webhook_url">) =>
      stmts.insertInvoice.run({ ...i, ts: now() }),
    getInvoice: (id: string) => stmts.invoiceById.get(id),
    getInvoiceByMuxedId: (muxedId: string) => stmts.invoiceByMuxedId.get(muxedId),
    listInvoices: (limit: number) => stmts.listInvoices.all(limit),
    updateInvoice: (id: string, received: string, status: InvoiceStatus) => stmts.updateInvoice.run(received, status, now(), id),

    /** Returns false when the event id was already stored (duplicate). */
    insertEvent: (e: Omit<EventRow, "created_at">): boolean => stmts.insertEvent.run({ ...e, created_at: now() }).changes === 1,
    eventsForInvoices: (ids: string[]) => stmts.eventsForInvoices.all(JSON.stringify(ids)),
    listEvents: (limit: number) => stmts.listEvents.all(limit),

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
    updateDelivery: (id: number, status: DeliveryStatus, attempts: number, statusCode: number | null, error: string | null) =>
      stmts.updateDelivery.run(status, attempts, statusCode, error, now(), id),
  };
};

export type Db = ReturnType<typeof openDb>;
