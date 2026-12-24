import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The cloud server's own database: who has an account, their sessions and
 * pending sign-in links. Each user's catalogue is a separate driftnet.db
 * (see tenants.ts), so nothing here holds a single card.
 *
 * Sessions, sign-in links and chat codes are stored as sha256, so a copy of
 * this file lets nobody sign in with them. tenant_secret is stored as it is:
 * it is each catalogue's admin password, so whoever has a copy of this file
 * (or of a snapshot) can act as every owner. Keep both private.
 */

export interface User {
  id: string;
  email: string;
  handle: string;
  createdAt: string;
  /** Model calls a day on the platform's key; 0 (the default) means the account has no AI. */
  aiDaily: number;
}

export interface Subscription {
  userId: string;
  provider: string;
  customerId: string;
  subscriptionId: string;
  /** The provider's word: active, trialing, past_due, paused, canceled. */
  status: string;
  periodEnd: string | null;
  /** Set when it is cancelled at the end of the period (still paid until then). */
  cancelAt: string | null;
  /** When the provider says this state began: an older event never overwrites a newer one. */
  at: string;
}

export const SESSION_DAYS = 30;
export const LOGIN_MINUTES = 15;
export const LINK_MINUTES = 10;

/** Subdomains that are not anyone's catalogue. */
const RESERVED = new Set([
  "www",
  "app",
  "api",
  "admin",
  "mail",
  "smtp",
  "imap",
  "ftp",
  "ns1",
  "ns2",
  "mx",
  "cdn",
  "static",
  "assets",
  "status",
  "help",
  "docs",
  "blog",
  "support",
  "billing",
  "auth",
  "login",
  "signup",
  "account",
  "dashboard",
  "mcp",
  "oauth",
  "webhooks",
  "cloud",
  "driftnet",
  "root",
  "test",
  "dev",
  "staging",
  "beta",
]);

