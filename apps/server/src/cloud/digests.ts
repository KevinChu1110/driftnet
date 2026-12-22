import { digestMode, digestTick } from "../digest.ts";
import type { ControlDb } from "./control.ts";
import { ownSettings, PoolFull, type TenantPool } from "./tenants.ts";

/**
 * Digests (and the notifications that go with them) on driftnet cloud. A catalogue is only open
 * while someone uses it, so nothing inside it can keep time: the platform walks the accounts that
 * turned the digest on and runs each one's own scheduler step, in its own catalogue.
 */
export async function sweepDigests(control: ControlDb, pool: TenantPool, tenantUrl: (handle: string) => string, now = new Date()): Promise<number> {
  let ran = 0;
  for (const u of control.allUsers()) {
    // Read from the account's settings file without opening its catalogue: most accounts have it off.
    if (digestMode(ownSettings(pool.homeOf(u.id))) === "off") continue;
    const secret = control.tenantSecret(u.id);
    if (!secret) continue;
    try {
      const r = await pool.use(u.id, secret, tenantUrl(u.handle), u.aiDaily > 0, (t) => digestTick(t.dn, t.env, now));
      if (r) ran++;
    } catch (err) {
      // A full pool waits for the next sweep; the digest is late, not lost.
      if (!(err instanceof PoolFull)) console.warn(`[cloud digest] ${u.handle}:`, (err as Error).message);
    }
  }
  return ran;
}

/** Every five minutes (digests are scheduled to the minute; five late is fine). Returns a stop function. */
export function startDigestSweep(control: ControlDb, pool: TenantPool, tenantUrl: (handle: string) => string, everyMs = 5 * 60_000): () => void {
  let busy = false;
  const step = () => {
    if (busy) return;
    busy = true;
    sweepDigests(control, pool, tenantUrl)
      .catch((err) => console.warn("[cloud digest]", (err as Error).message))
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(step, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
