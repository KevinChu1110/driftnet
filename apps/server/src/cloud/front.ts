import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody } from "../route.ts";
import { ControlDb, emailOk, handleProblem, LOGIN_MINUTES, normalizeEmail, SESSION_DAYS, type User } from "./control.ts";
import type { Mailer } from "./mail.ts";
import type { TenantPool } from "./tenants.ts";

/**
 * The cloud server's front door. Two kinds of address:
 *
 *   <domain>, www.<domain>   sign-up and sign-in (an emailed one-time link), sign-out.
 *   <handle>.<domain>        that account's catalogue: the ordinary driftnet server.
 *
 * The catalogue keeps its own access rules (DRIFTNET_ACCESS=private, its own
 * admin password, agent tokens, read key, signed links). The front adds one
 * thing: when the request carries the owner's session cookie, it signs in on
 * the owner's behalf by putting the catalogue's admin password in the
 * Authorization header. Anyone else's request goes through untouched and
 * meets the private catalogue's gate. A Host that is neither form is refused
 * before any catalogue sees it, so a catalogue never mistakes a request for
 * one from its own machine.
 */

export const COOKIE = "dn_session";

/** Never reach a catalogue in the cloud: they change the server, not the catalogue (later phases bring safe versions). */
export function blockedInCloud(method: string, path: string): boolean {
  if (path === "/api/backup/restore" || path === "/api/tunnel" || path.startsWith("/webhooks/")) return true;
  // Lists the CLIs and local models on the server itself: none of a user's business, and none they could use.
  if (path === "/api/settings/detect-ai") return true;
  // ⚙ Settings itself is open: the catalogue's Settings only accepts CLOUD_SETTINGS. Testing a model is not.
  if (path === "/api/settings/test-ai") return true;
  return false;
}

export interface FrontOptions {
  control: ControlDb;
  pool: TenantPool;
  mailer: Mailer;
  /** The cloud's domain as browsers see it, with the port if not the default: "driftnet.app", "localhost:8790". */
  domain: string;
  /** "https" in production; "http" only for local development. */
  scheme?: "https" | "http";
}

type Reply = { status: number; body: string; type?: string; headers?: Record<string, string> };

