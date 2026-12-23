import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { safeFetch, type Store } from "@driftnet/core";
import { shareBase, token } from "./access.ts";

/**
 * Opt-in OAuth 2.1 + PKCE (S256) authorization server for Remote MCP clients
 * (Claude.ai, ChatGPT Connectors, etc.).
 *
 * Implements:
 *   - RFC 9728 Protected Resource Metadata (/.well-known/oauth-protected-resource)
 *   - RFC 8414 Authorization Server Metadata (/.well-known/oauth-authorization-server)
 *   - RFC 7591 Dynamic Client Registration (POST /oauth/register), kept for older clients
 *   - Client ID Metadata Documents: an https:// URL as client_id (the MCP 2026-07-28 way)
 *   - OAuth 2.1 Authorization Code Flow with mandatory PKCE S256 (/oauth/authorize, /oauth/token)
 *   - Refresh tokens with rotation; access tokens live an hour
 *   - RFC 9207 `iss` on every authorization response, RFC 8707 `resource` check
 *
 * Issued access tokens are ordinary driftnet AgentTokens (`dn_...`), so they show up
 * in Settings -> Access -> Agent tokens and can be revoked individually at any time.
 *
 * Who is asked to approve matters: anyone may register a client under any name, so the
 * consent page shows the full redirect address, and a client whose redirect is not on
 * the trusted list (below, plus DRIFTNET_OAUTH_REDIRECT_ALLOWLIST) must be confirmed
 * by ticking a box before it can be approved at all.
 */

export const oauthEnabled = (env: NodeJS.ProcessEnv): boolean => env.DRIFTNET_OAUTH === "1" && !!token(env);

/**
 * Public origin advertised in OAuth metadata (falls back to the request origin). `asked`: the
 * address driftnet cloud's front says the visitor used, which wins (see FrontMark.origin).
 */
export function oauthOrigin(env: NodeJS.ProcessEnv, reqOrigin: string, asked?: string): string {
  return asked ?? shareBase(env) ?? reqOrigin.replace(/\/+$/, "");
}

export interface RegisteredClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
}

interface PendingAuth {
  csrf: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  trusted: boolean;
  origin: string;
  expiresAt: number;
}

interface AuthCode {
  code: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scope: "read" | "write";
  expiresAt: number;
}

const MAX_PENDING = 1000;
const AUTH_TTL_MS = 5 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const CIMD_TTL_MS = 60 * 60_000;
const CIMD_MAX_BYTES = 65_536;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Hosts whose OAuth callbacks are the well-known MCP connectors. Subdomains count.
 * Grok's custom connectors call back on grok.com (https://grok.com/connectors-oauth-exchange-code/ as of
 * late 2026; xAI doesn't document it and it has moved before), so the host is trusted, not one path:
 * the exact redirect is still checked against what the client registered.
 */
const TRUSTED_REDIRECT_HOSTS = ["claude.ai", "claude.com", "anthropic.com", "chatgpt.com", "openai.com", "grok.com", "x.ai", "antigravity.google"];
/**
 * Gemini's custom connectors call back through Google's relay, one address per user and server:
 * https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-<id>... Only that host and that
 * path prefix: googleusercontent.com as a whole also serves anyone's uploaded content.
 */
const TRUSTED_REDIRECT_PREFIXES = ["https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-"];

