import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { latestSnapshotAt, pruneSnapshots, snapshotAll, snapshotName } from "../src/cloud/backup.ts";

const A = "a".repeat(24);
const B = "b".repeat(24);

/** A data folder shaped like the cloud server's, with live WAL databases left open by the caller. */
function dataFolder(): { dataDir: string; backupDir: string; open: DatabaseSync[] } {
  const root = mkdtempSync(join(tmpdir(), "driftnet-cloud-backup-"));
  const dataDir = join(root, "data");
  const open: DatabaseSync[] = [];
  const make = (path: string, value: string) => {
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE t (v TEXT)");
    db.prepare("INSERT INTO t VALUES (?)").run(value);
    open.push(db);
  };
  mkdirSync(join(dataDir, "tenants", A), { recursive: true });
  mkdirSync(join(dataDir, "tenants", B), { recursive: true });
  make(join(dataDir, "control.db"), "control");
  make(join(dataDir, "tenants", A, "driftnet.db"), "alice");
  make(join(dataDir, "tenants", B, "driftnet.db"), "bob");
  writeFileSync(join(dataDir, "tenants", A, ".env"), "DRIFTNET_LANGUAGE=zh-TW\n");
  return { dataDir, backupDir: join(root, "backups"), open };
}

const valueIn = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT v FROM t").get() as { v: string }).v;
  } finally {
    db.close();
  }
};

test("a snapshot holds control.db and every catalogue, readable on their own, while the originals stay open", async () => {
  const { dataDir, backupDir, open } = dataFolder();
  const at = new Date("2026-12-22T03:00:00Z");
  const result = await snapshotAll(dataDir, backupDir, at);

  assert.equal(result.dir, join(backupDir, "2026-12-22T03-00-00Z"));
  assert.deepEqual({ tenants: result.tenants, failed: result.failed }, { tenants: 2, failed: [] });
  assert.equal(valueIn(join(result.dir, "control.db")), "control");
  assert.equal(valueIn(join(result.dir, "tenants", A, "driftnet.db")), "alice");
  assert.equal(valueIn(join(result.dir, "tenants", B, "driftnet.db")), "bob");
  assert.equal(readFileSync(join(result.dir, "tenants", A, ".env"), "utf8"), "DRIFTNET_LANGUAGE=zh-TW\n");
  // A snapshot is whole files: no WAL sidecars to lose, nothing left half-built.
  assert.deepEqual(readdirSync(result.dir).sort(), ["control.db", "tenants"]);
  assert.deepEqual(readdirSync(backupDir), ["2026-12-22T03-00-00Z"]);
  for (const db of open) db.close();
});

test("one unreadable catalogue is reported and skipped; the rest of the snapshot is kept", async () => {
  const { dataDir, backupDir, open } = dataFolder();
  const C = "c".repeat(24);
  mkdirSync(join(dataDir, "tenants", C));
  writeFileSync(join(dataDir, "tenants", C, "driftnet.db"), "this is not a database, and is long enough to be read as one".repeat(100));
  // Folders that are not account ids are not catalogues.
  mkdirSync(join(dataDir, "tenants", "not-an-id"));

  const result = await snapshotAll(dataDir, backupDir);
  assert.deepEqual({ tenants: result.tenants, failed: result.failed }, { tenants: 2, failed: [C] });
  assert.deepEqual(readdirSync(join(result.dir, "tenants")).sort(), [A, B]);
  for (const db of open) db.close();
});

test("without control.db nothing is kept: a snapshot that cannot be restored is not a snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "driftnet-cloud-backup-"));
  mkdirSync(join(root, "data"));
  await assert.rejects(snapshotAll(join(root, "data"), join(root, "backups")));
  assert.deepEqual(readdirSync(join(root, "backups")), []);
});

test("pruning keeps the newest snapshots and clears abandoned partial ones, touching nothing else", () => {
  const backupDir = mkdtempSync(join(tmpdir(), "driftnet-cloud-backup-"));
  const days = ["2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"].map((d) => snapshotName(new Date(`${d}T03:00:00Z`)));
  for (const name of [...days, `${days[0]}.partial`, "notes"]) mkdirSync(join(backupDir, name));

  assert.deepEqual(pruneSnapshots(backupDir, 2).sort(), [days[0], `${days[0]}.partial`, days[1]].sort());
  assert.deepEqual(readdirSync(backupDir).sort(), [days[2], days[3], "notes"].sort());
  assert.equal(latestSnapshotAt(backupDir)?.toISOString(), "2026-12-21T03:00:00.000Z");
  assert.equal(latestSnapshotAt(join(backupDir, "missing")), undefined);
  assert.equal(existsSync(join(backupDir, "notes")), true);
});
