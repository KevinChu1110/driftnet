import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createDriftnet, withMediaScope, type Driftnet } from "@driftnet/core";
import { createHandler, type RequestHandler } from "../app.ts";
import { Settings } from "../settings.ts";

/**
 * Each account's catalogue: its own folder (settings file, media cache) and
 * its own driftnet.db, opened on first use and closed again when idle. One
 * file per user means a query that forgets a filter still cannot reach
 * another user's cards, and deleting an account is deleting a folder.
 */

/** Settings no catalogue may take from the platform environment: they reach this machine or its network. */
const NEVER_INHERIT = [
  "DRIFTNET_PLUGINS",
  "DRIFTNET_ALLOW_PRIVATE_URLS",
  "DRIFTNET_WEBHOOK_ALLOW_LOCAL",
  "DRIFTNET_LLM_ALLOW_LOCAL",
  "DRIFTNET_YTDLP_COOKIES",
  "DRIFTNET_TUNNEL_URL",
  "DRIFTNET_CLOUDFLARED",
  "DRIFTNET_HOST",
  "DRIFTNET_DB",
  "DRIFTNET_HOME",
  "DRIFTNET_TOKEN",
  "DRIFTNET_READ_KEY",
  "DRIFTNET_ACCESS",
  "DRIFTNET_PUBLIC_URL",
  "DRIFTNET_ALLOWED_HOSTS",
  "DRIFTNET_SERVICE",
  "DRIFTNET_OPEN",
  "DRIFTNET_CLI_PATH",
  "DISCORD_BOT_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_SIGNING_SECRET",
  "LINE_CHANNEL_SECRET",
  "LINE_CHANNEL_ACCESS_TOKEN",
  // The cloud turns OAuth on for every catalogue itself (tenantEnv); the platform can't loosen its redirect rules.
  "DRIFTNET_OAUTH",
  "DRIFTNET_OAUTH_REDIRECT_ALLOWLIST",
  "DRIFTNET_OAUTH_ORIGIN",
];
/**
 * Refused outright: parts of driftnet read these from the process itself rather than from a
 * catalogue's settings, so leaving them out of tenantEnv would not keep them from every account.
 */
const REFUSED = ["DRIFTNET_ALLOW_PRIVATE_URLS", "DRIFTNET_WEBHOOK_ALLOW_LOCAL", "DRIFTNET_PLUGINS", "DRIFTNET_OAUTH"];
/** The platform's model keys and switches that every catalogue shares. */
const INHERIT_PREFIXES = ["DRIFTNET_"];
const INHERIT_KEYS = ["PATH", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GITHUB_TOKEN", "DRIFTNET_VERSION"];
const LOCAL_PROVIDERS = new Set(["claude-cli", "gemini-cli"]);

/**
 * What an account may change in ⚙ Settings: how its own cards read and where it sends them.
 * Everything else (the model, video tools, limits, access, chat bots) belongs to the platform.
 * The outgoing webhook goes through the same SSRF guard as every other fetch.
 */
export const CLOUD_SETTINGS: ReadonlySet<string> = new Set([
  "DRIFTNET_LANGUAGE",
  "DRIFTNET_LOCALE",
  "DRIFTNET_SUMMARY_DEPTH",
  "DRIFTNET_SUMMARY_RULES",
  "DRIFTNET_PROFILE",
  "DRIFTNET_BLOCK_DOMAINS",
  "DRIFTNET_WEBHOOK_URL",
  "DRIFTNET_WEBHOOK_SECRET",
  "DRIFTNET_READ_KEY",
  // The digest goes to the account's devices with notifications on (and its webhook); not to chats,
  // which would need bot tokens of its own.
  "DRIFTNET_DIGEST",
  "DRIFTNET_DIGEST_AT",
  "DRIFTNET_DIGEST_DAY",
  "DRIFTNET_TIMEZONE",
]);

/** The account's own settings file, only the keys it may set: a hand-edited file can't reach past CLOUD_SETTINGS. */
export function ownSettings(home: string): NodeJS.ProcessEnv {
  const file = join(home, ".env");
  if (!existsSync(file)) return {};
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parseEnv(readFileSync(file, "utf8")))) if (CLOUD_SETTINGS.has(k) && v !== undefined) out[k] = v;
  return out;
}