/** Only https:// redirect URIs, or http:// on loopback (OAuth 2.1 §9.7). */
export function isValidRedirectUri(raw: string): boolean {
  if (!raw || raw.length > 500) return false;
  try {
    const u = new URL(raw);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** A callback on a known connector host, a loopback app on this machine, or a host the owner listed. */
export function isTrustedRedirect(raw: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol === "http:") return LOOPBACK_HOSTS.has(host);
  if (u.protocol !== "https:") return false;
  if (TRUSTED_REDIRECT_PREFIXES.some((p) => u.href.startsWith(p) && u.href.length > p.length && !u.username && !u.password && !u.port)) return true;
  const extra = (env.DRIFTNET_OAUTH_REDIRECT_ALLOWLIST ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...TRUSTED_REDIRECT_HOSTS, ...extra].some((h) => host === h || host.endsWith(`.${h}`));
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (typeof verifier !== "string" || typeof challenge !== "string") return false;
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Oldest first out, so a flood cannot grow memory without bound. */
function pruneMap<K, V extends { expiresAt?: number }>(map: Map<K, V>, max: number, now: number): void {
  for (const [k, v] of map) {
    if (v.expiresAt !== undefined && v.expiresAt <= now) map.delete(k);
  }
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export class OAuthState {
  private readonly pending = new Map<string, PendingAuth>();
  private readonly codes = new Map<string, AuthCode>();
  private readonly cimd = new Map<string, { client: RegisteredClient; expiresAt: number }>();
  private readonly hits = new Map<string, { n: number; since: number }>();

  constructor(private readonly fetcher: Fetcher = (url, init) => safeFetch(url, init)) {}

  /** `limit` calls per `windowMs` per key; the nameless endpoints (register, authorize) use it so they cannot be flooded. */
  allow(kind: string, key: string, limit: number, windowMs = 60_000, now = Date.now()): boolean {
    const k = `${kind}|${key}`;
    const h = this.hits.get(k);
    if (!h || now - h.since > windowMs) {
      this.hits.set(k, { n: 1, since: now });
      if (this.hits.size > 5000) for (const [kk, v] of this.hits) if (now - v.since > windowMs) this.hits.delete(kk);
      return true;
    }
    h.n++;
    return h.n <= limit;
  }

  protectedResourceMetadata(origin: string) {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["read", "write"],
    };
  }

  authorizationServerMetadata(origin: string) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["read", "write"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    };
  }

  registerClient(store: Store, body: unknown, now = Date.now()): { ok: true; client: RegisteredClient } | { ok: false; error: string } {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, error: "invalid_client_metadata" };
    }
    const obj = body as { redirect_uris?: unknown; client_name?: unknown };
    if (!Array.isArray(obj.redirect_uris) || !obj.redirect_uris.length || obj.redirect_uris.length > 10) {
      return { ok: false, error: "redirect_uris must be a non-empty array of up to 10 URIs" };
    }
    const uris: string[] = [];
    for (const u of obj.redirect_uris) {
      if (typeof u !== "string" || !isValidRedirectUri(u)) {
        return { ok: false, error: "every redirect_uri must be https:// (or http://localhost)" };
      }
      uris.push(u);
    }
    const name = typeof obj.client_name === "string" && obj.client_name.trim() ? obj.client_name.trim().slice(0, 80) : "MCP client";
    const client: RegisteredClient = {
      client_id: `dn_client_${randomBytes(16).toString("base64url")}`,
      client_name: name,
      redirect_uris: uris,
    };
    store.saveOAuthClient({ client_id: client.client_id, name, redirect_uris: uris }, now);
    return { ok: true, client };
  }

  /** A registered client, or one described by the https:// document its client_id points to (fetched through the SSRF guard, cached an hour). */
  async loadClient(store: Store, clientId: string, now = Date.now()): Promise<RegisteredClient | null> {
    if (!/^https:\/\//i.test(clientId)) {
      const c = store.getOAuthClient(clientId, now);
      return c ? { client_id: c.client_id, client_name: c.name, redirect_uris: c.redirect_uris } : null;
    }
    const cached = this.cimd.get(clientId);
    if (cached && cached.expiresAt > now) return cached.client;
    let u: URL;
    try {
      u = new URL(clientId);
    } catch {
      return null;
    }
    // The spec wants a path, no fragment, no credentials.
    if (u.pathname === "/" || u.hash || u.username || u.password || clientId.length > 500) return null;
    try {
      const res = await this.fetcher(clientId, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const text = await res.text();
      if (text.length > CIMD_MAX_BYTES) return null;
      const doc = JSON.parse(text) as { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown };
      if (doc.client_id !== clientId) return null;
      if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length || doc.redirect_uris.length > 10) return null;
      if (!doc.redirect_uris.every((r) => typeof r === "string" && isValidRedirectUri(r))) return null;
      const client: RegisteredClient = {
        client_id: clientId,
        client_name: typeof doc.client_name === "string" && doc.client_name.trim() ? doc.client_name.trim().slice(0, 80) : u.host,
        redirect_uris: doc.redirect_uris as string[],
      };
      this.cimd.set(clientId, { client, expiresAt: now + CIMD_TTL_MS });
      pruneMap(this.cimd, 200, now);
      return client;
    } catch {
      return null;
    }
  }

  async startAuthorize(
    store: Store,
    params: URLSearchParams,
    origin: string,
    env: NodeJS.ProcessEnv = process.env,
    now = Date.now(),
    /** driftnet cloud: the owner is already signed in (their session); approving takes no password. */
    signedInAs?: string,
  ): Promise<{ ok: true; html: string } | { ok: false; error: string }> {
    if (params.get("response_type") !== "code") return { ok: false, error: "unsupported_response_type: only 'code' is supported" };
    const clientId = params.get("client_id") ?? "";
    const client = await this.loadClient(store, clientId, now);
    if (!client) return { ok: false, error: "unknown client_id (register via POST /oauth/register first)" };
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!client.redirect_uris.includes(redirectUri)) return { ok: false, error: "redirect_uri does not match registered client" };
    const method = params.get("code_challenge_method");
    const challenge = params.get("code_challenge") ?? "";
    if (method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
      return { ok: false, error: "PKCE S256 code_challenge is required" };
    }
    const resource = params.get("resource");
    if (resource && resource.replace(/\/+$/, "") !== origin && resource.replace(/\/+$/, "") !== `${origin}/mcp`) {
      return { ok: false, error: "invalid_target: resource is not this server" };
    }
    const scopeParam = (params.get("scope") ?? "read").toLowerCase();
    const wantsWrite = scopeParam.split(/\s+/).includes("write");
    const trusted = client.redirect_uris.every((r) => isTrustedRedirect(r, env)) && isTrustedRedirect(redirectUri, env);
    const state = (params.get("state") ?? "").slice(0, 500);
    const csrf = randomBytes(24).toString("base64url");
    pruneMap(this.pending, MAX_PENDING - 1, now);
    this.pending.set(csrf, {
      csrf,
      clientId,
      clientName: client.client_name,
      redirectUri,
      codeChallenge: challenge,
      state,
      trusted,
      origin,
      expiresAt: now + AUTH_TTL_MS,
    });
    // Read is what is offered first; write is pre-selected only for a connector the owner can recognise.
    return { ok: true, html: renderConsentHtml(client.client_name, redirectUri, csrf, trusted && wantsWrite ? "write" : "read", trusted, signedInAs) };
  }

  approveAuthorize(form: URLSearchParams, passwordOk: boolean, now = Date.now()): { ok: true; redirect: string } | { ok: false; status: number; error: string } {
    const csrf = form.get("csrf") ?? "";
    const p = this.pending.get(csrf);
    if (!p || p.expiresAt <= now) {
      this.pending.delete(csrf);
      return { ok: false, status: 400, error: "authorization session expired; start again from your client" };
    }
    const back = (set: (u: URL) => void) => {
      const u = new URL(p.redirectUri);
      set(u);
      if (p.state) u.searchParams.set("state", p.state);
      u.searchParams.set("iss", p.origin);
      return u.toString();
    };
    if (form.get("action") === "deny") {
      this.pending.delete(csrf);
      return { ok: true, redirect: back((u) => u.searchParams.set("error", "access_denied")) };
    }
    if (!p.trusted && form.get("confirm") !== "yes") {
      return { ok: false, status: 400, error: "tick the box to confirm you recognise this application, then approve again from your client" };
    }
    if (!passwordOk) return { ok: false, status: 401, error: "wrong admin password, or not signed in" };
    this.pending.delete(csrf);
    const chosen = form.get("scope") === "write" ? "write" : "read";
    const code = randomBytes(32).toString("base64url");
    pruneMap(this.codes, MAX_PENDING - 1, now);
    this.codes.set(code, {
      code,
      clientId: p.clientId,
      clientName: p.clientName,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      scope: chosen,
      expiresAt: now + CODE_TTL_MS,
    });
    return { ok: true, redirect: back((u) => u.searchParams.set("code", code)) };
  }

  exchangeCode(
    store: Store,
    params: Record<string, unknown>,
    now = Date.now(),
  ): { ok: true; body: { access_token: string; token_type: "Bearer"; scope: "read" | "write"; expires_in: number; refresh_token: string } } | { ok: false; error: string; description: string } {
    const grant = str(params.grant_type);
    if (grant === "refresh_token") {
      const r = store.refreshOAuthToken(str(params.refresh_token), now);
      if (!r) return { ok: false, error: "invalid_grant", description: "invalid, expired or already used refresh token" };
      return { ok: true, body: { access_token: r.token, token_type: "Bearer", scope: r.scope, expires_in: r.expiresIn, refresh_token: r.refreshToken } };
    }
    if (grant !== "authorization_code") {
      return { ok: false, error: "unsupported_grant_type", description: "only authorization_code and refresh_token are supported" };
    }
    const code = str(params.code);
    const entry = this.codes.get(code);
    // Single-use: remove immediately on any lookup attempt.
    this.codes.delete(code);
    if (!entry || entry.expiresAt <= now) {
      return { ok: false, error: "invalid_grant", description: "invalid or expired authorization code" };
    }
    if (str(params.client_id) !== entry.clientId || str(params.redirect_uri) !== entry.redirectUri) {
      return { ok: false, error: "invalid_grant", description: "client_id or redirect_uri mismatch" };
    }
    if (!verifyPkceS256(str(params.code_verifier), entry.codeChallenge)) {
      return { ok: false, error: "invalid_grant", description: "PKCE verification failed" };
    }
    const made = store.createOAuthToken({ name: `OAuth: ${entry.clientName}`.slice(0, 60), scope: entry.scope }, now);
    return { ok: true, body: { access_token: made.token, token_type: "Bearer", scope: entry.scope, expires_in: made.expiresIn, refresh_token: made.refreshToken } };
  }
}

