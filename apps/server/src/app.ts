import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { cardSigOk, DATA_RESTORED, mediaSigOk, packSigOk, setMediaSecret, type Driftnet, type loadHomeEnv } from "@driftnet/core";
import { canRead, clientIp, foreignOrigin, hostAllowed, isAdmin, isLocal, isPassword, isTrustedLocal, queryKey, token, Tunnel, wrongCredential } from "./access.ts";
import { Settings } from "./settings.ts";
import type { ChatManager } from "./chats.ts";
import { BadRequest, readBody, readJson, type App, type Ctx, type Route } from "./route.ts";
import { routes as backup } from "./routes/backup.ts";
import { routes as digest } from "./routes/digest.ts";
import { routes as folders } from "./routes/folders.ts";
import { routes as importRoutes } from "./routes/import.ts";
import { routes as items } from "./routes/items.ts";
import { routes as notes } from "./routes/notes.ts";
import { routes as oauth } from "./routes/oauth.ts";
import { routes as packs } from "./routes/packs.ts";
import { routes as push } from "./routes/push.ts";
import { routes as settingsRoutes } from "./routes/settings.ts";
import { routes as system } from "./routes/system.ts";
import { beginRequest, finishRequest } from "./metrics.ts";

/**
 * Every route, in match order (first match wins, so specific patterns come before
 * catch-alls). A feature adds routes by exporting `routes: Route[]` from its own
 * file and listing it here; `access` is required, so a route cannot be added
 * without saying who may call it.
 */
export const routes: Route[] = [...system, ...oauth, ...folders, ...packs, ...items, ...importRoutes, ...notes, ...digest, ...push, ...settingsRoutes, ...backup];

const asset = (file: string, env: NodeJS.ProcessEnv = process.env) =>
  env.DRIFTNET_PUBLIC_DIR ? readFileSync(join(env.DRIFTNET_PUBLIC_DIR, file)) : readFileSync(new URL(`../public/${file}`, import.meta.url));

export interface AppOptions {
  dn: Driftnet;
  env: NodeJS.ProcessEnv;
  /** Defaults to one that treats every variable already in `env` as set by the environment. */
  settings?: Settings;
  tunnel?: Tunnel;
  plugins?: string[];
  envFile?: ReturnType<typeof loadHomeEnv>;
  /** Started by the caller; createApp only shows its status and syncs it when settings change. */
  chats?: ChatManager;
  /** Only used to tell the page and the tunnel which port this is; createApp never listens. */
  port?: number;
  /**
   * One of many catalogues in the cloud server. The picture-signing secret is process-wide, so the
   * cloud server sets it once for everyone instead of each catalogue overwriting the last one's.
   */
  hosted?: { signOut: string; signIn: string };
}

export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;

/**
 * What driftnet cloud's front door says about a request, set on the request object in-process (a
 * symbol, so no client can send it). owner: the front signed the owner in (their session); that
 * request is no password guess and is never throttled. label: the address asked for, so wrong
 * guesses are counted per address even where one catalogue answers many (the empty shell).
 */
export const FRONT = Symbol("driftnet.front");
export interface FrontMark {
  owner?: boolean;
  label?: string;
  /** The public address the visitor asked for: what OAuth metadata names, even when the shell answers. */
  origin?: string;
}
export const markOf = (req: IncomingMessage): FrontMark | undefined => (req as IncomingMessage & { [FRONT]?: FrontMark })[FRONT];

/** Builds the HTTP server and returns it: no listen, no chat bots, no process.exit. The caller starts it. */
export function createApp(opts: AppOptions): Server {
  return createServer(contained(createHandler(opts)));
}

/** An error a handler didn't expect ends that one connection, never the process. */
export function contained(handle: RequestHandler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) =>
    void handle(req, res).catch((err) => {
      console.error("[http] unexpected:", err);
      res.destroy();
    });
}

