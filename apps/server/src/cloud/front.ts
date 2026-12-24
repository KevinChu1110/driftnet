import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { withMediaScope } from "@driftnet/core";
import { clientIp } from "../access.ts";
import { FRONT, type FrontMark, type RequestHandler } from "../app.ts";
import { BadRequest, readBody } from "../route.ts";
import { ControlDb, emailOk, handleProblem, LINK_MINUTES, LOGIN_MINUTES, normalizeEmail, SESSION_DAYS, type User } from "./control.ts";
import type { Mailer } from "./mail.ts";
import { randomToken, type SocialProvider } from "./social.ts";
import { applyPaddleEvent, paying, verifyPaddleSignature, type Paddle } from "./billing.ts";
import { PoolFull, type TenantPool } from "./tenants.ts";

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
 *
 * A visitor who is neither the owner nor carrying a key, token, signed link or pairing code
 * never opens a catalogue: the page and its icons come from an empty "shell" catalogue, and
 * everything else is refused the way a private catalogue refuses it. The same happens at an
 * address no account has, so nobody can tell which names exist, nor keep catalogues open.
 */

export const COOKIE = "dn_session";
/** Set on the browser that asked for a sign-in link (apex only, as long as the link lives). */
export const LOGIN_COOKIE = "dn_login";
/** A Google or GitHub sign-in under way: which provider, its state and PKCE verifier, where to land. */
export const SOCIAL_COOKIE = "dn_social";
const SOCIAL_MINUTES = 10;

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
  /** Answers visitors who open no catalogue (see above); shellHost is the Host it expects. */
  shell: { handle: RequestHandler; host: string };
  /** The platform's settings: DRIFTNET_TRUST_PROXY decides whose address a request is. */
  env?: NodeJS.ProcessEnv;
  /** A new account was made (its plan, AI allowance and so on are set here). */
  onSignUp?: (user: User) => void;
  /** Paying for AI through Paddle, when it is set up. */
  billing?: {
    paddle: Paddle;
    webhookSecret: string;
    /** Paddle.js client-side token for the /pay page. */
    clientToken: string;
    /** Model calls a day while a subscription is paid. */
    proAiDaily: number;
  };
  /** Google / GitHub sign-in, for the providers this server has keys for. */
  social?: SocialProvider[];
  /** The platform's shared Telegram bot, when one runs: its @name for the link instructions. */
  telegram?: { readonly username: string | undefined };
}

type Reply = { status: number; body: string; type?: string; headers?: Record<string, string>; multiHeaders?: Record<string, string[]> };