/** No form-action: the approval answers with a redirect to the client's own address, which form-action would block in Chromium. */
export const CONSENT_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // Not no-referrer: under it browsers post the form with "Origin: null", and driftnet cloud checks the Origin.
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

/** driftnet cloud, visitor not signed in: approving needs the owner's session, so sign in first and come back. */
export function renderSignInFirstHtml(signInUrl: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in — driftnet</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:20px}a{display:inline-block;padding:10px 18px;border-radius:9px;background:#2563eb;color:#fff;font-weight:600;text-decoration:none}</style></head>
<body><main><p>Sign in to this driftnet to connect it.</p><a href="${esc(signInUrl)}">Sign in</a></main></body></html>`;
}

function renderConsentHtml(clientName: string, redirectUri: string, csrf: string, defaultScope: "read" | "write", trusted: boolean, signedInAs?: string): string {
  const warn = trusted
    ? ""
    : `<div class="warn" role="alert"><strong>Unverified application.</strong> Anyone can register a client under any name. Only continue if you started this connection yourself and recognise the address below.<label class="chk"><input type="checkbox" name="confirm" value="yes" required> I recognise this application</label></div>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ${esc(clientName)} — driftnet</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f8f9fb; color: #111827; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 20px; }
  @media (prefers-color-scheme: dark) { body { background: #0b0f17; color: #f3f4f6; } .card { background: #111827; border-color: #1f2937; } input, select { background: #1f2937; color: #f3f4f6; border-color: #374151; } .warn { background: #3b2a05; border-color: #a16207; color: #fde68a; } button.primary { color: #0b1220; } }
  .card { width: 100%; max-width: 440px; background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 24px; box-shadow: 0 8px 30px rgba(0,0,0,.08); }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 16px; color: #6b7280; font-size: 14px; }
  .uri { display: block; margin: 0 0 16px; padding: 8px 10px; border-radius: 8px; background: rgba(127,127,127,.12); font: 12px/1.4 ui-monospace, Menlo, monospace; word-break: break-all; }
  .warn { margin: 0 0 16px; padding: 12px; border: 2px solid #d97706; border-radius: 10px; background: #fffbeb; color: #78350f; font-size: 14px; }
  .chk { display: flex; gap: 8px; align-items: center; margin: 10px 0 0; font-weight: 600; }
  .chk input { width: auto; margin: 0; }
  label { display: block; margin-bottom: 14px; font-size: 13px; font-weight: 500; }
  input, select { width: 100%; margin-top: 6px; padding: 9px 11px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; box-sizing: border-box; }
  .row { display: flex; gap: 10px; margin-top: 18px; }
  button { flex: 1; padding: 10px; border-radius: 9px; border: 1px solid #d1d5db; background: transparent; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
  button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>Connect ${esc(clientName)}</h1>
    <p><strong>${esc(clientName)}</strong> wants access to your driftnet catalogue over MCP, and will be sent back to:</p>
    <code class="uri">${esc(redirectUri)}</code>
    ${warn}
    <p>You can revoke its token anytime in ⚙ Settings → Access.</p>
    <input type="hidden" name="csrf" value="${esc(csrf)}">
    <label>Access level
      <select name="scope">
        <option value="read"${defaultScope === "read" ? " selected" : ""}>Read only (search &amp; read cards)</option>
        <option value="write"${defaultScope === "write" ? " selected" : ""}>Read &amp; write (save, file, note, vote)</option>
      </select>
    </label>
    ${
      signedInAs
        ? `<p>Signed in as <strong>${esc(signedInAs)}</strong>.</p>`
        : `<label>Admin password (DRIFTNET_TOKEN)
      <input type="password" name="password" required autocomplete="current-password" autofocus>
    </label>`
    }
    <div class="row">
      <button type="submit" name="action" value="deny" formnovalidate>Deny</button>
      <button type="submit" name="action" value="approve" class="primary">Approve</button>
    </div>
  </form>
</body>
</html>`;
}