/** The request handler createApp serves; the cloud server calls one per catalogue. */
export function createHandler(opts: AppOptions): RequestHandler {
  const { dn, env } = opts;
  const port = opts.port ?? Number(env.PORT ?? 8787);
  // Signs picture paths so <img> works on a private catalogue (see publicMedia).
  if (!opts.hosted)
    setMediaSecret(
      dn.store.getState("media_secret") ??
        (() => {
          const s = randomBytes(32).toString("base64url");
          dn.store.setState("media_secret", s);
          return s;
        })(),
    );

  /**
   * Writes. Never for another website's page: with no password set everyone is
   * "admin", so without this check any page you visit could write into (and,
   * with open CORS, read) your catalogue.
   */
  const authorized = (req: IncomingMessage) => !foreignOrigin(req, env) && (isAdmin(req, env, dn.store) || isTrustedLocal(req, env));
  /** Authorized, and by the admin password (or this machine) rather than an agent token: a leaked token must not mint tokens or change settings. */
  const authorizedAsPassword = (req: IncomingMessage) => authorized(req) && (isPassword(req, env, dn.store) || isTrustedLocal(req, env));
  /** No password yet: only this machine itself, never something a tunnel or proxy forwarded. */
  const passwordOk = (req: IncomingMessage) => authorizedAsPassword(req) && (!!token(env) || isLocal(req));
  const settingsShape = (req: IncomingMessage) => {
    const host = req.headers.host ?? "";
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return false;
    return req.method === "GET" || /^application\/json\b/.test(req.headers["content-type"] ?? "");
  };

  function signedMedia(path: string, sig: string | null): boolean {
    const m = /^\/api\/media\/(\d+)\/(\d+)$/.exec(path);
    const ref = m ? dn.store.get(Number(m[1]))?.media?.[Number(m[2])] : undefined;
    return !!ref && mediaSigOk(Number(m![1]), Number(m![2]), ref.url, sig);
  }
  /** A pack's signed link opens that folder's pack only. */
  function signedPack(path: string, sig: string | null): boolean {
    const m = /^\/api\/folders\/([^/]+)\/pack$/.exec(path);
    return !!m && packSigOk(dn.store, decodeURIComponent(m[1]!), sig);
  }
  /** A card's signed link (what chat replies carry on a private catalogue) opens that card only. */
  function signedCard(path: string, sig: string | null): boolean {
    const m = /^\/api\/items\/(\d+)$/.exec(path);
    return !!m && cardSigOk(dn.store, Number(m[1]), sig);
  }
  const readOk = (req: IncomingMessage, path: string, url: URL) =>
    canRead(req, env, dn.store) ||
    isTrustedLocal(req, env) ||
    signedMedia(path, url.searchParams.get("s")) ||
    signedPack(path, url.searchParams.get("s")) ||
    signedCard(path, url.searchParams.get("s"));

  /**
   * Guessing passwords: after 20 refused attempts that carried a wrong password or key,
   * the same address waits 15 minutes.
   */
  const misses = new Map<string, { n: number; since: number }>();
  const triedCredentials = (req: IncomingMessage) => !markOf(req)?.owner && (!!req.headers.authorization || queryKey(req) !== null);
  const guessKey = (req: IncomingMessage) => {
    const label = markOf(req)?.label;
    return label ? `${label}|${clientIp(req, env)}` : clientIp(req, env);
  };
  const throttled = (req: IncomingMessage): boolean => {
    if (markOf(req)?.owner) return false;
    const key = guessKey(req);
    const m = misses.get(key);
    if (!m) return false;
    if (Date.now() - m.since > 15 * 60_000) {
      misses.delete(key);
      return false;
    }
    return m.n >= 20;
  };
  const miss = (req: IncomingMessage) => {
    if (markOf(req)?.owner) return;
    const ip = guessKey(req);
    const m = misses.get(ip) ?? { n: 0, since: Date.now() };
    m.n++;
    misses.set(ip, m);
    if (misses.size > 1000) {
      const now = Date.now();
      for (const [k, v] of misses) if (now - v.since > 15 * 60_000) misses.delete(k);
      // Still too many live addresses: drop the oldest, so a flood can't grow memory without bound.
      for (const k of misses.keys()) {
        if (misses.size <= 10_000) break;
        misses.delete(k);
      }
    }
  };

  function send(res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8", headers: Record<string, string> = {}) {
    const req = res.req;
    // Only a wrong one is a guess: a valid token that may not do this gets its answer, not a wait.
    if ((status === 401 || status === 403) && req && triedCredentials(req) && wrongCredential(req, env, dn.store)) miss(req);
    // No CORS headers: the page is same-origin, and agents, the extension and chat platforms aren't browsers' pages.
    res.writeHead(status, { "content-type": type, ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  }

  const app: App = {
    dn,
    env,
    port,
    hosted: opts.hosted,
    settings: opts.settings ?? new Settings(env, new Set(Object.keys(env).filter((k) => env[k] !== undefined))),
    tunnel: opts.tunnel ?? new Tunnel(port),
    plugins: opts.plugins ?? [],
    envFile: opts.envFile,
    chats: opts.chats,
    // A visitor who isn't signed in can't ask /api/ui; the page reads the sign-in address from here instead.
    indexHtml: hostedPage(asset("index.html", env).toString("utf8"), opts.hosted),
    /** Icons are public even in private mode: the browser asks for them before any token. */
    assets: {
      "/favicon.svg": [asset("favicon.svg", env), "image/svg+xml"],
      "/apple-touch-icon.png": [asset("apple-touch-icon.png", env), "image/png"],
      "/icon-512.png": [asset("icon-512.png", env), "image/png"],
      "/qr.js": [asset("qr.js", env), "text/javascript; charset=utf-8"],
      "/family-safety.js": [asset("family-safety.js", env), "text/javascript; charset=utf-8"],
      "/sw.js": [asset("sw.js", env), "text/javascript; charset=utf-8"],
      "/save-to-driftnet.shortcut": [asset("save-to-driftnet.shortcut", env), "application/octet-stream"],
      "/manifest.webmanifest": [asset("manifest.webmanifest", env), "application/manifest+json"],
      "/locales/zh-TW.js": [asset("locales/zh-TW.js", env), "text/javascript; charset=utf-8"],
      "/locales/zh-CN.js": [asset("locales/zh-CN.js", env), "text/javascript; charset=utf-8"],
      "/locales/ja.js": [asset("locales/ja.js", env), "text/javascript; charset=utf-8"],
      "/locales/ko.js": [asset("locales/ko.js", env), "text/javascript; charset=utf-8"],
      "/locales/es.js": [asset("locales/es.js", env), "text/javascript; charset=utf-8"],
    },
    authorized,
    settingsShape,
    throttled,
    miss,
  };

  return async (req, res) => {
    const endRequest = beginRequest();
    res.once("finish", () => {
      finishRequest(res.statusCode, typeof res.getHeader("content-length") === "number" ? Number(res.getHeader("content-length")) : 0);
      endRequest();
    });
    res.once("close", endRequest);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      return send(res, 400, { error: "bad address" });
    }
    const path = url.pathname;
    // Also when the work is done: it may have taken a while.
    const reply: Ctx["send"] = (status, body, type, headers) => (dn.store.replaced ? send(res, 503, { error: DATA_RESTORED }) : send(res, status, body, type, headers));
    if (dn.store.replaced) return send(res, 503, { error: DATA_RESTORED });
    try {
      const method = req.method ?? "GET";
      let route: Route | undefined;
      let m: RegExpExecArray | null = null;
      for (const r of routes) {
        if (!methodMatches(r, method)) continue;
        m = typeof r.pattern === "string" ? (r.pattern === path ? ([path] as RegExpExecArray) : null) : r.pattern.exec(path);
        if (m) {
          route = r;
          break;
        }
      }
      // A signed chat webhook arrives under whatever address its platform was given; its signature is the guard.
      const signedWebhook = route?.access === "public" && path.startsWith("/webhooks/");
      if (!signedWebhook) {
        if (triedCredentials(req) && throttled(req)) return send(res, 429, { error: "too many wrong passwords; try again in 15 minutes" });
        if (!hostAllowed(req, env, dn.store)) {
          if (triedCredentials(req)) miss(req);
          return send(res, 421, { error: "unknown host; set DRIFTNET_PUBLIC_URL (or add it to DRIFTNET_ALLOWED_HOSTS) to use this address" });
        }
      }
      const run = () => route!.handler({ req, res, url, path, m: m!, app, send: reply, json: () => readJson(req), body: (limit) => readBody(req, limit) } as Ctx);
      // The page and its icons: before the throttle and the read gate.
      if (route?.early) return await run();
      // OAuth discovery probes when OAuth is off (or unknown .well-known paths): plain 404 instead of 401.
      if (!route && path.startsWith("/.well-known/")) return send(res, 404, { error: "not found" });
      if (triedCredentials(req) && throttled(req)) return send(res, 429, { error: "too many wrong passwords; try again in 15 minutes" });
      // Reads: every GET (even of a path with no route) except a public route, and any non-GET route declared "read".
      if (route?.access !== "public" && (method === "GET" || route?.access === "read") && !readOk(req, path, url)) return send(res, 401, { error: "unauthorized" });
      if (!route) return send(res, 404, { error: "not found" });
      if (route.access === "write" && !authorized(req)) return send(res, 401, { error: route.denied ?? "unauthorized" });
      if (route.access === "password" && !passwordOk(req)) return send(res, 403, { error: token(env) ? "unauthorized" : (route.noPasswordHint ?? "unauthorized") });
      await run();
    } catch (err) {
      if (err instanceof BadRequest) {
        if (!res.headersSent) send(res, 400, { error: err.message });
        return;
      }
      // A path with a broken percent sign ("%E0"): the address is wrong, not the server.
      if (err instanceof URIError) {
        if (!res.headersSent) send(res, 400, { error: "bad address" });
        return;
      }
      // The path is the visitor's: passed as an argument, so a "%c" in it can't swallow the error.
      console.error("[http] %s %s:", req.method, path, err);
      if (!res.headersSent) reply(500, { error: "internal error" });
    }
  };
}

function hostedPage(html: string, hosted: AppOptions["hosted"]): string {
  if (!hosted) return html;
  const attr = hosted.signIn.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]!);
  return html.replace("<head>", `<head>\n<meta name="driftnet-sign-in" content="${attr}">`);
}

function methodMatches(r: Route, method: string): boolean {
  const want = r.method;
  if (want === "*") return true;
  if (want === "NON_GET") return method !== "GET";
  return Array.isArray(want) ? want.includes(method as never) : want === method;
}
