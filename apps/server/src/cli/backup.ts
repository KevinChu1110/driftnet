import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driftnetHome } from "@driftnet/core";
import { BackupError, RESTORE_MAX_BYTES, applyPendingRestore, checkBackupZip, closeToOthers, removeDir, settingKeys, stageRestore, writeBackupFile } from "../backup.ts";
import { currentVersion } from "../update.ts";
import { parseArgs, UsageError } from "./args.ts";
import { call, dbFileOf, fileOf, resolveConnection, ServerDown, TimedOut, type Connection } from "./client.ts";
import type { Ctx } from "./commands.ts";

/**
 * `driftnet backup [-o file] [--secrets]`: asks a running server (admin password), or, with
 * none running, reads the database file directly with the same VACUUM INTO snapshot.
 */
export async function backupCmd(ctx: Ctx, argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv, { value: ["output"], bool: ["secrets"], short: { o: "output" } });
  if (positional.length) throw new UsageError("usage: driftnet backup [-o file] [--secrets]");
  const c = resolveConnection(flags, ctx.env);
  const secrets = !!flags.secrets;
  const out = typeof flags.output === "string" ? flags.output : `driftnet-backup-${new Date().toISOString().slice(0, 10)}.zip`;
  let reply;
  try {
    if (secrets && !c.token) {
      // Only matters when a server answers; checked first so the message is about the password, not a refusal.
      await call(c, ctx.fetch, "GET", "/api/ui", { timeoutMs: 2000 });
      throw new UsageError("--secrets needs the admin password again: pass --token (or set DRIFTNET_TOKEN)");
    }
    reply = await call(c, ctx.fetch, "GET", `/api/backup${secrets ? "?secrets=1" : ""}`, {
      timeoutMs: 600_000,
      ...(secrets ? { headers: { "X-Driftnet-Confirm": c.token! } } : {}),
    });
  } catch (e) {
    if (!(e instanceof ServerDown)) throw e;
    ctx.err(e.note);
    try {
      const m = await writeBackupFile({ dbPath: dbFileOf(c.env), envFile: join(driftnetHome(c.env), ".env"), version: currentVersion(c.env), secrets }, out);
      ctx.out(`wrote ${out}: ${m.items} items, schema ${m.schema}, ${secrets ? "WITH passwords and keys" : "passwords and keys removed"}`);
      return 0;
    } catch (err) {
      if (!(err instanceof BackupError)) throw err;
      ctx.err(`driftnet: ${err.message}`);
      return 1;
    }
  }
  const bytes = fileOf(reply, "application/zip");
  closeToOthers(out);
  writeFileSync(out, bytes, { mode: 0o600 });
  ctx.out(`wrote ${out} (${bytes.length} bytes, ${secrets ? "WITH passwords and keys" : "passwords and keys removed"})`);
  return 0;
}

/** Why the database can't be replaced now: a server is running, or something that doesn't answer and may be one. */
async function inUse(ctx: Ctx, c: Connection): Promise<string | undefined> {
  try {
    await call(c, ctx.fetch, "GET", "/api/ui", { timeoutMs: 2000 });
    return `a server is running at ${c.url}. Stop it first (or use the page's Settings > Backup > Restore, then restart).`;
  } catch (e) {
    if (e instanceof TimedOut) return `something at ${c.url} is running but did not answer in time. If it is driftnet, stop it first; if not, set PORT (or --url) to driftnet's own address.`;
    if (e instanceof ServerDown) return undefined;
    throw e;
  }
}

/** The settings in a backup, on stdout as they are in the file. Everything else stays as it is. */
async function printSettings(ctx: Ctx, file: string): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "driftnet-settings-")); // private (0700)
  try {
    const { settings } = await checkBackupZip(file, dir);
    if (settings.trim()) ctx.out(settings.trimEnd());
    else ctx.err("this backup holds no settings");
    return 0;
  } finally {
    removeDir(dir);
  }
}

/**
 * `driftnet restore <file>`: only while no server runs (the swap replaces the database file).
 * The old database is kept as `<db>.before-restore-<time>`. The backup's settings are listed, not applied;
 * with --print-settings they are shown and nothing is restored.
 */
export async function restoreCmd(ctx: Ctx, argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv, { bool: ["print-settings"] });
  if (positional.length !== 1) throw new UsageError("usage: driftnet restore <backup.zip> [--print-settings]");
  const file = positional[0]!;
  const c = resolveConnection(flags, ctx.env);
  const busy = flags["print-settings"] ? undefined : await inUse(ctx, c);
  if (busy) {
    ctx.err(`driftnet: ${busy}`);
    return 1;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    ctx.err(`driftnet: cannot read ${file}`);
    return 1;
  }
  if (statSync(file).size > RESTORE_MAX_BYTES) {
    ctx.err(`driftnet: that file is larger than ${RESTORE_MAX_BYTES / 1024 / 1024} MB`);
    return 1;
  }
  const dbPath = dbFileOf(c.env);
  try {
    if (flags["print-settings"]) return await printSettings(ctx, file);
    const checked = await stageRestore(file, dbPath);
    const why: string[] = [];
    const done = await applyPendingRestore(dbPath, (m) => why.push(m));
    if (!done) {
      ctx.err(`driftnet: ${why.join(" ") || "the restore could not be applied"}`);
      return 1;
    }
    ctx.out(`restored ${checked.items} items (schema ${checked.schema}, made by driftnet ${checked.manifest.driftnet})`);
    if (done?.before) ctx.out(`your previous database is kept as ${done.before}`);
    const keys = settingKeys(checked.settings);
    if (keys.length)
      ctx.out(
        `the backup also holds ${keys.length} settings; they are NOT applied (${keys.join(", ")}). \`driftnet restore ${file} --print-settings\` shows them (and restores nothing); add the ones you want to ${join(driftnetHome(c.env), ".env")}.`,
      );
    return 0;
  } catch (err) {
    if (!(err instanceof BackupError)) throw err;
    ctx.err(`driftnet: ${err.message}`);
    return 1;
  }
}