/** Refuses a platform setup that would run a command-line model for strangers, or open this machine's network to them. */
export function checkPlatformEnv(env: NodeJS.ProcessEnv): void {
  if (LOCAL_PROVIDERS.has(env.DRIFTNET_LLM_PROVIDER ?? "")) {
    throw new Error(`DRIFTNET_LLM_PROVIDER=${env.DRIFTNET_LLM_PROVIDER} runs a CLI on this machine; the cloud server needs an API provider`);
  }
  // Jev is a paid service of its own that the per-account allowance doesn't count.
  if ((env.DRIFTNET_JUDGE ?? "").trim().toLowerCase() === "jev") throw new Error("DRIFTNET_JUDGE=jev isn't counted against accounts' AI allowance; use llm or rules for the cloud server");
  const set = REFUSED.filter((k) => env[k]?.trim());
  if (set.length) throw new Error(`${set.join(", ")} must not be set for the cloud server: every account would get it`);
}

/**
 * The platform's settings, taken out of the process: what code reading process.env directly finds
 * afterwards is the safe default, never a platform choice meant for one account (or for none).
 * Returns the copy to build each catalogue's settings from.
 */
export function takePlatformEnv(proc: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const platform = { ...proc };
  for (const k of [...NEVER_INHERIT, ...CLOUD_SETTINGS]) delete proc[k];
  // The platform's own secrets (the shared bot's token, the media key): only main.ts holds them.
  for (const k of Object.keys(proc)) if (k.startsWith("DRIFTNET_CLOUD_")) delete proc[k];
  return platform;
}

/**
 * The environment one catalogue sees: the platform's shared settings, then its own fixed ones.
 * `ai` false (an account without a plan): no model, the zero-cost rules judge, no video work.
 */
