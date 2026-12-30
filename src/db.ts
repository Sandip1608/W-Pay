import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type InvoiceStatus = "PENDING" | "UNDERPAID" | "PAID" | "OVERPAID";
export type DeliveryStatus = "PENDING" | "DELIVERED" | "FAILED";
export type SettlementStatus = "PENDING" | "SENT" | "FAILED";
export type EventMatch = "MATCHED" | "NO_MUXED_ID" | "UNKNOWN_MUXED_ID" | "ASSET_MISMATCH" | "EXPIRED";
export type RefundReason = "OVERPAYMENT" | "UNKNOWN_INVOICE" | "WRONG_ASSET" | "EXPIRED" | "TAB_CLOSED" | "MERCHANT";
export type CreditStatus = "PENDING" | "SENT";

/** One deposit's attestation to the treasury contract (`credit`). */
export interface CreditRow {
  event_id: string;
  invoice_id: string;
  status: CreditStatus;
  tx_hash: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}
/**
 * What a W... address is for. All three are rows in `invoices`, so events, webhooks, refunds and
 * payouts work the same way for each:
 *  - invoice: one expected amount, paid once;
 *  - deposit: a customer's permanent deposit address — any number of deposits, no expected amount;
 *  - tab:     a prepaid balance that pay-per-request calls draw down without a transaction each.
 */
export type InvoiceKind = "invoice" | "deposit" | "tab";

export interface TabRow {
  invoice_id: string;
  token_hash: string;
  /** Total drawn down so far, in stroops. Balance = received − spent − refunded on close. */
  spent: string;
  /** The `spent` figure last reported to the treasury contract, in stroops. */
  reported: string;
  requests: number;
  /** Where the unused balance goes on close: set by the opener, else the first address that funded it. */
  refund_address: string | null;
  closed_at: string | null;
}

export interface PaymentLinkRow {
  id: string;
  merchant_id: string;
  title: string;
  asset_contract_id: string;
  /** Exactly one of amount (stroops) or fiat_amount + fiat_currency is set. */
  amount: string | null;
  fiat_amount: string | null;
  fiat_currency: string | null;
  webhook_url: string | null;
  active: number;
  uses: number;
  created_at: string;
}
export type RefundStatus = "PENDING" | "SENT" | "FAILED";

