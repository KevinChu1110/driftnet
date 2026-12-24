import { markOf } from "../app.ts";
import { randomBytes } from "node:crypto";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LOCALES, resolveLocale, type Locale } from "@driftnet/core";
import { actorOf, canRead, isLocal, isShareOwner, localTrust, role, shareBase, shareLinks, token } from "../access.ts";
import { handleChatText } from "../adapters/handle.ts";
import { handleLine } from "../adapters/line.ts";
import { handleSlack } from "../adapters/slack.ts";
import { collect, toMarkdown, toVault, zip } from "../export.ts";
import { atomFeed, llmsTxt, openApi } from "../feeds.ts";
import { createMcpServer } from "../mcp.ts";
import { oauthEnabled, oauthOrigin } from "../oauth.ts";
import { updateNotice } from "../update.ts";
import { BadRequest, type Route } from "../route.ts";
import { buildToolkit } from "../toolkit.ts";
import { snapshotMetrics } from "../metrics.ts";

const pageHeaders = (nonce: string) => ({
  "content-security-policy": `default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  vary: "accept-encoding",
});

/** The page, its icons, the machine-readable descriptions, export, chat webhooks and MCP. */
export const routes: Route[] = [
  {
    method: "POST",
    pattern: "/api/toolkit",
    access: "write",
    handler: async ({ json, send, app: { dn, env } }) => {
      const body = await json<{ task?: unknown }>();
      const task = typeof body.task === "string" ? body.task.trim() : "";
      if (!task || task.length > 500) throw new BadRequest("task must be 1–500 characters");
      if (!dn.llm) return send(409, { error: "needs an AI model (Settings → AI)" });
      try {
        return send(200, await buildToolkit(dn, task, env.DRIFTNET_LANGUAGE || "English"));
      } catch (err) {
        console.warn("[driftnet] toolkit:", err);
        return send(502, { error: "could not build a toolkit" });
      }
    },
  },
  {
    method: "GET",
    pattern: "/api/health",
    access: "public",
    early: true,
    handler: ({ send }) => send(200, { state: "ok", ...snapshotMetrics() }),
  },
  {
    method: "GET",
    pattern: "/api/metrics",
    access: "read",
    handler: ({ send }) => send(200, snapshotMetrics()),
  },
  // The page itself holds no data; in private mode it asks for the token.
  {
    method: "GET",
    pattern: "/",
    access: "public",
    early: true,
    handler: ({ req, res, send, app }) => {
      const nonce = randomBytes(16).toString("base64");
      const html = app.indexHtml.replace("<script>", `<script nonce="${nonce}">`);
      const headers = pageHeaders(nonce);
      const ae = String(req.headers["accept-encoding"] ?? "");
      if (/\bbr\b/i.test(ae)) {
        const compressed = brotliCompressSync(Buffer.from(html), {
          params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
        });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers, "content-encoding": "br" });
        return res.end(compressed);
      }
      if (/\bgzip\b/i.test(ae)) {
        const compressed = gzipSync(Buffer.from(html), { level: 6 });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers, "content-encoding": "gzip" });
        return res.end(compressed);
      }
      return send(200, html, "text/html; charset=utf-8", headers);
    },
  },
  // Icons are public even in private mode: the browser asks for them before any token.
  {
    method: "GET",
    pattern: /^\/(favicon\.svg|apple-touch-icon\.png|icon-512\.png|qr\.js|family-safety\.js|sw\.js|save-to-driftnet\.shortcut|manifest\.webmanifest|locales\/(zh-TW|zh-CN|ja|ko|es)\.js)$/,
    example: "/favicon.svg",
    access: "public",
    early: true,
    handler: ({ res, path, app }) => {
      const asset = app.assets[path]!;
      // The service worker is checked for updates on every visit: a day's cache would keep an old one running.
      res.writeHead(200, {
        "content-type": asset[1],
        "cache-control": path === "/sw.js" ? "no-cache" : "public, max-age=86400",
        // Saved as a file: tapping it opens Shortcuts.
        ...(path.endsWith(".shortcut") ? { "content-disposition": 'attachment; filename="Save to driftnet.shortcut"' } : {}),
      });
      return res.end(asset[0]);
    },
  },
  { method: "GET", pattern: "/llms.txt", access: "read", handler: ({ send, app }) => send(200, llmsTxt(app.dn), "text/plain; charset=utf-8") },
  {
    method: "GET",
    pattern: "/feed.xml",
    access: "read",
    handler: ({ url, send, app: { dn, env } }) => {
      const folder = url.searchParams.get("folder") || undefined;
      if (folder && !dn.store.folders().some((f) => f.id === folder)) return send(404, { error: "no such folder" });
      const base = shareBase(env);
      // Cards link to the page (each signed for itself when private, so a phone opens them without the key), or to the tool itself.
      const pageBase = shareLinks(env, dn.store);
      const self = `${base ?? `${url.protocol}//${url.host}`}/feed.xml${folder ? `?folder=${encodeURIComponent(folder)}` : ""}`;
      return send(200, atomFeed(dn, { self, pageBase, folder }), "application/atom+xml; charset=utf-8");
    },
  },
  {
    method: "GET",
    pattern: "/openapi.json",
    access: "read",
    handler: ({ url, send, app: { env } }) => send(200, openApi(env.DRIFTNET_TUNNEL_URL || env.DRIFTNET_PUBLIC_URL || `${url.protocol}//${url.host}`)),
  },
  { method: "GET", pattern: "/api/categories", access: "read", handler: ({ send, app }) => send(200, app.dn.categories) },
  {
    method: "GET",
    pattern: "/api/ui",
    access: "read",
    handler: ({ req, send, app: { dn, env, envFile, port, hosted } }) => {
      // Folder names in every locale, for clients that switch language themselves (web page, extension).
      const categories = Object.fromEntries(dn.store.folders().map((f) => [f.id, Object.fromEntries(LOCALES.map((l) => [l, dn.folderLabel(f.id, l)]))]));
      // First run: nothing configured yet, so the page opens the settings to get started.
      // Never on driftnet cloud: the platform picks the model, there is nothing to set up.
      const setup = !hosted && !envFile && dn.engines.summarizer === "off" && dn.engines.judge === "heuristic" && !dn.store.stats().items;
      return send(200, {
        locale: resolveLocale(env),
        categories,
        setup,
        role: role(req, env, dn.store),
        local: isLocal(req) && localTrust(env),
        passwordSet: !!token(env),
        port,
        summaries: dn.engines.summarizer !== "off",
        ...(hosted ? { hosted } : {}),
      });
    },
  },
  {
    method: "GET",
    pattern: "/api/stats",
    access: "read",
    handler: ({ send, app: { dn, env } }) => {
      // update: only when the last daily check found a newer release (no network here); the page shows it as a dismissible notice.
      const update = updateNotice(dn.store, env);
      return send(200, { ...dn.store.stats(), inbox: dn.store.inboxCount(), review: dn.store.reviewCount(), engines: dn.engines, ...(update ? { update } : {}) });
    },
  },
  // Export: one Markdown file, or a zip vault for Obsidian / Notion; ?folder= takes one folder with everything below it.
  {
    method: "GET",
    pattern: "/api/export",
    access: "read",
    handler: ({ req, url, res, send, app: { dn, env } }) => {
      const folder = url.searchParams.get("folder") || undefined;
      if (folder && !dn.store.folders().some((f) => f.id === folder)) return send(404, { error: "no such folder" });
      // Named in the answer, so that a client can tell it from an older driftnet's, which sends everything.
      if (folder) res.setHeader("x-driftnet-folder", encodeURIComponent(folder));
      const lang = url.searchParams.get("lang");
      const data = collect(dn, (LOCALES as readonly string[]).includes(lang ?? "") ? (lang as Locale) : resolveLocale(env), isShareOwner(req, env, dn.store), folder);
      const day = new Date().toISOString().slice(0, 10);
      if (url.searchParams.get("format") === "vault") {
        res.writeHead(200, {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="driftnet-${day}.zip"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        return res.end(zip(toVault(data)));
      }
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="driftnet-${day}.md"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      return res.end(toMarkdown(data));
    },
  },
  // Chat webhooks: the handlers verify the platform's signature, there is no password. Only live when configured.
  {
    method: "POST",
    pattern: "/webhooks/line",
    access: "public",
    handler: async ({ req, send, body, app: { dn, env } }) => {
      if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN) return send(404, { error: "not found" });
      const status = await handleLine(dn, await body(), req.headers["x-line-signature"] as string | undefined, env.LINE_CHANNEL_SECRET, env.LINE_CHANNEL_ACCESS_TOKEN);
      return send(status, {});
    },
  },
  {
    method: "POST",
    pattern: "/webhooks/slack",
    access: "public",
    handler: async ({ req, send, body, app: { dn, env } }) => {
      if (!env.SLACK_SIGNING_SECRET || !env.SLACK_BOT_TOKEN) return send(404, { error: "not found" });
      const raw = await body();
      // Slack re-sends events it thinks we missed; we already acked the first one.
      if (req.headers["x-slack-retry-num"]) return send(200, {});
      const r = await handleSlack(
        dn,
        raw,
        { timestamp: req.headers["x-slack-request-timestamp"] as string, signature: req.headers["x-slack-signature"] as string },
        env.SLACK_SIGNING_SECRET,
        env.SLACK_BOT_TOKEN,
      );
      return send(r.status, r.body ?? "", "text/plain");
    },
  },
  // MCP over Streamable HTTP, stateless: a fresh server per request.
  {
    method: "*",
    pattern: "/mcp",
    access: "custom",
    why: "two tiers on one URL: the admin password or a write token gets every tool, the read key or a read token only the reading ones",
    handler: async ({ req, res, url, send, json, app }) => {
      const { dn, env } = app;
      const admin = app.authorized(req);
      if (!admin && !canRead(req, env, dn.store)) {
        const headers: Record<string, string> = {};
        if (oauthEnabled(env)) {
          const proto = req.headers["x-forwarded-proto"] === "https" || url.protocol === "https:" ? "https" : "http";
          const origin = oauthOrigin(env, `${proto}://${req.headers.host ?? url.host}`, markOf(req)?.origin);
          headers["www-authenticate"] = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
        }
        return send(401, { error: "unauthorized" }, "application/json; charset=utf-8", headers);
      }
      const agent = (req.headers["x-driftnet-agent"] as string | undefined)?.slice(0, 40) ?? "agent";
      const mcp = createMcpServer(dn, agent, { readOnly: !admin, actor: actorOf(req, env, dn.store), includeShareNotes: isShareOwner(req, env, dn.store), env });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      const body = req.method === "POST" ? await json() : undefined;
      return await transport.handleRequest(req, res, body);
    },
  },
  // Plain-text endpoint for scripts and bots we don't have an adapter for yet.
  {
    method: "POST",
    pattern: "/api/chat",
    access: "write",
    handler: async ({ send, json, app: { dn, env } }) => {
      const body = await json<{ text: string; platform?: string; chat?: string; user?: string }>();
      if (typeof body.text !== "string") throw new BadRequest("text is required");
      const reply = await handleChatText(
        dn,
        body.text,
        {
          platform: body.platform ?? "http",
          chatId: body.chat ?? "api",
          ...(body.user ? { userId: body.user } : {}),
        },
        env,
      );
      return send(200, { reply });
    },
  },
];
