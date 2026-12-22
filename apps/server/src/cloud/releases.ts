import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { releaseTick } from "../releases.ts";
import type { ControlDb } from "./control.ts";
import { PoolFull, type TenantPool } from "./tenants.ts";

/** Check the catalogue without opening or migrating accounts that have not opted in. */
export function hasReleaseWatches(home: string): boolean {
  const path = join(home, "driftnet.db");
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'release_watches'").get();
    return !!table && !!db.prepare("SELECT 1 FROM release_watches LIMIT 1").get();
  } finally {
    db.close();
  }
}

/** Bound work per tick and rotate through accounts, including those not currently open. */
export function startReleaseSweep(control: ControlDb, pool: TenantPool, tenantUrl: (handle: string) => string, everyMs = 60_000): () => void {
  let busy = false,
    offset = 0;
  const step = async () => {
    if (busy) return;
    busy = true;
    try {
      const users = control.allUsers();
      if (offset >= users.length) offset = 0;
      const batch = users.slice(offset, offset + 20);
      offset += batch.length;
      for (const u of batch) {
        try {
          if (!hasReleaseWatches(pool.homeOf(u.id))) continue;
          const secret = control.tenantSecret(u.id);
          if (!secret) continue;
          await pool.use(u.id, secret, tenantUrl(u.handle), u.aiDaily > 0, (t) => releaseTick(t.dn, t.env));
        } catch (err) {
          if (!(err instanceof PoolFull)) console.warn(`[cloud releases] ${u.handle}:`, err);
        }
      }
    } finally {
      busy = false;
    }
  };
  const run = () => {
    void step().catch((err) => console.warn("[cloud releases]", err));
  };
  const timer = setInterval(run, everyMs);
  timer.unref();
  run();
  return () => clearInterval(timer);
}
