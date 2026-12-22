import { clientIp, same, token } from "../access.ts";
import { markOf } from "../app.ts";
import { CONSENT_HEADERS, oauthEnabled, oauthOrigin, OAuthState, renderSignInFirstHtml } from "../oauth.ts";
import type { Route } from "../route.ts";

/**
 * One OAuth state per catalogue (short-lived requests and codes; issued tokens live in its SQLite).
 * Keyed by store, so on a server with several catalogues (driftnet cloud) a code approved on one
 * can never be exchanged on another.
 */
const states = new WeakMap<object, OAuthState>();
const stateOf = (store: object): OAuthState => {
  let s = states.get(store);
  if (!s) states.set(store, (s = new OAuthState()));
  return s;
};

const reqOrigin = (url: URL, headers: Record<string, string | string[] | undefined>) => {
  const proto = headers["x-forwarded-proto"] === "https" || url.protocol === "https:" ? "https" : "http";
  const host = (Array.isArray(headers.host) ? headers.host[0] : headers.host) ?? url.host;
  return `${proto}://${host}`;
};

export const routes: Route[] = [
  // RFC 9728: Protected Resource Metadata
  {
    method: "GET",
    pattern: /^\/\.well-known\/oauth-protected-resource(?:\/mcp)?$/,
    example: "/.well-known/oauth-protected-resource",
    access: "public",
    handler: ({ req, url, send, app: { env, dn } }) => {
      if (!oauthEnabled(env)) return send(404, { error: "not found" });
      const origin = oauthOrigin(env, reqOrigin(url, req.headers), markOf(req)?.origin);
      return send(200, stateOf(dn.store).protectedResourceMetadata(origin), "application/json; charset=utf-8", { "cache-control": "no-store" });
    },
  },
  // RFC 8414: Authorization Server Metadata
  {
    method: "GET",
    pattern: "/.well-known/oauth-authorization-server",
    access: "public",
    handler: ({ req, url, send, app: { env, dn } }) => {
      if (!oauthEnabled(env)) return send(404, { error: "not found" });
      const origin = oauthOrigin(env, reqOrigin(url, req.headers), markOf(req)?.origin);
      return send(200, stateOf(dn.store).authorizationServerMetadata(origin), "application/json; charset=utf-8", { "cache-control": "no-store" });
    },
  },
  // RFC 7591: Dynamic Client Registration
  {
    method: "POST",
    pattern: "/oauth/register",
    access: "public",
    handler: async ({ req, send, json, app: { env, dn } }) => {
      if (!oauthEnabled(env)) return send(404, { error: "not found" });
      // Nameless endpoint: a few registrations an hour per address is plenty for a real connector.
      if (!stateOf(dn.store).allow("register", clientIp(req, env), 20, 3_600_000)) return send(429, { error: "too_many_requests" });
      const r = stateOf(dn.store).registerClient(dn.store, await json<unknown>());
      if (!r.ok) return send(400, { error: "invalid_client_metadata", error_description: r.error });
      return send(
        201,
        {
          client_id: r.client.client_id,
          client_name: r.client.client_name,
          redirect_uris: r.client.redirect_uris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        "application/json; charset=utf-8",
        { "cache-control": "no-store" },
      );
    },
  },
  // OAuth 2.1 Authorization Endpoint (consent screen + POST approval)
  {
    method: ["GET", "POST"],
    pattern: "/oauth/authorize",
    access: "public",
    handler: async ({ req, res, url, send, body, app }) => {
      if (!oauthEnabled(app.env)) return send(404, { error: "not found" });
      if (req.method === "GET") {
        if (!stateOf(app.dn.store).allow("authorize", clientIp(req, app.env), 30)) return send(429, { error: "too_many_requests" });
        // driftnet cloud: only the signed-in owner approves; anyone else is sent to sign in and brought back here.
        const owner = app.hosted ? markOf(req)?.owner === true : undefined;
        if (app.hosted && !owner) {
          const back = `${app.hosted.signIn}?next=${encodeURIComponent(url.pathname + url.search)}`;
          return send(200, renderSignInFirstHtml(back), "text/html; charset=utf-8", CONSENT_HEADERS);
        }
        const asked = markOf(req)?.origin;
        const r = await stateOf(app.dn.store).startAuthorize(
          app.dn.store,
          url.searchParams,
          oauthOrigin(app.env, reqOrigin(url, req.headers), asked),
          app.env,
          Date.now(),
          app.hosted ? new URL(asked ?? oauthOrigin(app.env, reqOrigin(url, req.headers))).host : undefined,
        );
        if (!r.ok) return send(400, { error: "invalid_request", error_description: r.error });
        return send(200, r.html, "text/html; charset=utf-8", CONSENT_HEADERS);
      }
      if (app.throttled(req)) return send(429, { error: "too many wrong passwords; try again in 15 minutes" });
      const form = new URLSearchParams(await body(16_384));
      let ok: boolean;
      if (app.hosted) {
        // The owner's session, and a post from this very page: a sibling subdomain is same-site, so the
        // cookie alone would let another account's page approve its own client on this catalogue.
        const own = markOf(req)?.origin ?? oauthOrigin(app.env, reqOrigin(url, req.headers));
        ok = markOf(req)?.owner === true && req.headers.origin === own;
      } else {
        ok = same(form.get("password") ?? "", token(app.env));
      }
      const r = stateOf(app.dn.store).approveAuthorize(form, ok);
      if (!r.ok) {
        if (r.status === 401) app.miss(req);
        return send(r.status, { error: r.error });
      }
      res.writeHead(302, { location: r.redirect, "cache-control": "no-store" });
      return res.end();
    },
  },
  // OAuth 2.1 Token Endpoint (PKCE S256 verification -> AgentToken)
  {
    method: "POST",
    pattern: "/oauth/token",
    access: "public",
    handler: async ({ req, send, body, app: { dn, env } }) => {
      if (!oauthEnabled(env)) return send(404, { error: "not found" });
      const raw = await body(16_384);
      const ct = req.headers["content-type"] ?? "";
      let params: Record<string, unknown>;
      if (/^application\/json\b/i.test(ct)) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
          params = parsed as Record<string, unknown>;
        } catch {
          return send(400, { error: "invalid_request", error_description: "malformed JSON" });
        }
      } else {
        params = Object.fromEntries(new URLSearchParams(raw).entries());
      }
      const r = stateOf(dn.store).exchangeCode(dn.store, params);
      if (!r.ok) return send(400, { error: r.error, error_description: r.description }, "application/json; charset=utf-8", { "cache-control": "no-store" });
      return send(200, r.body, "application/json; charset=utf-8", { "cache-control": "no-store", pragma: "no-cache" });
    },
  },
];
