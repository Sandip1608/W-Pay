import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { connectSnapshotDb, createSnapshotter, restoreSnapshot } from "../src/snapshot";

// Needs a throwaway Postgres, e.g.:
//   docker run -d --rm -p 55432:5432 -e POSTGRES_PASSWORD=pw postgres:16
//   TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/postgres npm test
const url = process.env.TEST_DATABASE_URL;

test("snapshot: a restart gets the data back, and a replaced server cannot overwrite its successor", { skip: !url }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpay-snap-"));
  const pool = connectSnapshotDb(url as string);
  await pool.query("DROP SCHEMA IF EXISTS wpay CASCADE");

  // First boot: nothing to restore.
  const first = await restoreSnapshot(pool, path.join(dir, "a.db"));
  assert.equal(first.restoredBytes, 0);
  const a = new Database(path.join(dir, "a.db"));
  a.exec("CREATE TABLE merchants (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  a.prepare("INSERT INTO merchants VALUES (?, ?)").run("m1", "Shop");
  const snapA = createSnapshotter(a, connectSnapshotDb(url as string), first.generation, 60_000);
  await snapA.save();
  assert.ok(snapA.status.lastSavedAt);

  // Nothing changed: no second write.
  const savedAt = snapA.status.lastSavedAt;
  await snapA.save();
  assert.equal(snapA.status.lastSavedAt, savedAt);

  // The poller's cursor moving alone is not worth an upload every few seconds...
  a.prepare("INSERT OR REPLACE INTO sync_state VALUES ('events_cursor', ?)").run("0001-1");
  await snapA.save();
  assert.equal(snapA.status.lastSavedAt, savedAt);
  // ...but any other state (a lab run, say) is saved at once.
  await new Promise((r) => setTimeout(r, 5));
  a.prepare("INSERT OR REPLACE INTO sync_state VALUES ('lab_runs', '[]')").run();
  await snapA.save();
  assert.notEqual(snapA.status.lastSavedAt, savedAt);

  // A new server boots (a deploy): it gets the data and the next generation.
  const second = await restoreSnapshot(pool, path.join(dir, "b.db"));
  assert.equal(second.generation, first.generation + 1);
  assert.ok(second.restoredBytes > 0);
  const b = new Database(path.join(dir, "b.db"));
  assert.deepEqual(b.prepare("SELECT * FROM merchants").all(), [{ id: "m1", name: "Shop" }]);

  // The old server writes once more before it is stopped: its save is refused.
  a.prepare("INSERT INTO merchants VALUES (?, ?)").run("m2", "Late write on the old server");
  await snapA.stop();
  assert.equal(snapA.status.superseded, true);

  // The new server's writes are what the next boot sees.
  b.prepare("INSERT INTO merchants VALUES (?, ?)").run("m3", "New server");
  const snapB = createSnapshotter(b, connectSnapshotDb(url as string), second.generation, 60_000);
  await snapB.stop();
  const third = await restoreSnapshot(pool, path.join(dir, "c.db"));
  const c = new Database(path.join(dir, "c.db"));
  assert.deepEqual(c.prepare("SELECT id FROM merchants ORDER BY id").pluck().all(), ["m1", "m3"]);
  assert.equal(third.generation, second.generation + 1);

  for (const d of [a, b, c]) d.close();
  await pool.end();
  fs.rmSync(dir, { recursive: true, force: true });
});