export function createFront(opts: FrontOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { control, pool, mailer, shell } = opts;
  const env = opts.env ?? {};
  const domain = opts.domain.toLowerCase();
  const scheme = opts.scheme ?? "https";
  const apex = `${scheme}://${domain}`;
  const tenantUrl = (handle: string) => `${scheme}://${handle}.${domain}`;
  const cookieDomain = domain.replace(/:\d+$/, "");
  const limits = new RateLimits();
  /** Requests in flight per address from visitors who aren't the owner. */
  const strangers = new Map<string, number>();
  // Chrome applies form-action to the redirect after a post too: signing in lands on <handle>.<domain>.
  const formAction = `'self' ${scheme}://*.${domain}`;

  function cookieHeader(value: string, maxAge: number): string {
    // Shared by every subdomain, so signing in at the apex also opens <handle>.<domain>.
    // No Domain attribute for a bare "localhost", which browsers refuse.
    const scope = cookieDomain.includes(".") ? `; Domain=${cookieDomain}` : "";
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${scope}${scheme === "https" ? "; Secure" : ""}`;
  }

  const sessionOf = (req: IncomingMessage) => parseCookies(req.headers.cookie)[COOKIE];
  const loginCookie = (value: string, maxAge: number) =>
    // Host-only on the apex: no catalogue subdomain ever sees it.
    `${LOGIN_COOKIE}=${value}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${scheme === "https" ? "; Secure" : ""}`;

  const social = opts.social ?? [];
  const buttons = social.map((p) => ({ id: p.id, name: p.name }));
  const socialCookie = (value: string, maxAge: number) => `${SOCIAL_COOKIE}=${value}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${scheme === "https" ? "; Secure" : ""}`;

  /** Signs the browser in to `account` (ending any other session it had) and sends it to its catalogue. */
  function signedIn(req: IncomingMessage, account: User, next: string | null, cookies: string[] = []): Reply {
    const token = control.createSession(account.id);
    // Two accounts' sessions in one browser would only confuse.
    const old = sessionOf(req);
    if (old) control.endSession(old);
    return { ...redirect(tenantUrl(account.handle) + (safeNext(next) ?? "")), multiHeaders: { "set-cookie": [cookieHeader(token, SESSION_DAYS * 86_400), loginCookie("", 0), ...cookies] } };
  }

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
      const next = safeNext(url.searchParams.get("next"));
      if (user) return redirect(tenantUrl(user.handle) + (next ?? ""));
      return page(signInPage({ domain, next, social: buttons }));
    }

    // Google / GitHub: start, then the provider sends the browser back with a code.
    const sm = /^\/auth\/(google|github)\/(start|callback)$/.exec(path);
    if (sm && method === "GET") {
      const p = social.find((x) => x.id === sm[1]);
      if (!p) return page(message("Not found."), 404);
      const redirectUri = `${apex}/auth/${p.id}/callback`;
      if (sm[2] === "start") {
        if (!limits.allow(`social:${addressKey(clientIp(req, env))}`, 30)) return page(message("Too many sign-ins from here. Try again in an hour."), 429);
        const state = randomToken();
        const verifier = randomToken();
        const next = safeNext(url.searchParams.get("next")) ?? "";
        return redirect(p.authorizeUrl({ state, verifier, redirectUri }), {
          "set-cookie": socialCookie(`${p.id}.${state}.${verifier}.${Buffer.from(next).toString("base64url")}`, SOCIAL_MINUTES * 60),
        });
      }
      const clear = socialCookie("", 0);
      const fail = (text: string): Reply => ({ ...page(message(text), 400), headers: { "set-cookie": clear } });
      // The state must be the one this browser was given: otherwise someone could land a victim in the attacker's account.
      const [pid, state, verifier, nextB64] = (parseCookies(req.headers.cookie)[SOCIAL_COOKIE] ?? "").split(".");
      if (pid !== p.id || !state || !verifier || !sameText(state, url.searchParams.get("state") ?? "")) return fail("This sign-in has expired. Start again from the sign-in page.");
      const code = url.searchParams.get("code");
      if (!code) return fail(`${p.name} didn't sign you in.`);
      const raw = await p.emailFor({ code, verifier, redirectUri }).catch((err) => {
        console.warn(`[cloud] ${p.id} sign-in:`, (err as Error).message);
        return null;
      });
      const email = raw ? normalizeEmail(raw) : "";
      if (!emailOk(email)) return fail(`${p.name} didn't give a verified email address. Use the emailed sign-in link instead.`);
      const next = safeNext(Buffer.from(nextB64 ?? "", "base64url").toString("utf8"));
      const existing = control.userByEmail(email);
      if (existing) return signedIn(req, existing, next, [clear]);
      // A new address: pick a name. The pending sign-up is an ordinary login code, tied to this browser.
      const browser = randomBytes(24).toString("base64url");
      const pending = control.createLoginCode(email, null, browser, next);
      return { ...page(namePage({ code: pending, email, domain })), multiHeaders: { "set-cookie": [clear, loginCookie(browser, LOGIN_MINUTES * 60)] } };
    }

    // Paddle's webhooks: signed, so no Origin; the signature is the only proof it is Paddle.
    if (path === "/billing/paddle/webhook" && method === "POST") {
      if (!opts.billing) return page(message("Not found."), 404);
      const raw = await readBody(req, 1_000_000);
      if (!verifyPaddleSignature(String(req.headers["paddle-signature"] ?? ""), raw, opts.billing.webhookSecret)) {
        return { status: 401, type: "text/plain; charset=utf-8", body: "bad signature" };
      }
      let event: unknown;
      try {
        event = JSON.parse(raw);
      } catch {
        return { status: 400, type: "text/plain; charset=utf-8", body: "bad json" };
      }
      const what = applyPaddleEvent(control, event, opts.billing.proAiDaily);
      if (what !== "ignored" && what !== "duplicate") console.log(`[cloud] paddle ${(event as { event_type?: string }).event_type}: ${what}`);
      return { status: 200, type: "text/plain; charset=utf-8", body: "ok" };
    }

    // Paddle's checkout opens here (?_ptxn=…): the only page that loads Paddle.js, so no catalogue page has to allow it.
    if (path === "/pay" && method === "GET") {
      if (!opts.billing) return page(message("Not found."), 404);
      const nonce = randomBytes(16).toString("base64");
      const back = user ? `${tenantUrl(user.handle)}/#settings` : apex;
      const init = JSON.stringify({ token: opts.billing.clientToken, sandbox: !!opts.billing.paddle.opts.sandbox, back });
      const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>driftnet</title><style nonce="${nonce}">${CSS}</style></head><body><main><h1>driftnet</h1><p class="dim" id="msg">Opening the checkout…</p><p><a class="alt" href="${esc(back)}">Back to driftnet</a></p></main>
<script nonce="${nonce}" src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
<script nonce="${nonce}">(function(){var c=${init.replace(/</g, "\\u003c")};if(!window.Paddle){document.getElementById("msg").textContent="The checkout didn't load. Try again in a moment.";return}
if(c.sandbox)Paddle.Environment.set("sandbox");Paddle.Initialize({token:c.token,eventCallback:function(e){if(e.name==="checkout.completed"){document.getElementById("msg").textContent="Paid. Your AI turns on in a moment.";setTimeout(function(){location.href=c.back},2500)}if(e.name==="checkout.closed"){location.href=c.back}}})})();</script></body></html>`;
      return {
        status: 200,
        body,
        headers: {
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' https://cdn.paddle.com; style-src 'nonce-${nonce}' 'unsafe-inline' https://cdn.paddle.com; img-src https: data:; font-src https: data:; frame-src https://*.paddle.com; connect-src https://*.paddle.com https://cdn.paddle.com; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
          "cache-control": "no-store",
        },
      };
    }

    if (path === "/auth/name" && method === "POST") {
      if (!sameApex(req)) return page(message("Start again from the sign-in page."), 403);
      const form = new URLSearchParams(await readBody(req, 4096));
      const code = form.get("code") ?? "";
      const handle = (form.get("handle") ?? "").trim().toLowerCase();
      const found = control.peekLoginCode(code, parseCookies(req.headers.cookie)[LOGIN_COOKIE]);
      if (!found || !found.sameBrowser || found.handle) return page(message("This sign-up has expired. Start again from the sign-in page."), 400);
      const existing = control.userByEmail(found.email);
      if (!existing) {
        // The address is proven here, so saying a name is taken tells nothing new (names are public addresses).
        const problem = handleProblem(handle) ?? (control.userByHandle(handle) ? "that one is taken" : null);
        if (problem) return page(namePage({ code, email: found.email, domain, handle, error: `Name: ${problem}.` }), 400);
      }
      const used = control.consumeLoginCode(code);
      if (!used) return page(message("This sign-up has expired. Start again from the sign-in page."), 400);
      let account = control.userByEmail(used.email);
      if (!account) {
        if (control.userByHandle(handle)) return page(message("That name was taken in the meantime. Start again with another one."), 409);
        account = control.createUser(used.email, handle);
        opts.onSignUp?.(account);
        account = control.userById(account.id)!;
      }
      return signedIn(req, account, used.next);
    }

    if (path === "/login" && method === "POST") {
      if (!sameApex(req)) return page(message("This form must be sent from the driftnet sign-in page."), 403);
      const form = new URLSearchParams(await readBody(req, 4096));
      const email = normalizeEmail(form.get("email") ?? "");
      const handle = (form.get("handle") ?? "").trim().toLowerCase();
      // Only what the form itself shows can be wrong on the page. Whether the address has an account,
      // or the name is free, is told by email: the page reads the same either way.
      const next = safeNext(form.get("next"));
      if (!emailOk(email)) return page(signInPage({ domain, email, handle, next, social: buttons, error: "That email address doesn't look right." }), 400);
      const problem = handle ? handleProblem(handle) : null;
      if (problem) return page(signInPage({ domain, email, handle, next, social: buttons, error: `Name: ${problem}.` }), 400);
      const ip = addressKey(clientIp(req, env));
      if (!limits.allow(`ip:${ip}`, 20)) return page(message("Too many sign-in links requested from here. Try again in an hour."), 429);
      // Every answer looks the same and sets the same cookie, whatever the address and name turn out to be;
      // mail goes out in the background so the time taken doesn't tell either.
      const browser = randomBytes(24).toString("base64url");
      const done = () => ({
        ...page(message(`Check ${email}. If it's new here, the email says how to pick a name. Links work once, for ${LOGIN_MINUTES} minutes.`)),
        headers: { "set-cookie": loginCookie(browser, LOGIN_MINUTES * 60) },
      });
      const mail = (subject: string, text: string) => {
        void mailer.send(email, subject, text).catch((err) => console.error("[cloud] mail:", (err as Error).message));
      };
      // Requests for one address from one place are limited; from everywhere, only loosely, so strangers
      // asking for someone's link can't stop the owner's own requests (from their own address) getting through.
      if (!limits.allow(`email:${email}|${ip}`, 5) || !limits.allow(`email:${email}`, 30, Date.now(), 86_400_000)) return done();

      const existing = control.userByEmail(email);
      // Back to the sign-in page, still carrying where a connector wanted to go.
      const signUp = `${apex}/${next ? `?next=${encodeURIComponent(next)}` : ""}`;
      if (!existing && !handle) {
        mail(
          "Your driftnet sign-up",
          `No driftnet uses this address yet. To make one, go to ${signUp} and enter this email with the name you'd like (your-name.${cookieDomain}).\n\nIf you didn't ask, ignore this email.`,
        );
        return done();
      }
      if (!existing && control.userByHandle(handle)) {
        mail("That driftnet name is taken", `The name "${handle}" is taken. Go to ${signUp} and try another.\n\nIf you didn't ask, ignore this email.`);
        return done();
      }
      const code = control.createLoginCode(email, existing ? null : handle, browser, next);
      const link = `${apex}/auth?code=${encodeURIComponent(code)}`;
      const what = existing ? `sign in to your driftnet (${existing.handle}.${cookieDomain})` : `make your driftnet at ${handle}.${cookieDomain}`;
      mail("Your driftnet sign-in link", `Open this link to ${what}:\n\n${link}\n\nIt works once, for ${LOGIN_MINUTES} minutes. If you didn't ask for it, ignore this email.`);
      return done();
    }

    // Mail scanners open links on their own: the GET only shows a button, the POST signs in.
    if (path === "/auth" && method === "GET") {
      const code = url.searchParams.get("code") ?? "";
      const found = control.peekLoginCode(code, parseCookies(req.headers.cookie)[LOGIN_COOKIE]);
      if (!found) return page(message("This link has expired or was already used. Ask for a new one."), 400);
      // Opened in another browser than the one that asked: say whose account this is, since a link
      // someone forwards would sign you in to theirs (and what you save would land there).
      const account = control.userByEmail(found.email)?.handle ?? found.handle ?? "";
      return page(confirmPage(code, found.sameBrowser ? null : { email: found.email, handle: `${account}.${cookieDomain}`, signedIn: !!user }));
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
        opts.onSignUp?.(account);
        account = control.userById(account.id)!;
      }
      return signedIn(req, account, found.next);
    }

    // The catalogue page links here: a POST from its own origin would need a form-action exception there.
    if (path === "/logout" && method === "GET") return page(signOutPage());

    if (path === "/logout" && method === "POST") {
      if (!sameApex(req)) return page(message("Sign out from driftnet itself."), 403);
      const token = sessionOf(req);
      if (token) control.endSession(token);
      return redirect(apex, { "set-cookie": cookieHeader("", 0) });
    }

    return page(message("Not found."), 404);
  }

  /** /_cloud/chats: which chats are linked to this account, a fresh link code, unlinking one. */
  async function cloudRoute(req: IncomingMessage, path: string, owner: User): Promise<Reply> {
    const json = (status: number, body: unknown): Reply => ({ status, type: "application/json; charset=utf-8", body: JSON.stringify(body), headers: { "cache-control": "no-store" } });
    const method = req.method ?? "GET";
    // Changes only from the catalogue's own page: a sibling subdomain is same-site and would carry the cookie.
    if (method !== "GET" && req.headers.origin !== tenantUrl(owner.handle)) return json(403, { error: "send this from your driftnet page" });
    if (path.startsWith("/_cloud/billing")) return billingRoute(path, method, owner, json);
    const bot = opts.telegram?.username ?? null;
    if (path === "/_cloud/chats" && method === "GET") {
      return json(200, { telegram: { bot, chats: control.chatsOf(owner.id).filter((c) => c.platform === "telegram") } });
    }
    if (path === "/_cloud/chats/telegram/code" && method === "POST") {
      if (!opts.telegram) return json(404, { error: "no Telegram bot on this server" });
      const code = control.createLinkCode(owner.id);
      return json(200, { code, minutes: LINK_MINUTES, bot, link: bot ? `https://t.me/${bot}?start=${code}` : null });
    }
    const m = /^\/_cloud\/chats\/telegram\/(-?\d{1,20})$/.exec(path);
    if (m && method === "DELETE") return json(control.unlinkChat("telegram", m[1]!, owner.id) ? 200 : 404, { ok: true });
    return json(404, { error: "not found" });
  }

  /** /_cloud/billing: the account's plan, a checkout, Paddle's page for managing it. */
  async function billingRoute(path: string, method: string, owner: User, json: (status: number, body: unknown) => Reply): Promise<Reply> {
    const b = opts.billing;
    const sub = control.subscriptionOf(owner.id);
    const account = control.userById(owner.id)!;
    if (path === "/_cloud/billing" && method === "GET") {
      return json(200, {
        available: !!b,
        paid: paying(sub?.status),
        status: sub?.status ?? null,
        periodEnd: sub?.periodEnd ?? null,
        cancelAt: sub?.cancelAt ?? null,
        aiDaily: account.aiDaily,
        aiUsedToday: control.aiUsedToday(owner.id),
        proAiDaily: b?.proAiDaily ?? 0,
      });
    }
    if (!b) return json(404, { error: "payments aren't set up on this server" });
    if (!limits.allow(`billing:${owner.id}`, 20)) return json(429, { error: "too many tries; wait a while" });
    try {
      if (path === "/_cloud/billing/checkout" && method === "POST") {
        if (paying(sub?.status)) return json(409, { error: "already subscribed" });
        let customer = control.customerOf(owner.id, "paddle");
        if (!customer) {
          customer = await b.paddle.customerFor(account.email);
          control.setCustomer(owner.id, "paddle", customer);
        }
        return json(200, { url: await b.paddle.checkout({ userId: owner.id, customerId: customer, payUrl: `${apex}/pay` }) });
      }
      if (path === "/_cloud/billing/portal" && method === "POST") {
        const customer = sub?.customerId || control.customerOf(owner.id, "paddle");
        if (!customer) return json(404, { error: "no subscription yet" });
        return json(200, { url: await b.paddle.portal(customer, sub?.subscriptionId ?? null) });
      }
    } catch (err) {
      console.error("[cloud] billing:", (err as Error).message);
      return json(502, { error: "the payment service didn't answer; try again" });
    }
    return json(404, { error: "not found" });
  }

  return async (req, res) => {
    const host = (req.headers.host ?? "").toLowerCase();
    const send = (r: Reply) => {
      if (res.headersSent) return;
      res.writeHead(r.status, { "content-type": r.type ?? "text/html; charset=utf-8", ...securityHeaders(r, formAction), ...r.headers, ...r.multiHeaders });
      res.end(r.body);
    };
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `${scheme}://${domain}`);
    } catch {
      return send(page(message("That address isn't valid."), 400));
    }
    const path = url.pathname;
    try {
      if (host === domain || host === `www.${domain}`) return send(await apexRoute(req, path, url));

      const label = host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : "";
      // Only a single label that could be a name; anything else is no address of ours.
      if (!/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/.test(label)) {
        return send(page(message("There's no driftnet at this address."), 404));
      }
      if (blockedInCloud(req.method ?? "GET", path)) {
        return send({ status: 403, type: "application/json; charset=utf-8", body: JSON.stringify({ error: "not available on driftnet cloud" }) });
      }

      const owner = control.userByHandle(label);
      const visitor = control.sessionUser(sessionOf(req));
      const isOwner = !!owner && visitor?.id === owner.id;
      // The catalogue never needs the cloud's cookie.
      delete req.headers.cookie;
      // The account's own cloud pages (linked chats): answered here, never by the catalogue, and only for its owner.
      if (isOwner && path.startsWith("/_cloud/")) return send(await cloudRoute(req, path, owner!));

      const mark: FrontMark = { label, owner: isOwner, origin: tenantUrl(label) };
      (req as IncomingMessage & { [FRONT]?: FrontMark })[FRONT] = mark;
      const busy = () => send({ status: 503, type: "application/json; charset=utf-8", body: JSON.stringify({ error: "busy, try again shortly" }), headers: { "retry-after": "5" } });
      if (!owner || !(isOwner || carriesCredential(req, path))) {
        // Same answers as a private catalogue gives a stranger, from a catalogue with nothing in it.
        req.headers.host = shell.host;
        return void (await shell.handle(req, res));
      }

      // A stranger's keyed requests at once, from one address: a few, so nobody can pin catalogues open with slow requests.
      // (Unkeyed ones go to the shell above, which holds nothing; the server's request timeout bounds those.)
      const ip = isOwner ? "" : addressKey(clientIp(req, env));
      if (ip) {
        const n = strangers.get(ip) ?? 0;
        if (n >= MAX_STRANGER_REQUESTS) return busy();
        strangers.set(ip, n + 1);
        res.once("close", () => {
          const left = (strangers.get(ip) ?? 1) - 1;
          if (left > 0) strangers.set(ip, left);
          else strangers.delete(ip);
        });
      }

      const secret = control.tenantSecret(owner.id)!;
      if (isOwner) req.headers.authorization = `Bearer ${secret}`;
      let tenant;
      try {
        tenant = pool.get(owner.id, secret, tenantUrl(owner.handle), owner.aiDaily > 0, Date.now(), !isOwner);
      } catch (err) {
        if (!(err instanceof PoolFull)) throw err;
        return busy();
      }
      // Counted until the handler is done AND the answer is sent or abandoned: a client that hangs up
      // mid-import must not let the pool close a catalogue its handler is still writing to.
      tenant.inflight++;
      const t = tenant;
      let left = 2;
      const release = () => {
        if (--left === 0) t.inflight--;
      };
      res.once("close", release);
      try {
        await withMediaScope(owner.id, () => t.handle(req, res));
      } finally {
        release();
      }
    } catch (err) {
      if (err instanceof BadRequest) return send(page(message("That request was too large or not valid."), 400));
      console.error("[cloud] %s %s%s:", req.method, host, path, err);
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

/** At most this many requests at once per address from anyone but the owner (catalogue or shell). */
const MAX_STRANGER_REQUESTS = 8;

/** The unit an address is counted in: one IPv4 address, or one IPv6 /64 (what a single home or server gets). */
export function addressKey(ip: string): string {
  if (!ip.includes(":") || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) return ip.replace(/^::ffff:/i, "");
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [],
    t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${full
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** A key, token, signed link or pairing code: only the catalogue itself can tell whether it is good. */
function carriesCredential(req: IncomingMessage, path: string): boolean {
  if (req.headers.authorization) return true;
  if (path === "/api/pair/claim") return true;
  // A connector registering, being approved and fetching its token: that catalogue's own OAuth state.
  if (path.startsWith("/oauth/")) return true;
  const query = (req.url ?? "").split("?")[1] ?? "";
  return /(?:^|&)(?:key|s)=/.test(query);
}

/** Per-key counters over a rolling hour; capped so a flood of keys can't grow memory without bound. */
class RateLimits {
  private readonly hits = new Map<string, number[]>();
  allow(key: string, max: number, now = Date.now(), windowMs = 3_600_000): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return false;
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

interface Page extends Reply {
  nonce: string;
}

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

const CSS =
  "body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#0f1115;color:#eef0f3}main{max-width:380px;margin:12vh auto;padding:0 20px}h1{font-size:28px;margin:0 0 24px}form{display:grid;gap:12px}input{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #2a2f3a;background:#151820;color:inherit}button{font:inherit;padding:10px;border:0;border-radius:8px;background:#7c8cff;color:#0b0d12;font-weight:600;cursor:pointer}.err{color:#ff8a8a}.dim{color:#8b93a1;font-size:14px}.social{display:grid;gap:10px}.alt{display:block;text-align:center;padding:10px;border-radius:8px;border:1px solid #2a2f3a;background:#151820;color:inherit;text-decoration:none;font-weight:600}.or{text-align:center;color:#8b93a1;font-size:14px;margin:16px 0}";

/**
 * Where to land after signing in, on the account's own catalogue: only its OAuth approval page (a
 * connector sent the visitor to sign in first). A path, never an address, so it can't lead elsewhere.
 */
export function safeNext(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 2000) return null;
  return /^\/oauth\/authorize\?[^\s\\#]*$/.test(raw) ? raw : null;
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function signInPage(v: { email?: string; handle?: string; error?: string; askHandle?: boolean; domain?: string; next?: string | null; social?: { id: string; name: string }[] } = {}): string {
  const handleField = v.askHandle
    ? `<input name="handle" placeholder="your-name" value="${esc(v.handle ?? "")}" autocomplete="off" required pattern="[a-z0-9-]{3,30}"><p class="dim">your-name.${esc((v.domain ?? "").replace(/:\d+$/, ""))}</p>`
    : `<input name="handle" placeholder="your-name (new accounts)" value="${esc(v.handle ?? "")}" autocomplete="off" pattern="[a-z0-9-]{3,30}">`;
  const q = v.next ? `?next=${encodeURIComponent(v.next)}` : "";
  const social = v.social?.length
    ? `<div class="social">${v.social.map((p) => `<a class="alt" href="/auth/${p.id}/start${esc(q)}">Continue with ${esc(p.name)}</a>`).join("")}</div><p class="or">or</p>`
    : "";
  return `<h1>driftnet</h1>${v.error ? `<p class="err">${esc(v.error)}</p>` : ""}${social}<form method="post" action="/login"><input type="email" name="email" placeholder="you@example.com" value="${esc(v.email ?? "")}" required autofocus>${handleField}${v.next ? `<input type="hidden" name="next" value="${esc(v.next)}">` : ""}<button>Email me a sign-in link</button></form>`;
}

function namePage(v: { code: string; email: string; domain: string; handle?: string; error?: string }): string {
  return `<h1>driftnet</h1>${v.error ? `<p class="err">${esc(v.error)}</p>` : ""}<p class="dim">${esc(v.email)}</p><form method="post" action="/auth/name"><input type="hidden" name="code" value="${esc(v.code)}"><input name="handle" placeholder="your-name" value="${esc(v.handle ?? "")}" autocomplete="off" required autofocus pattern="[a-z0-9-]{3,30}"><p class="dim">your-name.${esc(v.domain.replace(/:\d+$/, ""))}</p><button>Make my driftnet</button></form>`;
}

function confirmPage(code: string, other: { email: string; handle: string; signedIn: boolean } | null): string {
  const warn = other
    ? `<p>This link signs in to <b>${esc(other.handle)}</b> (${esc(other.email)}).</p><p class="dim">Only continue if that is your own email.${other.signedIn ? " You'll be signed out of the account you're in now." : ""}</p>`
    : "";
  return `<h1>driftnet</h1>${warn}<form method="post" action="/auth"><input type="hidden" name="code" value="${esc(code)}"><button>Sign in</button></form>`;
}

function signOutPage(): string {
  return `<h1>driftnet</h1><form method="post" action="/logout"><button>Sign out</button></form>`;
}

function message(text: string): string {
  return `<h1>driftnet</h1><p>${esc(text)}</p>`;
}