/** 3–30 of a-z, 0-9 and inner dashes: what a DNS label and a readable URL both accept. */
export function handleProblem(handle: string): string | null {
  if (!/^[a-z0-9](?:[a-z0-9-]{1,28})[a-z0-9]$/.test(handle)) return "use 3–30 lowercase letters, digits or dashes, starting and ending with a letter or digit";
  if (handle.includes("--")) return "no double dashes";
  if (RESERVED.has(handle)) return "that name is reserved";
  return null;
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
export const emailOk = (email: string) => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");

export class ControlDb {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        handle TEXT NOT NULL UNIQUE,
        tenant_secret TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS login_codes (
        hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        handle TEXT,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS chat_links (
        platform TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        linked_at TEXT NOT NULL,
        PRIMARY KEY (platform, chat_id)
      );
      CREATE INDEX IF NOT EXISTS chat_links_user ON chat_links(user_id);
      CREATE TABLE IF NOT EXISTS link_codes (
        hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subscriptions (
        user_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        period_end TEXT,
        cancel_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS billing_events (id TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS billing_customers (user_id TEXT PRIMARY KEY, provider TEXT NOT NULL, customer_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_usage (
        user_id TEXT NOT NULL,
        day TEXT NOT NULL,
        calls INTEGER NOT NULL,
        PRIMARY KEY (user_id, day)
      );
    `);
    const has = (table: string, col: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
    if (!has("users", "ai_daily")) this.db.exec("ALTER TABLE users ADD COLUMN ai_daily INTEGER NOT NULL DEFAULT 0");
    if (!has("login_codes", "browser")) this.db.exec("ALTER TABLE login_codes ADD COLUMN browser TEXT");
    if (!has("login_codes", "next")) this.db.exec("ALTER TABLE login_codes ADD COLUMN next TEXT");
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private row(r: Record<string, unknown> | undefined): User | null {
    return r ? { id: String(r.id), email: String(r.email), handle: String(r.handle), createdAt: String(r.created_at), aiDaily: Number(r.ai_daily ?? 0) } : null;
  }

  userByEmail(email: string): User | null {
    return this.row(this.db.prepare("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as Record<string, unknown> | undefined);
  }

  userByHandle(handle: string): User | null {
    return this.row(this.db.prepare("SELECT * FROM users WHERE handle = ?").get(handle) as Record<string, unknown> | undefined);
  }

  userById(id: string): User | null {
    return this.row(this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Record<string, unknown> | undefined);
  }

  /**
   * The catalogue's admin password. The cloud server hands it to the catalogue on the owner's
   * behalf after checking their session; it never leaves this process.
   */
  tenantSecret(userId: string): string | null {
    const r = this.db.prepare("SELECT tenant_secret FROM users WHERE id = ?").get(userId) as { tenant_secret: string } | undefined;
    return r?.tenant_secret ?? null;
  }

  createUser(email: string, handle: string): User {
    const id = randomBytes(12).toString("hex");
    this.db.prepare("INSERT INTO users (id, email, handle, tenant_secret, created_at) VALUES (?, ?, ?, ?, ?)").run(id, normalizeEmail(email), handle, newSecret(), new Date().toISOString());
    return this.userById(id)!;
  }

  /** How many model calls a day the account may make (its plan); 0 turns its AI off. */
  setAiDaily(userId: string, calls: number): void {
    this.db.prepare("UPDATE users SET ai_daily = ? WHERE id = ?").run(Math.max(0, Math.floor(calls)), userId);
  }

  /** Counts one model call against today's allowance (UTC day). False when the account has none left. */
  useAi(userId: string, now = Date.now()): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    const limit = (this.db.prepare("SELECT ai_daily FROM users WHERE id = ?").get(userId) as { ai_daily: number } | undefined)?.ai_daily ?? 0;
    if (limit <= 0) return false;
    // One statement, so two calls at once can't both take the last one.
    const r = this.db.prepare("INSERT INTO ai_usage (user_id, day, calls) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET calls = calls + 1 WHERE calls < ?").run(userId, day, limit);
    if (Math.random() < 0.01) this.db.prepare("DELETE FROM ai_usage WHERE day < ?").run(new Date(now - 40 * 86_400_000).toISOString().slice(0, 10));
    return r.changes > 0;
  }

  aiUsedToday(userId: string, now = Date.now()): number {
    const r = this.db.prepare("SELECT calls FROM ai_usage WHERE user_id = ? AND day = ?").get(userId, new Date(now).toISOString().slice(0, 10)) as { calls: number } | undefined;
    return r?.calls ?? 0;
  }

  // ── chats linked to accounts (the platform's shared bots) ──

  /**
   * A short code the owner sends the bot ("/link CODE") to tie that chat to their catalogue.
   * Ten minutes, single use; a new one replaces the old.
   */
  createLinkCode(userId: string, now = Date.now()): string {
    // No 0/O/1/I: it is typed by hand on a phone.
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = [...randomBytes(10)].map((b) => alphabet[b % alphabet.length]).join("");
    this.db.prepare("DELETE FROM link_codes WHERE user_id = ? OR expires_at < ?").run(userId, new Date(now).toISOString());
    this.db.prepare("INSERT INTO link_codes (hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash(code), userId, new Date(now + LINK_MINUTES * 60_000).toISOString());
    return code;
  }

  /** Uses up a link code and ties the chat to its account; returns the account, or null for a bad code. */
  linkChat(platform: string, chatId: string, code: string, title: string, now = Date.now()): User | null {
    const clean = code.trim().toUpperCase();
    const r = this.db.prepare("SELECT user_id, expires_at FROM link_codes WHERE hash = ?").get(hash(clean)) as { user_id: string; expires_at: string } | undefined;
    if (!r || r.expires_at < new Date(now).toISOString()) return null;
    if (!this.db.prepare("DELETE FROM link_codes WHERE hash = ?").run(hash(clean)).changes) return null;
    this.db
      .prepare(
        "INSERT INTO chat_links (platform, chat_id, user_id, title, linked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(platform, chat_id) DO UPDATE SET user_id = excluded.user_id, title = excluded.title, linked_at = excluded.linked_at",
      )
      .run(platform, chatId, r.user_id, title.slice(0, 100), new Date(now).toISOString());
    return this.userById(r.user_id);
  }

  chatOwner(platform: string, chatId: string): User | null {
    const r = this.db.prepare("SELECT user_id FROM chat_links WHERE platform = ? AND chat_id = ?").get(platform, chatId) as { user_id: string } | undefined;
    return r ? this.userById(r.user_id) : null;
  }

  chatsOf(userId: string): { platform: string; chatId: string; title: string; linkedAt: string }[] {
    return (
      this.db.prepare("SELECT platform, chat_id, title, linked_at FROM chat_links WHERE user_id = ? ORDER BY linked_at").all(userId) as {
        platform: string;
        chat_id: string;
        title: string;
        linked_at: string;
      }[]
    ).map((r) => ({ platform: r.platform, chatId: r.chat_id, title: r.title, linkedAt: r.linked_at }));
  }

  /** Unties a chat; with userId, only if it is that account's. Returns whether one was removed. */
  unlinkChat(platform: string, chatId: string, userId?: string): boolean {
    return userId
      ? this.db.prepare("DELETE FROM chat_links WHERE platform = ? AND chat_id = ? AND user_id = ?").run(platform, chatId, userId).changes > 0
      : this.db.prepare("DELETE FROM chat_links WHERE platform = ? AND chat_id = ?").run(platform, chatId).changes > 0;
  }

  // ── billing ──

  /** True the first time an event id is seen; webhooks are delivered at least once. */
  firstSeenEvent(id: string, now = Date.now()): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO billing_events (id, seen_at) VALUES (?, ?)").run(id, new Date(now).toISOString()).changes > 0;
  }

  subscriptionOwner(subscriptionId: string): string | null {
    return (this.db.prepare("SELECT user_id FROM subscriptions WHERE subscription_id = ?").get(subscriptionId) as { user_id: string } | undefined)?.user_id ?? null;
  }

  subscriptionOf(userId: string): Subscription | null {
    const r = this.db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").get(userId) as Record<string, string | null> | undefined;
    return r
      ? { userId, provider: r.provider!, customerId: r.customer_id!, subscriptionId: r.subscription_id!, status: r.status!, periodEnd: r.period_end, cancelAt: r.cancel_at, at: r.updated_at! }
      : null;
  }

  /** Stores a subscription's state unless a newer one is already stored; returns whether it was. */
  applySubscription(s: Subscription): boolean {
    const cur = this.subscriptionOf(s.userId);
    if (cur && cur.subscriptionId === s.subscriptionId && cur.at > s.at) return false;
    // A different, older subscription of this account (one that was replaced) doesn't take over again.
    if (cur && cur.subscriptionId !== s.subscriptionId && cur.at > s.at) return false;
    this.db
      .prepare(
        `INSERT INTO subscriptions (user_id, provider, customer_id, subscription_id, status, period_end, cancel_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET provider = excluded.provider, customer_id = excluded.customer_id, subscription_id = excluded.subscription_id,
        status = excluded.status, period_end = excluded.period_end, cancel_at = excluded.cancel_at, updated_at = excluded.updated_at`,
      )
      .run(s.userId, s.provider, s.customerId, s.subscriptionId, s.status, s.periodEnd, s.cancelAt, s.at);
    return true;
  }

  customerOf(userId: string, provider: string): string | null {
    return (this.db.prepare("SELECT customer_id FROM billing_customers WHERE user_id = ? AND provider = ?").get(userId, provider) as { customer_id: string } | undefined)?.customer_id ?? null;
  }

  setCustomer(userId: string, provider: string, customerId: string): void {
    this.db
      .prepare("INSERT INTO billing_customers (user_id, provider, customer_id) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET provider = excluded.provider, customer_id = excluded.customer_id")
      .run(userId, provider, customerId);
  }

  getState(key: string): string | null {
    return (this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Every account, oldest first (the digest sweep walks them). */
  allUsers(): User[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY created_at").all() as Record<string, unknown>[]).map((r) => this.row(r)!);
  }

  /** Removes the account and its sessions; the caller deletes the catalogue file. */
  deleteUser(id: string): void {
    this.db.prepare("DELETE FROM chat_links WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM link_codes WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
  }

  /**
   * A one-time sign-in code for this address; `handle` is set for a new account. `browser` is a random
   * value the requesting browser keeps in a cookie: the link opened there signs in at once, opened
   * anywhere else it first says whose account it opens (someone may have sent their own link).
   */
  createLoginCode(email: string, handle: string | null, browser: string | null = null, next: string | null = null, now = Date.now()): string {
    const code = newSecret();
    this.db.prepare("DELETE FROM login_codes WHERE expires_at < ?").run(new Date(now).toISOString());
    this.db
      .prepare("INSERT INTO login_codes (hash, email, handle, expires_at, browser, next) VALUES (?, ?, ?, ?, ?, ?)")
      .run(hash(code), normalizeEmail(email), handle, new Date(now + LOGIN_MINUTES * 60_000).toISOString(), browser ? hash(browser) : null, next);
    return code;
  }

  /** What a code would sign in to, without using it up; null when it is unknown, used or expired. */
  peekLoginCode(code: string, browser: string | undefined, now = Date.now()): { email: string; handle: string | null; sameBrowser: boolean } | null {
    const r = this.db.prepare("SELECT email, handle, expires_at, used, browser FROM login_codes WHERE hash = ?").get(hash(code)) as
      { email: string; handle: string | null; expires_at: string; used: number; browser: string | null } | undefined;
    if (!r || r.used || r.expires_at < new Date(now).toISOString()) return null;
    return { email: r.email, handle: r.handle, sameBrowser: !!browser && !!r.browser && r.browser === hash(browser) };
  }

  /** Uses up the code: valid once, within LOGIN_MINUTES. */
  consumeLoginCode(code: string, now = Date.now()): { email: string; handle: string | null; next: string | null } | null {
    const r = this.db.prepare("SELECT email, handle, expires_at, used, next FROM login_codes WHERE hash = ?").get(hash(code)) as
      { email: string; handle: string | null; expires_at: string; used: number; next: string | null } | undefined;
    if (!r || r.used || r.expires_at < new Date(now).toISOString()) return null;
    const changed = this.db.prepare("UPDATE login_codes SET used = 1 WHERE hash = ? AND used = 0").run(hash(code)).changes;
    return changed ? { email: r.email, handle: r.handle, next: r.next } : null;
  }

  createSession(userId: string, now = Date.now()): string {
    const token = newSecret();
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date(now).toISOString());
    this.db.prepare("INSERT INTO sessions (hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash(token), userId, new Date(now + SESSION_DAYS * 86_400_000).toISOString());
    return token;
  }

  sessionUser(token: string | undefined, now = Date.now()): User | null {
    if (!token) return null;
    const r = this.db.prepare("SELECT user_id, expires_at FROM sessions WHERE hash = ?").get(hash(token)) as { user_id: string; expires_at: string } | undefined;
    if (!r || r.expires_at < new Date(now).toISOString()) return null;
    return this.userById(r.user_id);
  }

  endSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE hash = ?").run(hash(token));
  }
}
