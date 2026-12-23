import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { logger } from "../logger.ts";

/**
 * Snapshots of everything the cloud server keeps: control.db (accounts, sessions, plans) and each
 * account's catalogue and settings file. Picture caches are left out: they are refetched on demand.
 *
 *   <backupDir>/2026-12-22T03-00-00Z/control.db
 *                                   /tenants/<id>/driftnet.db
 *                                   /tenants/<id>/.env
 *
 * Each database is copied with VACUUM INTO from a read-only connection, so a snapshot is consistent
 * while the server keeps writing; the live files are never copied. A snapshot is built under a
 * ".partial" name and renamed when complete, so a folder without that suffix is always whole.
 *
 * This protects against a bad write, a bad deploy or a deleted account. It does not protect against
 * losing the disk unless backupDir is on other storage or is copied off the machine.
 */

const SNAPSHOT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
const TENANT_ID = /^[a-f0-9]{24}$/;

export interface SnapshotResult {
  dir: string;
  tenants: number;
  /** Accounts whose catalogue could not be copied; the rest of the snapshot is still kept. */
  failed: string[];
}

function vacuumInto(src: string, dest: string): void {
  const db = new DatabaseSync(src, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Folder name for a moment in time: sortable, and valid on every filesystem. */
export function snapshotName(at: Date): string {
  return `${at.toISOString().slice(0, 19).replace(/:/g, "-")}Z`;
}

/** Copy control.db and every account's catalogue into a new folder under backupDir. */
export async function snapshotAll(dataDir: string, backupDir: string, at = new Date()): Promise<SnapshotResult> {
  const dir = join(backupDir, snapshotName(at));
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true, mode: 0o700 });

  const failed: string[] = [];
  let tenants = 0;
  try {
    // Without the account list a snapshot cannot be restored, so this one is not allowed to fail.
    vacuumInto(join(dataDir, "control.db"), join(partial, "control.db"));

    const tenantsDir = join(dataDir, "tenants");
    const ids = existsSync(tenantsDir) ? readdirSync(tenantsDir).filter((id) => TENANT_ID.test(id)) : [];
    for (const id of ids) {
      const home = join(tenantsDir, id);
      const db = join(home, "driftnet.db");
      if (!existsSync(db)) continue;
      const out = join(partial, "tenants", id);
      try {
        mkdirSync(out, { recursive: true, mode: 0o700 });
        vacuumInto(db, join(out, "driftnet.db"));
        if (existsSync(join(home, ".env"))) copyFileSync(join(home, ".env"), join(out, ".env"));
        tenants++;
      } catch (err) {
        failed.push(id);
        rmSync(out, { recursive: true, force: true });
        logger.error("cloud_backup_tenant_failed", { tenant: id, error: err instanceof Error ? err.message : String(err) });
      }
      // VACUUM INTO is synchronous: let waiting requests through between catalogues.
      await pause();
    }
    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
  } catch (err) {
    rmSync(partial, { recursive: true, force: true });
    throw err;
  }
  return { dir, tenants, failed };
}

/** Delete all but the newest `keep` complete snapshots, and any abandoned partial one. Returns what was removed. */
export function pruneSnapshots(backupDir: string, keep: number): string[] {
  if (!existsSync(backupDir)) return [];
  const names = readdirSync(backupDir);
  const complete = names.filter((n) => SNAPSHOT_NAME.test(n)).sort();
  const stale = [...complete.slice(0, Math.max(0, complete.length - keep)), ...names.filter((n) => n.endsWith(".partial") && SNAPSHOT_NAME.test(n.slice(0, -".partial".length)))];
  for (const name of stale) rmSync(join(backupDir, name), { recursive: true, force: true });
  return stale;
}

export interface BackupSweepOptions {
  dataDir: string;
  backupDir: string;
  /** Hours between snapshots. */
  everyHours: number;
  /** Complete snapshots to keep. */
  keep: number;
}

/** When the newest complete snapshot was taken, if there is one. */
export function latestSnapshotAt(backupDir: string): Date | undefined {
  if (!existsSync(backupDir)) return undefined;
  const newest = readdirSync(backupDir)
    .filter((n) => SNAPSHOT_NAME.test(n))
    .sort()
    .at(-1);
  // 2026-12-22T03-00-00Z → 2026-12-22T03:00:00Z
  return newest ? new Date(`${newest.slice(0, 13)}:${newest.slice(14, 16)}:${newest.slice(17)}`) : undefined;
}

/**
 * Snapshot on a timer. A restart does not take an extra one unless the newest is older than the
 * interval: otherwise a morning of deploys would push every older snapshot out of the kept set.
 * Returns a function that stops the timer.
 */
export function startBackupSweep(opts: BackupSweepOptions): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await snapshotAll(opts.dataDir, opts.backupDir);
      const removed = pruneSnapshots(opts.backupDir, opts.keep);
      logger.info("cloud_backup_done", { dir: result.dir, tenants: result.tenants, failed: result.failed.length, removed: removed.length });
    } catch (err) {
      logger.error("cloud_backup_failed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  };
  const last = latestSnapshotAt(opts.backupDir);
  if (!last || Date.now() - last.getTime() >= opts.everyHours * 3_600_000) void run();
  const timer = setInterval(() => void run(), opts.everyHours * 3_600_000);
  timer.unref();
  return () => clearInterval(timer);
}
