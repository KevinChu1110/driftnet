import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { cardLink, cardSig, hashToken, type CardLinker, type Store } from "@driftnet/core";
import { sessionOk } from "./sessions.ts";

/**
 * Who may do what. Two keys, both read from the environment on every request
 * so the settings page can change them without a restart:
 *
 *   DRIFTNET_TOKEN     the admin password: writes, settings, MCP with every tool.
 *   DRIFTNET_READ_KEY  a read-only share key. Safe to paste into a URL for an AI
 *                      that can only fetch links (…/llms.txt?key=…): if it leaks,
 *                      someone can read the catalogue, nothing more, and a new
 *                      one is a click away.
 *
 * Agents can also carry their own named tokens (see Store.createAgentToken): a
 * write token counts as admin for everything except settings, a read token as
 * the read-only key. Revoking one cuts that agent off and nothing else, and they
 * survive a change of the admin password. Pass the store to the functions below
 * to honour them; without it only the two keys count.
 *
 * DRIFTNET_ACCESS=private makes reads need either key or a token; public leaves reads open.
 *
 * The page never keeps the password: it swaps it for a browser session (sessions.ts),
 * which counts as the password until it expires, is signed out or the password changes.
 *
 * DRIFTNET_LOCAL_TRUST=off stops this machine from counting as the owner: every caller,
 * local or not, then needs the password, a session or a token (a computer other people use).
 */
export const token = (env: NodeJS.ProcessEnv) => env.DRIFTNET_TOKEN || undefined;
export const readKey = (env: NodeJS.ProcessEnv) => env.DRIFTNET_READ_KEY || undefined;
/** A choice as the startup check reads it (config.ts): "Private" or " private " must not pass there and mean public here. */
const choice = (value: string | undefined) => (value ?? "").trim().toLowerCase();
export const isPrivate = (env: NodeJS.ProcessEnv) => choice(env.DRIFTNET_ACCESS) === "private";
export const localTrust = (env: NodeJS.ProcessEnv) => choice(env.DRIFTNET_LOCAL_TRUST) !== "off";
/** driftnet's extension on the Chrome Web Store: the only one trusted without a password unless DRIFTNET_EXTENSION_ID says otherwise. */
export const STORE_EXTENSION_ID = "inmlinbodfopmanbllkkjcgheelacddm";
/** DRIFTNET_EXTENSION_ID: one id, or "any" for every extension on this machine (an unpacked build has its own id). */
const extensionPin = (env: NodeJS.ProcessEnv) => (env.DRIFTNET_EXTENSION_ID ?? "").trim();