export function createFront(opts: FrontOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { control, pool, mailer } = opts;
  const domain = opts.domain.toLowerCase();
  const scheme = opts.scheme ?? "https";
  const apex = `${scheme}://${domain}`;
  const tenantUrl = (handle: string) => `${scheme}://${handle}.${domain}`;
  const cookieDomain = domain.replace(/:\d+$/, "");
  const limits = new RateLimits();
  // Chrome applies form-action to the redirect after a post too: signing in lands on <handle>.<domain>.
  const formAction = `'self' ${scheme}://*.${domain}`;

  function cookieHeader(value: string, maxAge: number): string {
    // Shared by every subdomain, so signing in at the apex also opens <handle>.<domain>.
    // No Domain attribute for a bare "localhost", which browsers refuse.
    const scope = cookieDomain.includes(".") ? `; Domain=${cookieDomain}` : "";
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${scope}${scheme === "https" ? "; Secure" : ""}`;
  }

  const sessionOf = (req: IncomingMessage) => parseCookies(req.headers.cookie)[COOKIE];

  /** POSTs to the apex must come from the apex's own page: no signing a victim into the attacker's account. */
  const sameApex = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    return origin === apex || origin === `${scheme}://www.${domain}`;
  };

  async function apexRoute(req: IncomingMessage, path: string, url: URL): Promise<Reply> {
    const method = req.method ?? "GET";
    const user = control.sessionUser(sessionOf(req));

    if (path === "/healthz") return { status: 200, body: "ok", type: "text/plain; charset=utf-8" };

    if (path === "/" && method === "GET") {
      if (user) return redirect(tenantUrl(user.handle));
      return page(signInPage({ domain }));
    }

    if (path === "/login" && method === "POST") {
      if (!sameApex(req)) return page(message("This form must be sent from the driftnet sign-in page."), 403);
      const form = new URLSearchParams(await readBody(req, 4096));
      const email = normalizeEmail(form.get("email") ?? "");
      const handle = (form.get("handle") ?? "").trim().toLowerCase();
      if (!emailOk(email)) return page(signInPage({ domain, email, handle, error: "That email address doesn't look right." }), 400);
      if (!limits.allow(`ip:${clientAddress(req)}`, 20) || !limits.allow(`email:${email}`, 5)) {
        return page(message("Too many sign-in links requested. Try again in an hour."), 429);
      }
      const existing = control.userByEmail(email);
      let pendingHandle: string | null = null;
      if (!existing) {
        if (!handle) return page(signInPage({ domain, email, error: "New here? Pick a name for your address.", askHandle: true }), 400);
        const problem = handleProblem(handle);
        if (problem) return page(signInPage({ domain, email, handle, error: `Name: ${problem}.`, askHandle: true }), 400);
        if (control.userByHandle(handle)) return page(signInPage({ domain, email, handle, error: "That name is taken.", askHandle: true }), 409);
        pendingHandle = handle;
      }
      const code = control.createLoginCode(email, pendingHandle);
      const link = `${apex}/auth?code=${encodeURIComponent(code)}`;
      await mailer.send(email, "Your driftnet sign-in link", `Open this link to sign in to driftnet:\n\n${link}\n\nIt works once, for ${LOGIN_MINUTES} minutes. If you didn't ask for it, ignore this email.`);
      return page(message(`Check ${email} for a sign-in link. It works once, for ${LOGIN_MINUTES} minutes.`));
    }

    // Mail scanners open links on their own: the GET only shows a button, the POST signs in.
    if (path === "/auth" && method === "GET") {
      const code = url.searchParams.get("code") ?? "";
      return page(confirmPage(code));
    }

    if (path === "/auth" && method === "POST") {
      if (!sameApex(req)) return page(message("Open the link from your email again."), 403);
      const form = new URLSearchParams(await readBody(req, 4096));
      const found = control.consumeLoginCode(form.get("code") ?? "");
      if (!found) return page(message("This link has expired or was already used. Ask for a new one."), 400);
      let account: User | null = control.userByEmail(found.email);
      if (!account) {
        if (!found.handle || control.userByHandle(found.handle)) return page(message("That name was taken in the meantime. Sign up again with another one."), 409);
        account = control.createUser(found.email, found.handle);
      }
      const token = control.createSession(account.id);
      return redirect(tenantUrl(account.handle), { "set-cookie": cookieHeader(token, SESSION_DAYS * 86_400) });
    }

    // The catalogue page links here: a POST from its own origin would need a form-action exception there.
    if (path === "/logout" && method === "GET") return page(signOutPage());

    if (path === "/logout" && method === "POST") {
      if (!sameOrigin(req, domain, scheme)) return page(message("Sign out from driftnet itself."), 403);
      const token = sessionOf(req);
      if (token) control.endSession(token);
      return redirect(apex, { "set-cookie": cookieHeader("", 0) });
    }

    return page(message("Not found."), 404);
  }

  return async (req, res) => {
    const host = (req.headers.host ?? "").toLowerCase();
    const url = new URL(req.url ?? "/", `${scheme}://${domain}`);
    const path = url.pathname;
    const send = (r: Reply) => {
      if (res.headersSent) return;
      res.writeHead(r.status, { "content-type": r.type ?? "text/html; charset=utf-8", ...securityHeaders(r, formAction), ...r.headers });
      res.end(r.body);
    };
    try {
      if (host === domain || host === `www.${domain}`) return send(await apexRoute(req, path, url));

      const label = host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : "";
      const owner = label && !label.includes(".") ? control.userByHandle(label) : null;
      if (!owner) return send(page(message("There's no driftnet at this address."), 404));
      if (blockedInCloud(req.method ?? "GET", path)) {
        return send({ status: 403, type: "application/json; charset=utf-8", body: JSON.stringify({ error: "not available on driftnet cloud" }) });
      }

      const secret = control.tenantSecret(owner.id)!;
      const visitor = control.sessionUser(sessionOf(req));
      if (visitor?.id === owner.id) req.headers.authorization = `Bearer ${secret}`;
      // The catalogue never needs the cloud's cookie.
      delete req.headers.cookie;
      const tenant = pool.get(owner.id, secret, tenantUrl(owner.handle));
      await tenant.handle(req, res);
    } catch (err) {
      console.error(`[cloud] ${req.method} ${host}${path}:`, err);
      send(page(message("Something went wrong."), 500));
    }
  };
}

