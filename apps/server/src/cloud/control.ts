import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The cloud server's own database: who has an account, their sessions and
 * pending sign-in links. Each user's catalogue is a separate driftnet.db
 * (see tenants.ts), so nothing here holds a single card.
 *
 * Secrets are stored as sha256 of a random value: a copy of this file lets
 * nobody sign in or act as a catalogue's owner.
 */

export interface User {
  id: string;
  email: string;
  handle: string;
  createdAt: string;
}

export const SESSION_DAYS = 30;
export const LOGIN_MINUTES = 15;

/** Subdomains that are not anyone's catalogue. */
const RESERVED = new Set([
  "www", "app", "api", "admin", "mail", "smtp", "imap", "ftp", "ns1", "ns2", "mx", "cdn", "static", "assets",
  "status", "help", "docs", "blog", "support", "billing", "auth", "login", "signup", "account", "dashboard",
  "mcp", "oauth", "webhooks", "cloud", "driftnet", "root", "test", "dev", "staging", "beta",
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
    `);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private row(r: Record<string, unknown> | undefined): User | null {
    return r ? { id: String(r.id), email: String(r.email), handle: String(r.handle), createdAt: String(r.created_at) } : null;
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
    this.db.prepare("INSERT INTO users (id, email, handle, tenant_secret, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, normalizeEmail(email), handle, newSecret(), new Date().toISOString());
    return this.userById(id)!;
  }

  /** Removes the account and its sessions; the caller deletes the catalogue file. */
  deleteUser(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
  }

  /** A one-time sign-in code for this address; `handle` is set for a new account. */
  createLoginCode(email: string, handle: string | null, now = Date.now()): string {
    const code = newSecret();
    this.db.prepare("DELETE FROM login_codes WHERE expires_at < ?").run(new Date(now).toISOString());
    this.db.prepare("INSERT INTO login_codes (hash, email, handle, expires_at) VALUES (?, ?, ?, ?)")
      .run(hash(code), normalizeEmail(email), handle, new Date(now + LOGIN_MINUTES * 60_000).toISOString());
    return code;
  }

  /** Uses up the code: valid once, within LOGIN_MINUTES. */
  consumeLoginCode(code: string, now = Date.now()): { email: string; handle: string | null } | null {
    const r = this.db.prepare("SELECT email, handle, expires_at, used FROM login_codes WHERE hash = ?").get(hash(code)) as
      { email: string; handle: string | null; expires_at: string; used: number } | undefined;
    if (!r || r.used || r.expires_at < new Date(now).toISOString()) return null;
    const changed = this.db.prepare("UPDATE login_codes SET used = 1 WHERE hash = ? AND used = 0").run(hash(code)).changes;
    return changed ? { email: r.email, handle: r.handle } : null;
  }

  createSession(userId: string, now = Date.now()): string {
    const token = newSecret();
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date(now).toISOString());
    this.db.prepare("INSERT INTO sessions (hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(hash(token), userId, new Date(now + SESSION_DAYS * 86_400_000).toISOString());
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
