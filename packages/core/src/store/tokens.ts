import { randomBytes, randomUUID } from "node:crypto";
import { type AgentToken, OAUTH_ACCESS_TTL_MS, OAUTH_REFRESH_TTL_MS, hashToken } from "./types.ts";
import { StoreBase } from "./base.ts";

/** Agent tokens, OAuth clients and tokens, and pairing codes. */
export class TokenStore extends StoreBase {
  /** Mint a token. The only time the plain value exists: keep it out of logs. */
  createAgentToken(input: { name: string; scope: "read" | "write" }): { id: string; name: string; scope: "read" | "write"; token: string } {
    const name = input.name.trim().slice(0, 60);
    if (!name) throw new Error("name is required");
    if (input.scope !== "read" && input.scope !== "write") throw new Error("scope must be read or write");
    const id = randomUUID().slice(0, 8);
    const token = `dn_${randomBytes(24).toString("base64url")}`;
    this.db.prepare("INSERT INTO agent_tokens (id, name, scope, hash) VALUES (?, ?, ?, ?)").run(id, name, input.scope, hashToken(token));
    return { id, name, scope: input.scope, token };
  }

  /** Active tokens, and ones revoked in the last 30 days (they show greyed out); never the hash. */
  listAgentTokens(): AgentToken[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, scope, created_at, last_used_at, revoked_at FROM agent_tokens WHERE revoked_at IS NULL OR revoked_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 days') ORDER BY created_at DESC, rowid DESC",
      )
      .all() as {
      id: string;
      name: string;
      scope: "read" | "write";
      created_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
    }[];
    return rows.map((r) => ({ id: r.id, name: r.name, scope: r.scope, createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at }));
  }

  revokeAgentToken(id: string): boolean {
    return this.db.prepare("UPDATE agent_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND revoked_at IS NULL").run(id).changes > 0;
  }

  /** Forget a revoked token. An active one must be revoked first: false then, and for an unknown id. */
  deleteAgentToken(id: string): boolean {
    return this.db.prepare("DELETE FROM agent_tokens WHERE id = ? AND revoked_at IS NOT NULL").run(id).changes > 0;
  }

  /** The active token with this sha256, if any. An OAuth access token past its expiry is not active. */
  findAgentToken(hash: string, now = Date.now()): { id: string; name: string; scope: "read" | "write" } | null {
    const r = this.db.prepare("SELECT id, name, scope FROM agent_tokens WHERE hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").get(hash, new Date(now).toISOString()) as
      { id: string; name: string; scope: "read" | "write" } | undefined;
    return r ? { id: r.id, name: r.name, scope: r.scope } : null;
  }

  /**
   * A token that expires (OAuth): a short-lived access token plus a refresh token. Both are
   * stored as hashes only. Refreshing swaps both values on the same row, so the old refresh
   * token stops working at once (rotation) and the token keeps its name and id in Settings.
   */
  createOAuthToken(input: { name: string; scope: "read" | "write" }, now = Date.now()): { id: string; token: string; refreshToken: string; expiresIn: number } {
    // Connections whose refresh token ran out are over: mark them revoked so Settings shows them greyed, not live.
    this.db
      .prepare("UPDATE agent_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE refresh_expires_at IS NOT NULL AND refresh_expires_at <= ? AND revoked_at IS NULL")
      .run(new Date(now).toISOString());
    const made = this.createAgentToken(input);
    const refreshToken = `dnr_${randomBytes(32).toString("base64url")}`;
    this.db
      .prepare("UPDATE agent_tokens SET expires_at = ?, refresh_hash = ?, refresh_expires_at = ? WHERE id = ?")
      .run(new Date(now + OAUTH_ACCESS_TTL_MS).toISOString(), hashToken(refreshToken), new Date(now + OAUTH_REFRESH_TTL_MS).toISOString(), made.id);
    return { id: made.id, token: made.token, refreshToken, expiresIn: Math.floor(OAUTH_ACCESS_TTL_MS / 1000) };
  }

  /** Swap a live refresh token for a new access + refresh pair. Null for unknown, rotated-away, expired and revoked alike. */
  refreshOAuthToken(refreshToken: string, now = Date.now()): { id: string; scope: "read" | "write"; token: string; refreshToken: string; expiresIn: number } | null {
    const row = this.db
      .prepare("SELECT id, scope FROM agent_tokens WHERE refresh_hash = ? AND revoked_at IS NULL AND refresh_expires_at > ?")
      .get(hashToken(refreshToken), new Date(now).toISOString()) as { id: string; scope: "read" | "write" } | undefined;
    if (!row) return null;
    const token = `dn_${randomBytes(24).toString("base64url")}`;
    const next = `dnr_${randomBytes(32).toString("base64url")}`;
    // The old refresh hash in the WHERE clause is the lock: of two racing refreshes only one changes a row.
    const done = this.db
      .prepare("UPDATE agent_tokens SET hash = ?, refresh_hash = ?, expires_at = ?, refresh_expires_at = ? WHERE id = ? AND refresh_hash = ?")
      .run(hashToken(token), hashToken(next), new Date(now + OAUTH_ACCESS_TTL_MS).toISOString(), new Date(now + OAUTH_REFRESH_TTL_MS).toISOString(), row.id, hashToken(refreshToken));
    if (done.changes !== 1) return null;
    return { id: row.id, scope: row.scope, token, refreshToken: next, expiresIn: Math.floor(OAUTH_ACCESS_TTL_MS / 1000) };
  }

  /** OAuth clients a connector registered. Kept across restarts; ones unused for 30 days, and the oldest beyond 500, are dropped. */
  saveOAuthClient(c: { client_id: string; name: string; redirect_uris: string[] }, now = Date.now()): void {
    const iso = new Date(now).toISOString();
    this.db.prepare("DELETE FROM oauth_clients WHERE last_used_at < ?").run(new Date(now - 30 * 86_400_000).toISOString());
    this.db.prepare("DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients ORDER BY last_used_at DESC LIMIT -1 OFFSET 499)").run();
    this.db
      .prepare("INSERT OR REPLACE INTO oauth_clients (client_id, name, redirect_uris, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)")
      .run(c.client_id, c.name, JSON.stringify(c.redirect_uris), iso, iso);
  }

  getOAuthClient(clientId: string, now = Date.now()): { client_id: string; name: string; redirect_uris: string[] } | null {
    const r = this.db.prepare("SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?").get(clientId) as { client_id: string; name: string; redirect_uris: string } | undefined;
    if (!r) return null;
    this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(new Date(now).toISOString(), clientId);
    try {
      return { client_id: r.client_id, name: r.name, redirect_uris: JSON.parse(r.redirect_uris) as string[] };
    } catch {
      return null;
    }
  }

  countOAuthClients(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get() as { n: number }).n;
  }

  /** Remember when a token was last used, at most once a minute: a write per request would be wasteful. */
  touchAgentToken(id: string): void {
    this.db
      .prepare(
        "UPDATE agent_tokens SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute'))",
      )
      .run(id);
  }

  /** A one-time code (192 bits, 5 minutes) to pair a device. The plain value exists only in this return. */
  createPairCode(input: { name: string; scope: "read" | "write" }, now = Date.now()): { code: string; expiresAt: string } {
    const name = input.name.trim().slice(0, 56);
    if (!name) throw new Error("name is required");
    if (input.scope !== "read" && input.scope !== "write") throw new Error("scope must be read or write");
    const iso = new Date(now).toISOString();
    this.db.prepare("DELETE FROM pair_codes WHERE expires_at < ? OR used_at IS NOT NULL").run(iso);
    const code = randomBytes(24).toString("base64url");
    const expiresAt = new Date(now + 5 * 60_000).toISOString();
    this.db.prepare("INSERT INTO pair_codes (hash, name, scope, expires_at) VALUES (?, ?, ?, ?)").run(hashToken(code), name, input.scope, expiresAt);
    return { code, expiresAt };
  }

  /** Swap a live code for a device token, once. Null for unknown, used and expired alike. */
  claimPairCode(code: string, now = Date.now()): { id: string; name: string; scope: "read" | "write"; token: string } | null {
    const hash = hashToken(code);
    const iso = new Date(now).toISOString();
    const row = this.db.prepare("SELECT name, scope FROM pair_codes WHERE hash = ? AND used_at IS NULL AND expires_at >= ?").get(hash, iso) as { name: string; scope: "read" | "write" } | undefined;
    if (!row) return null;
    // The conditional update is the lock: of two racing claims only one changes a row.
    if (this.db.prepare("UPDATE pair_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(iso, hash).changes !== 1) return null;
    return this.createAgentToken({ name: `📱 ${row.name}`, scope: row.scope });
  }
}