// ── helpers ──────────────────────────────────────────────────────────────

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sameOrigin(req: IncomingMessage, domain: string, scheme: string): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const host = new URL(origin).host.toLowerCase();
    return origin.startsWith(`${scheme}://`) && (host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function clientAddress(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "?";
}

/** Per-key counters over a rolling hour; capped so a flood of keys can't grow memory without bound. */
class RateLimits {
  private readonly hits = new Map<string, number[]>();
  allow(key: string, perHour: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= perHour) return false;
    recent.push(now);
    this.hits.delete(key);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.hits.delete(this.hits.keys().next().value!);
    return true;
  }
}

function redirect(location: string, headers: Record<string, string> = {}): Reply {
  return { status: 303, body: "", headers: { location, ...headers } };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

interface Page extends Reply { nonce: string }

function page(inner: string, status = 200): Page {
  const nonce = randomBytes(16).toString("base64");
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>driftnet</title><style nonce="${nonce}">${CSS}</style></head><body><main>${inner}</main></body></html>`;
  return { status, body, nonce };
}

function securityHeaders(r: Reply, formAction: string): Record<string, string> {
  const nonce = (r as Page).nonce;
  return {
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    // Not no-referrer: with it browsers send "Origin: null" on form posts, and sameApex() refuses them.
    "referrer-policy": "same-origin",
    ...(nonce ? { "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'` } : {}),
  };
}

const CSS = "body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#0f1115;color:#eef0f3}main{max-width:380px;margin:12vh auto;padding:0 20px}h1{font-size:28px;margin:0 0 24px}form{display:grid;gap:12px}input{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#151820;color:inherit}button{font:inherit;padding:10px;border:0;border-radius:8px;background:#7c8cff;color:#0b0d12;font-weight:600;cursor:pointer}.err{color:#ff8a8a}.dim{color:#8b93a1;font-size:14px}";

function signInPage(v: { email?: string; handle?: string; error?: string; askHandle?: boolean; domain?: string } = {}): string {
  const handleField = v.askHandle
    ? `<input name="handle" placeholder="your-name" value="${esc(v.handle ?? "")}" autocomplete="off" required pattern="[a-z0-9-]{3,30}"><p class="dim">your-name.${esc((v.domain ?? "").replace(/:\d+$/, ""))}</p>`
    : `<input name="handle" placeholder="your-name (new accounts)" value="${esc(v.handle ?? "")}" autocomplete="off" pattern="[a-z0-9-]{3,30}">`;
  return `<h1>driftnet</h1>${v.error ? `<p class="err">${esc(v.error)}</p>` : ""}<form method="post" action="/login"><input type="email" name="email" placeholder="you@example.com" value="${esc(v.email ?? "")}" required autofocus>${handleField}<button>Email me a sign-in link</button></form>`;
}

function confirmPage(code: string): string {
  return `<h1>driftnet</h1><form method="post" action="/auth"><input type="hidden" name="code" value="${esc(code)}"><button>Sign in</button></form>`;
}

function signOutPage(): string {
  return `<h1>driftnet</h1><form method="post" action="/logout"><button>Sign out</button></form>`;
}

function message(text: string): string {
  return `<h1>driftnet</h1><p>${esc(text)}</p>`;
}
