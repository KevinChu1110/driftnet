import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createDriftnet, type Driftnet } from "@driftnet/core";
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
  "DRIFTNET_PLUGINS", "DRIFTNET_ALLOW_PRIVATE_URLS", "DRIFTNET_WEBHOOK_ALLOW_LOCAL", "DRIFTNET_LLM_ALLOW_LOCAL",
  "DRIFTNET_YTDLP_COOKIES", "DRIFTNET_TUNNEL_URL", "DRIFTNET_CLOUDFLARED", "DRIFTNET_HOST", "DRIFTNET_DB",
  "DRIFTNET_HOME", "DRIFTNET_TOKEN", "DRIFTNET_READ_KEY", "DRIFTNET_ACCESS", "DRIFTNET_PUBLIC_URL",
  "DRIFTNET_ALLOWED_HOSTS", "DRIFTNET_SERVICE", "DRIFTNET_OPEN", "DRIFTNET_CLI_PATH",
  "DISCORD_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_SIGNING_SECRET",
  "LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN",
];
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
  "DRIFTNET_LANGUAGE", "DRIFTNET_LOCALE", "DRIFTNET_SUMMARY_DEPTH", "DRIFTNET_SUMMARY_RULES", "DRIFTNET_PROFILE",
  "DRIFTNET_BLOCK_DOMAINS", "DRIFTNET_WEBHOOK_URL", "DRIFTNET_WEBHOOK_SECRET", "DRIFTNET_READ_KEY",
]);

/** The account's own settings file, only the keys it may set: a hand-edited file can't reach past CLOUD_SETTINGS. */
export function ownSettings(home: string): NodeJS.ProcessEnv {
  const file = join(home, ".env");
  if (!existsSync(file)) return {};
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parseEnv(readFileSync(file, "utf8")))) if (CLOUD_SETTINGS.has(k) && v !== undefined) out[k] = v;
  return out;
}

/** Refuses a platform setup that would run a command-line model for strangers. */
export function checkPlatformEnv(env: NodeJS.ProcessEnv): void {
  if (LOCAL_PROVIDERS.has(env.DRIFTNET_LLM_PROVIDER ?? "")) {
    throw new Error(`DRIFTNET_LLM_PROVIDER=${env.DRIFTNET_LLM_PROVIDER} runs a CLI on this machine; the cloud server needs an API provider`);
  }
}

/** The environment one catalogue sees: the platform's shared settings, then its own fixed ones. */
export function tenantEnv(platform: NodeJS.ProcessEnv, t: { home: string; secret: string; publicUrl: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(platform)) {
    if (v === undefined || NEVER_INHERIT.includes(k) || k.startsWith("DRIFTNET_CLOUD_")) continue;
    if (INHERIT_KEYS.includes(k) || INHERIT_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  return {
    ...env,
    DRIFTNET_HOME: t.home,
    DRIFTNET_DB: join(t.home, "driftnet.db"),
    DRIFTNET_TOKEN: t.secret,
    DRIFTNET_ACCESS: "private",
    DRIFTNET_PUBLIC_URL: t.publicUrl,
    DRIFTNET_UPDATE_CHECK: "off",
    DRIFTNET_OPEN: "0",
  };
}

export interface Tenant {
  userId: string;
  dn: Driftnet;
  handle: RequestHandler;
  lastUsed: number;
}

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
}

export class TenantPool {
  private readonly open = new Map<string, Tenant>();
  private readonly maxOpen: number;
  private readonly minIdleMs: number;

  constructor(private readonly opts: TenantPoolOptions) {
    this.maxOpen = opts.maxOpen ?? 50;
    this.minIdleMs = opts.minIdleMs ?? 60_000;
  }

  homeOf(userId: string): string {
    if (!/^[a-f0-9]{24}$/.test(userId)) throw new Error("bad user id");
    return join(this.opts.dataDir, "tenants", userId);
  }

  get size(): number {
    return this.open.size;
  }

  get(userId: string, secret: string, publicUrl: string, now = Date.now()): Tenant {
    const found = this.open.get(userId);
    if (found) {
      found.lastUsed = now;
      // Most recently used last: Map keeps insertion order, so eviction walks from the front.
      this.open.delete(userId);
      this.open.set(userId, found);
      return found;
    }
    this.makeRoom(now);
    const home = this.homeOf(userId);
    // The account's own choices first, then the fixed ones on top: nothing in its file can replace those.
    const env = { ...ownSettings(home), ...tenantEnv(this.opts.platformEnv, { home, secret, publicUrl }) };
    const dn = createDriftnet(env);
    const settings = new Settings(env, new Set(), CLOUD_SETTINGS);
    const hosted = { signOut: this.opts.signOutUrl ?? "/", signIn: this.opts.signInUrl ?? "/" };
    const tenant: Tenant = { userId, dn, handle: createHandler({ dn, env, settings, hosted }), lastUsed: now };
    this.open.set(userId, tenant);
    return tenant;
  }

  private makeRoom(now: number): void {
    for (const [id, t] of this.open) {
      if (this.open.size < this.maxOpen) return;
      if (now - t.lastUsed < this.minIdleMs || t.dn.pipeline.busy) continue;
      this.close(id);
    }
    // Everyone is busy: go over the limit rather than break someone's work.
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