export function same(given: string | null | undefined, want: string | undefined): boolean {
  if (!given || !want) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

const bearer = (req: IncomingMessage) => (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim() || null;
/** The admin password itself, or a browser session made with it. */
const passwordOrSession = (req: IncomingMessage, t: string, store: Store | undefined) => same(bearer(req), t) || sessionOk(bearer(req), t, store);
/** The ?key= of a link, however it is spelled ("?k%65y=" is one too); null without one. */
export const queryKey = (req: IncomingMessage) => new URL(req.url ?? "/", "http://x").searchParams.get("key");

type Agent = { id: string; name: string; scope: "read" | "write" };
/** One lookup per request, including "none": a request asks who it is three or four times. */
const agents = new WeakMap<IncomingMessage, Agent | null>();

/**
 * The agent token in the Authorization header, if it is active. Only a header,
 * never a URL. The lookup is by sha256 of the given value, a fixed-length digest
 * of a random token, so there is nothing to time. Marks the token as used, once
 * per request: the answer is remembered for the rest of it.
 */
export function agentOf(req: IncomingMessage, store: Store | undefined): Agent | null {
  const cached = agents.get(req);
  if (cached !== undefined) return cached;
  const given = bearer(req);
  if (!store || !given) return null;
  const found = store.findAgentToken(hashToken(given));
  if (found) store.touchAgentToken(found.id);
  agents.set(req, found);
  return found;
}

/**
 * Who to write in the audit columns: "agent:<token id>", or "admin" for the
 * password or this machine when no password is set. Undefined for a caller
 * the write routes would refuse anyway.
 */
export function actorOf(req: IncomingMessage, env: NodeJS.ProcessEnv, store: Store | undefined): string | undefined {
  const a = agentOf(req, store);
  if (a) return `agent:${a.id}`;
  return isPassword(req, env, store) || trustedWithoutPassword(req, env) ? "admin" : undefined;
}

/**
 * No password set: this machine's own page, CLI and scripts, plus driftnet's extension.
 * Any extension can send a chrome-extension:// origin, so without a password only the
 * Web Store build (or the id / "any" in DRIFTNET_EXTENSION_ID) is believed.
 */
function trustedWithoutPassword(req: IncomingMessage, env: NodeJS.ProcessEnv): boolean {
  if (isTrustedLocal(req, env)) return true;
  const origin = req.headers.origin;
  if (!localTrust(env) || !isLocal(req) || !origin?.startsWith("chrome-extension://")) return false;
  const pin = extensionPin(env);
  return pin === "any" || origin === `chrome-extension://${pin || STORE_EXTENSION_ID}`;
}

/** Writes and everything else that changes state. Without a password, only this machine may administer. */
export function isAdmin(req: IncomingMessage, env: NodeJS.ProcessEnv, store?: Store): boolean {
  const t = token(env);
  return (t ? passwordOrSession(req, t, store) : trustedWithoutPassword(req, env)) || agentOf(req, store)?.scope === "write";
}

/** The admin password or a browser session (or no password at all), not an agent token: settings and token management. */
export function isPassword(req: IncomingMessage, env: NodeJS.ProcessEnv, store?: Store): boolean {
  const t = token(env);
  return t ? passwordOrSession(req, t, store) : trustedWithoutPassword(req, env);
}

/** The password typed just now, never a session: what a new session or a backup with secrets asks for. */
export function isPasswordItself(req: IncomingMessage, env: NodeJS.ProcessEnv): boolean {
  return same(bearer(req), token(env));
}

/**
 * Reads. Accepts the admin password as a header, or the read-only key as a
 * header or as ?key=. The admin password is never accepted in a URL, where it
 * would end up in history, logs and chat transcripts.
 */
export function canRead(req: IncomingMessage, env: NodeJS.ProcessEnv, store?: Store): boolean {
  if (!isPrivate(env) || isAdmin(req, env, store)) return true;
  const k = readKey(env);
  return same(bearer(req), k) || same(queryKey(req), k) || !!agentOf(req, store);
}

/** A read-only caller: has the share key or a read token, not the admin password or a write token. */
export function readOnly(req: IncomingMessage, env: NodeJS.ProcessEnv, store?: Store): boolean {
  return !isAdmin(req, env, store);
}

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const hostOf = (url: string | undefined): string | undefined => {
  try {
    return url ? new URL(url).host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
};

/**
 * DNS rebinding guard. A web page could point its own domain at 127.0.0.1:8787; the
 * browser then treats driftnet as that page's own origin and lets it read the
 * catalogue (reads are open in public mode, password or not) or, with no password,
 * write to it. So the Host header must name this machine, the public or tunnel
 * address, or a host in DRIFTNET_ALLOWED_HOSTS. A request that carries a *valid*
 * password, read key or agent token cannot have come from a rebinding page, so a
 * proxy under a name not listed here still serves whoever logs in.
 */
export function hostAllowed(req: IncomingMessage, env: NodeJS.ProcessEnv, store?: Store): boolean {
  const host = (req.headers.host ?? "").toLowerCase();
  if (LOOPBACK_HOST.test(host)) return true;
  const allowed = [hostOf(env.DRIFTNET_PUBLIC_URL), hostOf(env.DRIFTNET_TUNNEL_URL), ...(env.DRIFTNET_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase())];
  if (host && allowed.includes(host)) return true;
  const t = token(env);
  const k = readKey(env);
  const b = bearer(req);
  return same(b, t) || sessionOk(b, t, store) || same(b, k) || same(queryKey(req), k) || !!agentOf(req, store);
}

/**
 * Does the request carry a password, key or token that is wrong: a guess? Every one it carries has to be right, so a
 * valid one beside it hides nothing. A right one that may not do this is no guess. The password in a URL is never right
 * (see canRead); X-Driftnet-Confirm is the password typed again (routes/backup.ts).
 */
export function wrongCredential(req: IncomingMessage, env: NodeJS.ProcessEnv, store: Store): boolean {
  const t = token(env);
  const k = readKey(env);
  const b = bearer(req);
  const confirm = req.headers["x-driftnet-confirm"];
  return (
    (!!req.headers.authorization && !(same(b, t) || sessionOk(b, t, store) || same(b, k) || agentOf(req, store))) ||
    (queryKey(req) !== null && !same(queryKey(req), k)) ||
    (confirm !== undefined && !same(String(confirm), t))
  );
}

/**
 * The address to count wrong passwords against: the socket peer, unless that is
 * a local proxy or tunnel, which says who it forwarded in the last (the proxy's
 * own) x-forwarded-for entry. cf-connecting-ip is believed only when Cloudflare
 * is known to be in front (a tunnel driftnet started, or DRIFTNET_TRUST_PROXY=cloudflare):
 * behind nginx or Caddy a client could send that header itself and dodge the count.
 * DRIFTNET_TRUST_PROXY=none counts the socket peer only.
 */
export function clientIp(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const peer = req.socket.remoteAddress ?? "?";
  if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") return peer;
  const mode = choice(env.DRIFTNET_TRUST_PROXY);
  if (mode === "none") return peer;
  const header = (name: string) => {
    const v = req.headers[name];
    return (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
  };
  const cloudflare = mode === "cloudflare" || !!env.DRIFTNET_TUNNEL_URL;
  return (cloudflare ? header("cf-connecting-ip") : undefined) ?? header("x-forwarded-for")?.split(",").pop()?.trim() ?? peer;
}

/**
 * This very machine, not something forwarded to it: a loopback socket, a
 * loopback Host (which also stops DNS rebinding) and no proxy headers. A tunnel
 * such as cloudflared connects from 127.0.0.1 too, but marks what it forwards.
 */
export function isLocal(req: IncomingMessage): boolean {
  const ip = req.socket.remoteAddress ?? "";
  const loopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  const host = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host ?? "");
  const forwarded = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "cf-ray"].some((h) => req.headers[h] !== undefined);
  return loopback && host && !forwarded;
}

/**
 * This machine acting on purpose: local (see isLocal) and not a request another
 * website's page made the browser send (a foreign Origin). Whoever can use this
 * machine can already read ~/.driftnet/.env, so it may set or reset the admin
 * password without knowing the old one — the way out when it is forgotten.
 */
export function isTrustedLocal(req: IncomingMessage, env: NodeJS.ProcessEnv): boolean {
  if (!localTrust(env) || !isLocal(req)) return false;
  const origin = req.headers.origin;
  const host = req.headers.host ?? "";
  return !origin || origin === `http://${host}` || origin === `https://${host}`;
}

/** Sharing metadata belongs to the owner, not to named agent tokens or public readers. */
export function isShareOwner(req: IncomingMessage, env: NodeJS.ProcessEnv, store: Store): boolean {
  if (agentOf(req, store) || same(bearer(req), readKey(env)) || same(queryKey(req), readKey(env))) return false;
  return (Boolean(token(env)) && isPassword(req, env, store)) || isTrustedLocal(req, env);
}

/**
 * A request another website's page made the browser send. Browsers always add
 * Origin to cross-site POSTs; the page itself sends its own origin, the Chrome
 * extension sends chrome-extension://…, and curl, MCP clients and chat
 * platforms send none.
 */
export function foreignOrigin(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  const origin = req.headers.origin;
  // Any Chrome extension can send chrome-extension://…, not only driftnet's. DRIFTNET_EXTENSION_ID pins it to one.
  const pinned = extensionPin(env);
  if (origin?.startsWith("chrome-extension://")) return !!pinned && pinned !== "any" && origin !== `chrome-extension://${pinned}`;
  if (!origin) return false;
  const host = req.headers.host ?? "";
  return origin !== `http://${host}` && origin !== `https://${host}`;
}

/**
 * Stricter origin check for sensitive admin routes (settings, agent tokens, pairing):
 * no Origin (CLI/curl) or exact same-origin page only — never another website or any
 * third-party browser extension.
 */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host ?? "";
  return origin === `http://${host}` || origin === `https://${host}`;
}

/** What the page may offer: admin (change things), reader (look only), none (asks for a key). */
export function role(req: IncomingMessage, env: NodeJS.ProcessEnv, store?: Store): "admin" | "reader" | "none" {
  if (isTrustedLocal(req, env) || isAdmin(req, env, store)) return "admin";
  return canRead(req, env, store) ? "reader" : "none";
}

/** The public address links to cards start from (the tunnel while one runs), without any key. */
export function shareBase(env: NodeJS.ProcessEnv): string | undefined {
  return (env.DRIFTNET_TUNNEL_URL || env.DRIFTNET_PUBLIC_URL)?.replace(/\/$/, "") || undefined;
}

/**
 * Where links to cards point. On a public catalogue the plain address; on a private
 * one each card's link carries its own signature (`/?card=<id>&s=…`), which opens
 * that card and nothing else. The share key never goes into a chat: a group is
 * strangers, and a key in a message is a key for the whole catalogue, for good.
 */
export function shareLinks(env: NodeJS.ProcessEnv, store: Store): string | CardLinker | undefined {
  const base = shareBase(env);
  if (!base) return undefined;
  return isPrivate(env) ? (id) => cardLink(base, id, cardSig(store, id)) : base;
}

/** 32 random characters, URL-safe. */
export const newKey = () => randomBytes(24).toString("base64url");

/** Rough password strength, for the warning on the settings page. */
export function strength(password: string): "weak" | "ok" | "strong" {
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^\w]/].filter((r) => r.test(password)).length;
  if (password.length >= 16 && kinds >= 2) return "strong";
  if (password.length >= 12 && kinds >= 3) return "strong";
  if (password.length >= 10 && kinds >= 2) return "ok";
  return "weak";
}

