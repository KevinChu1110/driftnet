import { createHmac, randomBytes } from "node:crypto";
import type { Store } from "@driftnet/core";

/**
 * Browser sessions. The page swaps the admin password for one of these once and
 * keeps only the session, so the password itself is never stored in a browser.
 *
 * A session is 192 random bits. The database keeps HMAC-SHA256(password, session),
 * never the session or anything that helps guess the password, so:
 *   - a copy of the database opens nothing;
 *   - changing or removing the password ends every session at once, however it was
 *     changed (the page, the .env file, the environment);
 *   - signing out ends that one session.
 * It lasts 30 days from its last use.
 */
const STATE_KEY = "web_sessions";
const PREFIX = "dns_";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 50;

type Row = { h: string; e: number };

const mac = (password: string, session: string) => createHmac("sha256", password).update(session).digest("hex");

function load(store: Store, now: number): Row[] {
  try {
    const rows = JSON.parse(store.getState(STATE_KEY) ?? "[]") as Row[];
    return Array.isArray(rows) ? rows.filter((r) => typeof r?.h === "string" && typeof r?.e === "number" && r.e > now) : [];
  } catch {
    return [];
  }
}

const save = (store: Store, rows: Row[]) => store.setState(STATE_KEY, JSON.stringify(rows));

/** A new session for whoever just proved the password. The plain value exists only in this return. */
export function createSession(password: string, store: Store, now = Date.now()): { token: string; expiresAt: string } {
  const token = `${PREFIX}${randomBytes(24).toString("base64url")}`;
  const rows = load(store, now);
  rows.push({ h: mac(password, token), e: now + TTL_MS });
  // The oldest go first: a browser that signs in again and again cannot grow the list without bound.
  save(store, rows.sort((a, b) => a.e - b.e).slice(-MAX_SESSIONS));
  return { token, expiresAt: new Date(now + TTL_MS).toISOString() };
}

/** Is this bearer value a live session for the current password? Extends it at most once a day. */
export function sessionOk(given: string | null | undefined, password: string | undefined, store: Store | undefined, now = Date.now()): boolean {
  if (!given?.startsWith(PREFIX) || !password || !store) return false;
  const rows = load(store, now);
  const h = mac(password, given);
  const row = rows.find((r) => r.h === h);
  if (!row) return false;
  if (row.e - now < TTL_MS - RENEW_AFTER_MS) {
    row.e = now + TTL_MS;
    save(store, rows);
  }
  return true;
}

/** Sign out: true when the value was a live session. */
export function endSession(given: string | null | undefined, password: string | undefined, store: Store, now = Date.now()): boolean {
  if (!given?.startsWith(PREFIX) || !password) return false;
  const rows = load(store, now);
  const h = mac(password, given);
  const left = rows.filter((r) => r.h !== h);
  if (left.length === rows.length) return false;
  save(store, left);
  return true;
}