// uint64 ids and i128 amounts do not fit SQLite's signed 64-bit INTEGER, so both are stored as decimal TEXT.
export interface MerchantRow {
  id: string;
  name: string;
  api_key_hash: string;
  payout_address: string;
  /** Signs this merchant's webhooks. NULL on merchants created before per-merchant secrets. */
  webhook_secret: string | null;
  /** Secret the merchant's derived addresses are computed from. NULL on merchants created before them. */
  address_key: string | null;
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
  /** The deposit being returned; NULL for a refund the merchant asked for. */
  event_id: string | null;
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
  /** Not to be sent before this time: the deposit may still be claimed by a derived address. */
  hold_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvoiceRow {
  id: string;
  kind: InvoiceKind;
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
  /** JSON payout terms: fixed when the address is made, because the invoice id is their hash. */
  terms: string | null;
  /** Hex of the 32-byte salt that, hashed with the terms, gives `muxed_id`. Null on rows made before ids were bound. */
  salt: string | null;
  created_at: string;
  updated_at: string;
}

export interface SubscriptionRow {
  invoice_id: string;
  /** Price of one period in stroops. */
  price: string;
  period_seconds: number;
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

const REFUNDS_TABLE = `
-- Money sent back to the payer. One refund per deposit event (UNIQUE event_id), so a replayed
-- event can never be refunded twice. The row is inserted in the same transaction as the event.
CREATE TABLE IF NOT EXISTS refunds (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id          TEXT UNIQUE REFERENCES events (id),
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
`;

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

${REFUNDS_TABLE}
-- Pay-per-request: an invoice buys exactly one response.
CREATE TABLE IF NOT EXISTS paywall_access (
  invoice_id  TEXT PRIMARY KEY REFERENCES invoices (id),
  resource    TEXT NOT NULL,
  consumed_at TEXT
);
`;

const LATE_SCHEMA = `
-- Prepaid balances for pay-per-request. Only the SHA-256 of the access token is stored.
CREATE TABLE IF NOT EXISTS tabs (
  invoice_id     TEXT PRIMARY KEY REFERENCES invoices (id),
  token_hash     TEXT NOT NULL UNIQUE,
  spent          TEXT NOT NULL DEFAULT '0',
  requests       INTEGER NOT NULL DEFAULT 0,
  refund_address TEXT,
  closed_at      TEXT
);

-- Deposits waiting to be (or already) attested to the treasury contract. Inserted in the same
-- transaction as the deposit event; the contract ignores a deposit it has already credited.
CREATE TABLE IF NOT EXISTS chain_credits (
  event_id   TEXT PRIMARY KEY REFERENCES events (id),
  invoice_id TEXT NOT NULL REFERENCES invoices (id),
  status     TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT')),
  tx_hash    TEXT,
  error      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credits_invoice ON chain_credits (invoice_id);

-- Reusable links: every visit creates a fresh invoice (and so a fresh W... address).
CREATE TABLE IF NOT EXISTS payment_links (
  id                TEXT PRIMARY KEY,
  merchant_id       TEXT NOT NULL REFERENCES merchants (id),
  title             TEXT NOT NULL,
  asset_contract_id TEXT NOT NULL,
  amount            TEXT,
  fiat_amount       TEXT,
  fiat_currency     TEXT,
  webhook_url       TEXT,
  active            INTEGER NOT NULL DEFAULT 1,
  uses              INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_links_merchant ON payment_links (merchant_id, created_at DESC);

-- A subscription is a deposit address with a price per period. Whether it is active is worked out
-- from the deposits, never stored.
CREATE TABLE IF NOT EXISTS subscriptions (
  invoice_id     TEXT PRIMARY KEY REFERENCES invoices (id),
  price          TEXT NOT NULL,
  period_seconds INTEGER NOT NULL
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
  if (!invoiceCols.some((c) => c.name === "kind")) sql.exec("ALTER TABLE invoices ADD COLUMN kind TEXT NOT NULL DEFAULT 'invoice'");
  if (!invoiceCols.some((c) => c.name === "terms")) sql.exec("ALTER TABLE invoices ADD COLUMN terms TEXT");
  if (!invoiceCols.some((c) => c.name === "salt")) sql.exec("ALTER TABLE invoices ADD COLUMN salt TEXT");
  const merchantCols = sql.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('merchants')").all();
  if (!merchantCols.some((c) => c.name === "webhook_secret")) sql.exec("ALTER TABLE merchants ADD COLUMN webhook_secret TEXT");
  const refundCols = sql.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('refunds')").all();
  if (!refundCols.some((c) => c.name === "hold_until")) sql.exec("ALTER TABLE refunds ADD COLUMN hold_until TEXT");
  if (!merchantCols.some((c) => c.name === "address_key")) sql.exec("ALTER TABLE merchants ADD COLUMN address_key TEXT");
  // Refunds asked for by a merchant are not tied to one deposit: older databases required one.
  const refundEvent = sql
    .prepare<[], { name: string; notnull: number }>("SELECT name, \"notnull\" FROM pragma_table_info('refunds')")
    .all();
  if (refundEvent.find((c) => c.name === "event_id")?.notnull === 1) {
    sql.transaction(() => {
      sql.exec("ALTER TABLE refunds RENAME TO refunds_old");
      sql.exec("DROP INDEX IF EXISTS idx_refunds_invoice");
      sql.exec(REFUNDS_TABLE);
      sql.exec("INSERT INTO refunds SELECT * FROM refunds_old");
      sql.exec("DROP TABLE refunds_old");
    })();
  }
  sql.exec(LATE_SCHEMA);
  const tabCols = sql.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('tabs')").all();
  if (!tabCols.some((c) => c.name === "reported")) sql.exec("ALTER TABLE tabs ADD COLUMN reported TEXT NOT NULL DEFAULT '0'");
  const settlementCols = sql.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('settlements')").all();
  if (!settlementCols.some((c) => c.name === "breakdown")) sql.exec("ALTER TABLE settlements ADD COLUMN breakdown TEXT");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_invoices_merchant ON invoices (merchant_id, created_at DESC)");

  const stmts = {
    insertInvoice: sql.prepare(
      `INSERT INTO invoices (id, kind, merchant_id, order_ref, asset_contract_id, expected_amount, muxed_id, w_address, webhook_url, expires_at, splits, fiat_amount, fiat_currency, fiat_rate, terms, salt, created_at, updated_at)
       VALUES (@id, @kind, @merchant_id, @order_ref, @asset_contract_id, @expected_amount, @muxed_id, @w_address, @webhook_url, @expires_at, @splits, @fiat_amount, @fiat_currency, @fiat_rate, @terms, @salt, @ts, @ts)`,
    ),
    invoiceById: sql.prepare<[string], InvoiceRow>("SELECT * FROM invoices WHERE id = ?"),
    invoiceByMuxedId: sql.prepare<[string], InvoiceRow>("SELECT * FROM invoices WHERE muxed_id = ?"),
    allMuxedIds: sql.prepare<[], { muxed_id: string }>("SELECT muxed_id FROM invoices"),
    listInvoices: sql.prepare<[string, number], InvoiceRow>(
      "SELECT * FROM invoices WHERE merchant_id = ? AND kind = 'invoice' ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ),
    listByKind: sql.prepare<[string, InvoiceKind, number], InvoiceRow>(
      // Subscriptions are deposit addresses too, but they are listed on their own.
      `SELECT * FROM invoices WHERE merchant_id = ? AND kind = ? AND id NOT IN (SELECT invoice_id FROM subscriptions)
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ),
    insertTab: sql.prepare("INSERT INTO tabs (invoice_id, token_hash, refund_address) VALUES (?, ?, ?)"),
    tabById: sql.prepare<[string], TabRow>("SELECT * FROM tabs WHERE invoice_id = ?"),
    tabByTokenHash: sql.prepare<[string], TabRow>("SELECT * FROM tabs WHERE token_hash = ?"),
    tabsToReport: sql.prepare<[], TabRow>("SELECT * FROM tabs WHERE spent != reported"),
    setTabReported: sql.prepare("UPDATE tabs SET reported = ? WHERE invoice_id = ?"),
    spendTab: sql.prepare("UPDATE tabs SET spent = ?, requests = requests + 1 WHERE invoice_id = ? AND closed_at IS NULL"),
    setTabRefundAddress: sql.prepare("UPDATE tabs SET refund_address = ? WHERE invoice_id = ? AND refund_address IS NULL"),
    closeTab: sql.prepare("UPDATE tabs SET closed_at = ? WHERE invoice_id = ? AND closed_at IS NULL"),
    insertLink: sql.prepare(
      `INSERT INTO payment_links (id, merchant_id, title, asset_contract_id, amount, fiat_amount, fiat_currency, webhook_url, created_at)
       VALUES (@id, @merchant_id, @title, @asset_contract_id, @amount, @fiat_amount, @fiat_currency, @webhook_url, @ts)`,
    ),
    linkById: sql.prepare<[string], PaymentLinkRow>("SELECT * FROM payment_links WHERE id = ?"),
    listLinks: sql.prepare<[string], PaymentLinkRow>(
      "SELECT * FROM payment_links WHERE merchant_id = ? ORDER BY created_at DESC, rowid DESC",
    ),
    useLink: sql.prepare("UPDATE payment_links SET uses = uses + 1 WHERE id = ?"),
    deactivateLink: sql.prepare("UPDATE payment_links SET active = 0 WHERE id = ? AND merchant_id = ?"),
    insertMerchant: sql.prepare(
      "INSERT INTO merchants (id, name, api_key_hash, payout_address, webhook_secret, address_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ),
    insertCredit: sql.prepare("INSERT OR IGNORE INTO chain_credits (event_id, invoice_id, created_at, updated_at) VALUES (?, ?, ?, ?)"),
    creditByEvent: sql.prepare<[string], CreditRow>("SELECT * FROM chain_credits WHERE event_id = ?"),
    pendingCredits: sql.prepare<[], CreditRow>("SELECT * FROM chain_credits WHERE status = 'PENDING' ORDER BY rowid"),
    pendingCreditsForInvoice: sql.prepare<[string], CreditRow>(
      "SELECT * FROM chain_credits WHERE invoice_id = ? AND status = 'PENDING' ORDER BY rowid",
    ),
    updateCredit: sql.prepare("UPDATE chain_credits SET status = ?, tx_hash = ?, error = ?, updated_at = ? WHERE event_id = ?"),
    setInvoiceTerms: sql.prepare("UPDATE invoices SET terms = ? WHERE id = ? AND terms IS NULL"),
    eventById: sql.prepare<[string], EventRow>("SELECT * FROM events WHERE id = ?"),
    merchantById: sql.prepare<[string], MerchantRow>("SELECT * FROM merchants WHERE id = ?"),
    merchantByKeyHash: sql.prepare<[string], MerchantRow>("SELECT * FROM merchants WHERE api_key_hash = ?"),
    insertSettlement: sql.prepare(
      "INSERT INTO settlements (invoice_id, amount, to_address, breakdown, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    insertRefund: sql.prepare(
      `INSERT OR IGNORE INTO refunds (event_id, invoice_id, reason, asset_contract_id, to_address, amount, hold_until, created_at, updated_at)
       VALUES (@event_id, @invoice_id, @reason, @asset_contract_id, @to_address, @amount, @hold_until, @ts, @ts)`,
    ),
    // Deposits to an address nobody had registered, whose refund is still waiting out its hold.
    heldEvents: sql.prepare<[string], EventRow>(
      `SELECT e.* FROM events e JOIN refunds r ON r.event_id = e.id
       WHERE e.to_muxed_id = ? AND e.match = 'UNKNOWN_MUXED_ID' AND r.reason = 'UNKNOWN_INVOICE'
         AND r.status = 'PENDING' AND r.attempted_at IS NULL AND r.hold_until IS NOT NULL
       ORDER BY e.ledger, e.id`,
    ),
    cancelHeldRefund: sql.prepare(
      "DELETE FROM refunds WHERE event_id = ? AND reason = 'UNKNOWN_INVOICE' AND status = 'PENDING' AND attempted_at IS NULL AND hold_until IS NOT NULL",
    ),
    claimEvent: sql.prepare("UPDATE events SET invoice_id = ?, match = 'MATCHED' WHERE id = ? AND match = 'UNKNOWN_MUXED_ID'"),
    maturedHeldRefunds: sql.prepare<[string], RefundRow>(
      "SELECT * FROM refunds WHERE status = 'PENDING' AND attempted_at IS NULL AND hold_until IS NOT NULL AND hold_until <= ? ORDER BY id",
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
    insertSubscription: sql.prepare("INSERT INTO subscriptions (invoice_id, price, period_seconds) VALUES (?, ?, ?)"),
    subscriptionById: sql.prepare<[string], SubscriptionRow>("SELECT * FROM subscriptions WHERE invoice_id = ?"),
    listSubscriptions: sql.prepare<[string, number], InvoiceRow>(
      `SELECT i.* FROM invoices i JOIN subscriptions s ON s.invoice_id = i.id
       WHERE i.merchant_id = ? ORDER BY i.created_at DESC, i.rowid DESC LIMIT ?`,
    ),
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

    insertMerchant: (
      m: Pick<MerchantRow, "id" | "name" | "api_key_hash" | "payout_address"> & {
        webhook_secret?: string | null;
        address_key?: string | null;
      },
    ) => stmts.insertMerchant.run(m.id, m.name, m.api_key_hash, m.payout_address, m.webhook_secret ?? null, m.address_key ?? null, now()),

    /** Queues a deposit for attestation to the treasury contract. Idempotent per event. */
    insertCredit: (eventId: string, invoiceId: string) => {
      const ts = now();
      stmts.insertCredit.run(eventId, invoiceId, ts, ts);
    },
    getCredit: (eventId: string) => stmts.creditByEvent.get(eventId),
    pendingCredits: () => stmts.pendingCredits.all(),
    pendingCreditsForInvoice: (invoiceId: string) => stmts.pendingCreditsForInvoice.all(invoiceId),
    updateCredit: (eventId: string, status: CreditStatus, txHash: string | null, error: string | null) =>
      stmts.updateCredit.run(status, txHash, error, now(), eventId),
    /** Writes the payout terms once; later calls leave the stored terms alone. */
    setInvoiceTerms: (invoiceId: string, terms: string) => stmts.setInvoiceTerms.run(terms, invoiceId),
    getEvent: (id: string) => stmts.eventById.get(id),
    getMerchant: (id: string) => stmts.merchantById.get(id),
    getMerchantByKeyHash: (hash: string) => stmts.merchantByKeyHash.get(hash),

    insertInvoice: (
      i: Pick<InvoiceRow, "id" | "order_ref" | "asset_contract_id" | "expected_amount" | "muxed_id" | "w_address" | "webhook_url"> &
        Partial<
          Pick<
            InvoiceRow,
            "kind" | "merchant_id" | "expires_at" | "splits" | "fiat_amount" | "fiat_currency" | "fiat_rate" | "terms" | "salt"
          >
        >,
    ) =>
      stmts.insertInvoice.run({
        kind: "invoice",
        merchant_id: null,
        expires_at: null,
        splits: null,
        fiat_amount: null,
        fiat_currency: null,
        fiat_rate: null,
        terms: null,
        salt: null,
        ...i,
        ts: now(),
      }),
    getInvoice: (id: string) => stmts.invoiceById.get(id),
    getInvoiceByMuxedId: (muxedId: string) => stmts.invoiceByMuxedId.get(muxedId),
    /** Every invoice id this service has made, for the solvency check's list of liabilities. */
    allMuxedIds: (): string[] => stmts.allMuxedIds.all().map((r) => r.muxed_id),
    listInvoices: (merchantId: string, limit: number) => stmts.listInvoices.all(merchantId, limit),
    listByKind: (merchantId: string, kind: InvoiceKind, limit: number) => stmts.listByKind.all(merchantId, kind, limit),

    insertTab: (invoiceId: string, tokenHash: string, refundAddress: string | null) =>
      stmts.insertTab.run(invoiceId, tokenHash, refundAddress),
    getTab: (invoiceId: string) => stmts.tabById.get(invoiceId),
    getTabByTokenHash: (hash: string) => stmts.tabByTokenHash.get(hash),
    /** Records one paid request. False when the tab is closed. Call inside a transaction that checked the balance. */
    spendTab: (invoiceId: string, spentAfter: string): boolean => stmts.spendTab.run(spentAfter, invoiceId).changes === 1,
    /** Tabs whose spending has moved since it was last reported to the treasury contract. */
    tabsToReport: () => stmts.tabsToReport.all(),
    setTabReported: (invoiceId: string, reported: string) => stmts.setTabReported.run(reported, invoiceId),
    setTabRefundAddress: (invoiceId: string, address: string) => stmts.setTabRefundAddress.run(address, invoiceId),
    /** True exactly once per tab. */
    closeTab: (invoiceId: string): boolean => stmts.closeTab.run(now(), invoiceId).changes === 1,

    insertLink: (
      l: Pick<
        PaymentLinkRow,
        "id" | "merchant_id" | "title" | "asset_contract_id" | "amount" | "fiat_amount" | "fiat_currency" | "webhook_url"
      >,
    ) => stmts.insertLink.run({ ...l, ts: now() }),
    getLink: (id: string) => stmts.linkById.get(id),
    listLinks: (merchantId: string) => stmts.listLinks.all(merchantId),
    useLink: (id: string) => stmts.useLink.run(id),
    deactivateLink: (id: string, merchantId: string): boolean => stmts.deactivateLink.run(id, merchantId).changes === 1,

    updateInvoice: (id: string, received: string, status: InvoiceStatus) => stmts.updateInvoice.run(received, status, now(), id),

    /** Returns false when the event id was already stored (duplicate). */
    insertSubscription: (invoiceId: string, price: string, periodSeconds: number) =>
      stmts.insertSubscription.run(invoiceId, price, periodSeconds),
    getSubscription: (invoiceId: string) => stmts.subscriptionById.get(invoiceId),
    listSubscriptions: (merchantId: string, limit: number) => stmts.listSubscriptions.all(merchantId, limit),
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
      r: Pick<RefundRow, "invoice_id" | "reason" | "asset_contract_id" | "to_address" | "amount"> & {
        event_id: string | null;
        hold_until?: string | null;
      },
    ): number | undefined => {
      const res = stmts.insertRefund.run({ hold_until: null, ...r, ts: now() });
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
    heldEvents: (muxedId: string) => stmts.heldEvents.all(muxedId),
    /**
     * Takes a held deposit away from its pending refund and gives it to an invoice. False when the
     * refund has already started (or finished): then the money is on its way back and stays so.
     */
    claimHeldEvent: (eventId: string, invoiceId: string): boolean =>
      stmts.cancelHeldRefund.run(eventId).changes === 1 && stmts.claimEvent.run(invoiceId, eventId).changes === 1,
    maturedHeldRefunds: () => stmts.maturedHeldRefunds.all(now()),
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