/**
 * A public https URL for this machine through a Cloudflare quick tunnel
 * (cloudflared, no account). driftnet never downloads it: if cloudflared is not
 * installed, the page says how. The URL changes every time the tunnel starts.
 */
export class Tunnel {
  private child: ChildProcess | null = null;
  url: string | null = null;
  error: string | null = null;

  constructor(
    private readonly port: number,
    private readonly bin = process.env.DRIFTNET_CLOUDFLARED || "cloudflared",
  ) {}

  available(): boolean {
    try {
      return spawnSync(this.bin, ["--version"], { stdio: "ignore", timeout: 5000 }).status === 0;
    } catch {
      return false;
    }
  }

  get running(): boolean {
    return this.child !== null;
  }

  start(timeoutMs = 30_000): Promise<string> {
    if (this.url && this.child) return Promise.resolve(this.url);
    this.error = null;
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${this.port}`], { stdio: ["ignore", "pipe", "pipe"] });
      this.child = child;
      const timer = setTimeout(() => fail(new Error("cloudflared did not report a URL in time")), timeoutMs);
      const fail = (err: Error) => {
        clearTimeout(timer);
        this.error = err.message;
        this.stop();
        reject(err);
      };
      const scan = (chunk: Buffer) => {
        const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(chunk.toString());
        if (m && !this.url) {
          clearTimeout(timer);
          this.url = m[0];
          resolve(m[0]);
        }
      };
      child.stdout?.on("data", scan);
      child.stderr?.on("data", scan);
      child.on("error", (err) => fail(err));
      child.on("exit", (code) => {
        if (this.child === child) {
          this.child = null;
          this.url = null;
          if (code) this.error = `cloudflared exited with code ${code}`;
        }
        clearTimeout(timer);
      });
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.url = null;
    child?.kill();
  }
}