export function tenantEnv(platform: NodeJS.ProcessEnv, t: { home: string; secret: string; publicUrl: string; ai?: boolean }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(platform)) {
    // CLOUD_SETTINGS are each account's own: the platform's value would quietly replace theirs.
    if (v === undefined || NEVER_INHERIT.includes(k) || CLOUD_SETTINGS.has(k) || k.startsWith("DRIFTNET_CLOUD_")) continue;
    if (INHERIT_KEYS.includes(k) || INHERIT_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  // An empty judge would pick Jev whenever this machine has a TypeSafe key: a paid call nobody counts.
  const ai = t.ai ? { DRIFTNET_JUDGE: env.DRIFTNET_JUDGE?.trim() || "llm" } : { DRIFTNET_LLM_PROVIDER: "off", DRIFTNET_JUDGE: "rules", DRIFTNET_VIDEO: "off" };
  return {
    ...env,
    ...ai,
    DRIFTNET_HOME: t.home,
    DRIFTNET_DB: join(t.home, "driftnet.db"),
    DRIFTNET_TOKEN: t.secret,
    DRIFTNET_ACCESS: "private",
    DRIFTNET_PUBLIC_URL: t.publicUrl,
    DRIFTNET_UPDATE_CHECK: "off",
    DRIFTNET_OPEN: "0",
    // Connectors (Claude.ai, ChatGPT) sign in with OAuth; the owner approves with their cloud session (routes/oauth.ts).
    DRIFTNET_OAUTH: "1",
  };
}

export interface Tenant {
  userId: string;
  dn: Driftnet;
  handle: RequestHandler;
  lastUsed: number;
  /** Requests being answered right now: a catalogue with any is never closed. */
  inflight: number;
  ai: boolean;
  /** Its settings (what chat replies and MCP read: language, public address). */
  env: NodeJS.ProcessEnv;
}

/** Every catalogue that may be open is busy: the caller answers 503 rather than close someone's work. */
export class PoolFull extends Error {}

export interface TenantPoolOptions {
  /** Folder that holds one sub-folder per account. */
  dataDir: string;
  platformEnv: NodeJS.ProcessEnv;
  /** At most this many catalogues open at once; the least recently used idle one closes first. */
  maxOpen?: number;
  /** A catalogue used within this long is never closed to make room. */
  minIdleMs?: number;
  /** Where the page's "Sign out" and "Sign in" go. */
  signOutUrl?: string;
  signInUrl?: string;
  /** Asked before each of an account's model calls; throw to refuse (its daily allowance is used up). */
  aiGate?: (userId: string) => () => void;
}

/**
 * The empty catalogue that answers visitors who open no real one (see front.ts): the page, its
 * icons, and the same refusals a private catalogue gives. Nobody holds its password.
 */
export function createShell(dataDir: string, platformEnv: NodeJS.ProcessEnv, hosted: { signOut: string; signIn: string }): { handle: RequestHandler; host: string; dn: Driftnet } {
  const home = join(dataDir, "shell");
  const host = "shell.invalid";
  const env = { ...tenantEnv(platformEnv, { home, secret: randomBytes(32).toString("base64url"), publicUrl: `https://${host}` }), DRIFTNET_DB: ":memory:" };
  const dn = createDriftnet(env);
  return { handle: createHandler({ dn, env, settings: new Settings(env, new Set(), new Set()), hosted }), host, dn };
}

export class TenantPool {
  private readonly open = new Map<string, Tenant>();
  private readonly maxOpen: number;
  private readonly minIdleMs: number;

  /** Slots only an owner's own visit may take. */
  private readonly reserve: number;

  constructor(private readonly opts: TenantPoolOptions) {
    this.maxOpen = opts.maxOpen ?? 50;
    this.minIdleMs = opts.minIdleMs ?? 60_000;
    this.reserve = Math.max(1, Math.floor(this.maxOpen / 5));
  }

  homeOf(userId: string): string {
    if (!/^[a-f0-9]{24}$/.test(userId)) throw new Error("bad user id");
    return join(this.opts.dataDir, "tenants", userId);
  }

  get size(): number {
    return this.open.size;
  }

  /**
   * `stranger`: the request carries a key, token or signed link the catalogue hasn't checked yet.
   * Such a request may open a catalogue only into a free slot (or one idle for minIdleMs), never into
   * the last few kept for owners, so nobody can fill the pool with junk keys and lock owners out.
   */
  get(userId: string, secret: string, publicUrl: string, ai = false, now = Date.now(), stranger = false): Tenant {
    const found = this.open.get(userId);
    // A plan that changed (AI on or off) takes a fresh catalogue, once nothing is running in the old one.
    if (found && found.ai !== ai && !this.busy(found)) this.close(userId);
    else if (found) {
      found.lastUsed = now;
      // Most recently used last: Map keeps insertion order, so eviction walks from the front.
      this.open.delete(userId);
      this.open.set(userId, found);
      return found;
    }
    this.makeRoom(now, stranger);
    const home = this.homeOf(userId);
    // The account's own choices first, then the fixed ones on top: nothing in its file can replace those.
    const env = { ...ownSettings(home), ...tenantEnv(this.opts.platformEnv, { home, secret, publicUrl, ai }) };
    const gate = ai ? this.opts.aiGate?.(userId) : undefined;
    const dn = createDriftnet(env, gate ? { llmGate: gate } : {});
    const settings = new Settings(env, new Set(), CLOUD_SETTINGS);
    const hosted = { signOut: this.opts.signOutUrl ?? "/", signIn: this.opts.signInUrl ?? "/" };
    const tenant: Tenant = { userId, dn, handle: createHandler({ dn, env, settings, hosted }), lastUsed: now, inflight: 0, ai, env };
    this.open.set(userId, tenant);
    return tenant;
  }

  /**
   * Work for an account outside an HTTP request (a chat message): its catalogue stays open, and
   * its picture links are signed for it, until `fn` is done.
   */
  async use<T>(userId: string, secret: string, publicUrl: string, ai: boolean, fn: (t: Tenant) => Promise<T>): Promise<T> {
    const t = this.get(userId, secret, publicUrl, ai);
    t.inflight++;
    try {
      return await withMediaScope(userId, () => fn(t));
    } finally {
      t.inflight--;
    }
  }

  isOpen(userId: string): boolean {
    return this.open.has(userId);
  }

  private busy(t: Tenant): boolean {
    return t.inflight > 0 || t.dn.pipeline.busy;
  }

  private makeRoom(now: number, stranger = false): void {
    const limit = stranger ? Math.max(1, this.maxOpen - this.reserve) : this.maxOpen;
    for (const [id, t] of this.open) {
      if (this.open.size < limit) return;
      if (now - t.lastUsed < this.minIdleMs || this.busy(t)) continue;
      this.close(id);
    }
    if (stranger) {
      if (this.open.size >= limit) throw new PoolFull("no free catalogue slot");
      return;
    }
    // An owner: an idle one goes anyway before refusing (a request in flight never does).
    for (const [id, t] of this.open) {
      if (this.open.size < this.maxOpen) return;
      if (!this.busy(t)) this.close(id);
    }
    if (this.open.size >= this.maxOpen) throw new PoolFull("every catalogue slot is busy");
  }

  close(userId: string): void {
    const t = this.open.get(userId);
    if (!t) return;
    this.open.delete(userId);
    t.dn.store.close();
  }

  closeAll(): void {
    for (const id of [...this.open.keys()]) this.close(id);
  }

  /** Account deletion: close the catalogue and remove its folder. */
  destroy(userId: string): void {
    this.close(userId);
    rmSync(this.homeOf(userId), { recursive: true, force: true });
  }
}
