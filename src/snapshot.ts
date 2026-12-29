import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type Database from "better-sqlite3";
import pg from "pg";
import { log } from "./config";

/*
 * A copy of the SQLite database kept in Postgres, for hosts with no persistent disk (Render's free plan).
 *
 * The service keeps running on its local SQLite file, with the same synchronous transactions as
 * before: a deposit, its refund and its status change are still written together or not at all.
 * Postgres only holds a compressed copy of that file:
 *
 * - at boot, before the database is opened, the latest copy is written to DB_PATH;
 * - while running, a copy is saved a few seconds after anything changes, and once more at shutdown.
 *
 * Each boot takes the next "generation" in the same statement that reads the copy. A save names its
 * generation and is refused once a newer server has booted, so an instance that is being replaced
 * during a deploy cannot overwrite what its successor has written. What can be lost is at most the
 * last few seconds of writes before a crash; payments themselves stay on chain and in the contract.
 *
 * The table lives in its own schema, `wpay`: Supabase's REST API serves only `public`, and the copy
 * holds webhook secrets and address keys.
 */

const SETUP = `
CREATE SCHEMA IF NOT EXISTS wpay;
CREATE TABLE IF NOT EXISTS wpay.snapshot (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  generation  BIGINT NOT NULL,
  data        BYTEA,
  bytes       INTEGER,
  saved_at    TIMESTAMPTZ
);
ALTER TABLE wpay.snapshot ENABLE ROW LEVEL SECURITY;
`;

const isLocal = (url: string): boolean => {
  const host = new URL(url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
};

export const connectSnapshotDb = (url: string): pg.Pool => {
  // Hosted Postgres (Supabase included) needs TLS; its certificate chain is the provider's own.
  const pool = new pg.Pool({ connectionString: url, max: 2, ssl: isLocal(url) ? false : { rejectUnauthorized: false } });
  pool.on("error", (err) => log("warn", "snapshot database connection dropped", { error: err.message }));
  return pool;
};

/**
 * Takes the next generation and, if a copy exists, writes it to `dbPath`. Call before opening the
 * database. Returns the generation this process must name when it saves.
 */
export const restoreSnapshot = async (pool: pg.Pool, dbPath: string): Promise<{ generation: number; restoredBytes: number }> => {
  await pool.query(SETUP);
  const { rows } = await pool.query<{ generation: string; data: Buffer | null }>(
    `INSERT INTO wpay.snapshot (id, generation) VALUES (1, 1)
     ON CONFLICT (id) DO UPDATE SET generation = wpay.snapshot.generation + 1
     RETURNING generation, data`,
  );
  const row = rows[0];
  if (!row) throw new Error("snapshot: the generation row was not returned");
  const generation = Number(row.generation);
  const data = row.data;
  if (!data || dbPath === ":memory:") {
    log("info", "snapshot: nothing to restore", { generation });
    return { generation, restoredBytes: 0 };
  }
  const file = zlib.gunzipSync(data);
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  if (fs.existsSync(dbPath)) fs.renameSync(dbPath, `${dbPath}.before-restore`);
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true });
  fs.writeFileSync(dbPath, file);
  log("info", "snapshot: database restored", { generation, bytes: file.length });
  return { generation, restoredBytes: file.length };
};

/** Saves the database to Postgres a few seconds after it changes, and on stop(). */
/** The poller moves its cursor every few seconds. That alone is saved at most this often. */
const CURSOR_ONLY_SAVE_MS = 10 * 60_000;
const CURSOR_KEY = "events_cursor";

/**
 * Counts writes to every table except the poller's cursor, with TEMP triggers: they live only on
 * this connection and are not part of the copy. A restore with an older cursor is safe, since the
 * poller replays events and records each one once (INSERT OR IGNORE).
 */
const watchWrites = (sql: Database.Database): (() => number) => {
  sql.exec(
    "CREATE TEMP TABLE IF NOT EXISTS snapshot_dirty (n INTEGER NOT NULL); INSERT INTO snapshot_dirty SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM snapshot_dirty);",
  );
  const tables = sql
    .prepare<[], string>("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .pluck()
    .all();
  for (const t of tables) {
    for (const [op, row] of [
      ["INSERT", "NEW"],
      ["UPDATE", "NEW"],
      ["DELETE", "OLD"],
    ] as const) {
      const when = t === "sync_state" ? ` WHEN ${row}.key <> '${CURSOR_KEY}'` : "";
      sql.exec(
        `CREATE TEMP TRIGGER IF NOT EXISTS "snapshot_${t}_${op.toLowerCase()}" AFTER ${op} ON main."${t}"${when} BEGIN UPDATE snapshot_dirty SET n = n + 1; END;`,
      );
    }
  }
  const read = sql.prepare<[], number>("SELECT n FROM temp.snapshot_dirty").pluck();
  return () => read.get() ?? 0;
};

export const createSnapshotter = (sql: Database.Database, pool: pg.Pool, generation: number, intervalMs: number) => {
  const changes = sql.prepare<[], number>("SELECT total_changes()").pluck();
  let writes = watchWrites(sql);
  let saved = { writes: -1, changes: -1, at: 0 }; // nothing saved yet by this process: the first tick saves
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let superseded = false;
  const status = { generation, lastSavedAt: null as string | null, lastBytes: 0, lastError: null as string | null, superseded: false };

  const save = async (opts: { final?: boolean } = {}): Promise<void> => {
    if (superseded) return;
    const now = { writes: writes(), changes: changes.get() ?? 0, at: Date.now() };
    const dataChanged = now.writes !== saved.writes;
    const cursorMoved = now.changes !== saved.changes;
    if (!dataChanged && !(cursorMoved && (opts.final || now.at - saved.at >= CURSOR_ONLY_SAVE_MS))) return;
    const data = zlib.gzipSync(sql.serialize());
    try {
      const res = await pool.query("UPDATE wpay.snapshot SET data = $1, bytes = $2, saved_at = now() WHERE id = 1 AND generation = $3", [
        data,
        data.length,
        generation,
      ]);
      if (res.rowCount === 0) {
        superseded = true;
        status.superseded = true;
        log("warn", "snapshot: a newer server has taken over; this one stops saving", { generation });
        return;
      }
      saved = now;
      status.lastSavedAt = new Date().toISOString();
      status.lastBytes = data.length;
      status.lastError = null;
    } catch (err) {
      status.lastError = err instanceof Error ? err.message : String(err);
      log("warn", "snapshot: save failed, will retry", { error: status.lastError });
    }
  };
  const tick = (): void => {
    if (running) return;
    running = save().finally(() => {
      running = undefined;
    });
  };

  return {
    status,
    start: (): void => {
      // Tables created after this snapshotter (the demo marketplace's, say) are watched from here on.
      writes = watchWrites(sql);
      tick();
      timer = setInterval(tick, intervalMs);
    },
    save,
    /** Final save, then the connection is closed. Call before the SQLite database is closed. */
    stop: async (): Promise<void> => {
      clearInterval(timer);
      await running;
      await save({ final: true });
      await pool.end().catch(() => {});
    },
  };
};

export type Snapshotter = ReturnType<typeof createSnapshotter>;
