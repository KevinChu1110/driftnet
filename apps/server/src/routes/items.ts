import { join } from "node:path";
import {
  BlockedUrl,
  FactCheckError,
  checkClaim,
  HistoryError,
  ItemError,
  RefreshBusy,
  RefreshTooSoon,
  canonicalize,
  extractUrls,
  FolderError,
  HEALTH,
  healthFor,
  type Health,
  suggestionsFor,
  driftnetHome,
  WORTH,
  publicItem,
  type Kind,
  type IngestResult,
  type PageContent,
  type Worth,
} from "@driftnet/core";
import { bulkAction, bulkUndo } from "../bulk.ts";
import { agentBrief, leaseRow } from "../brief.ts";
import { actorOf, canRead, isAdmin, isShareOwner, isTrustedLocal, token } from "../access.ts";
import { loadMedia, mediaCacheBytes, MediaError } from "../media.ts";
import { BadRequest, type Route } from "../route.ts";
import { releaseRepo } from "../releases.ts";

/** An ingest result as served: pictures become proxy paths, also for the repos found inside. */
export function pubResult(r: IngestResult): unknown {
  return { ...r, item: publicItem(r.item), ...(r.related ? { related: r.related.map(pubResult) } : {}) };
}

const NEEDS_PASSWORD = "unauthorized (set an admin password)";

/** Cards: listing, one card, its picture, and what the reader or an agent does to it. */
export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/api/items",
    access: "read",
    handler: async ({ req, url, send, app: { dn, env } }) => {
      const p = url.searchParams;
      const owner = isShareOwner(req, env, dn.store);
      // Time-boxed (1.5 s) and cached; null (off, slow, down) means exactly the keyword search of before.
      const semantic = p.get("q") && !["newest", "shared"].includes(p.get("sort") ?? "") ? await dn.semantic.queryVec(p.get("q")!) : null;
      const minWorth = p.get("minWorth");
      const healthFilter = (p.get("health") ?? "").split(",").filter((h): h is Health => (HEALTH as readonly string[]).includes(h));
      const counted: { total?: number; corrected?: string; suggested?: string } = {};
      const list = dn.store.list(
        {
          excludeShareNotes: !owner,
          ...(semantic ? { semantic } : {}),
          ...(p.get("q") ? { q: p.get("q")! } : {}),
          ...(p.get("category") ? { category: p.get("category")! } : {}),
          ...(p.get("kind") ? { kind: p.get("kind") as Kind } : {}),
          ...(minWorth && (WORTH as readonly string[]).includes(minWorth) ? { minWorth: minWorth as Worth } : {}),
          ...(p.get("since") ? { since: p.get("since")! } : {}),
          ...(p.get("view") === "favorites" || p.get("view") === "trash" || p.get("view") === "inbox" ? { view: p.get("view") as "favorites" | "trash" | "inbox" } : {}),
          ...(healthFilter.length ? { health: healthFilter } : {}),
          ...(["best", "newest", "shared"].includes(p.get("sort") ?? "") ? { sort: p.get("sort") as "best" | "newest" | "shared" } : {}),
          clean: p.get("all") !== "1",
          ...(p.get("fuzzy") === "0" ? { fuzzy: false } : {}),
          limit: Number(p.get("limit") ?? 200),
          offset: Number(p.get("offset") ?? 0),
        },
        counted,
      );
      // Tools found inside each item (repos a post named or linked), by name.
      const names = new Map(list.map((i) => [i.id, i.summary?.name ?? i.title]));
      const found = new Map<number, { id: number; name: string }[]>();
      for (const { parent, child } of dn.store.foundLinks()) {
        if (!names.has(parent)) continue;
        const name = names.get(child) ?? dn.store.get(child)?.summary?.name ?? dn.store.get(child)?.title;
        if (name && !dn.store.get(child)?.trashedAt) found.set(parent, [...(found.get(parent) ?? []), { id: child, name }]);
      }
      // What people wrote around the link when they shared it.
      const said = owner ? dn.store.chatNotes(list.map((i) => i.id)) : new Map<number, string[]>();
      // The Inbox offers each card its best folders (the stored picks, or keyword overlap when there are none).
      const choices = p.get("view") === "inbox" ? dn.categories : null;
      return send(
        200,
        list.map((i) => ({ ...publicItem(i), ...(choices ? { suggestions: suggestionsFor(i, choices) } : {}), found: found.get(i.id) ?? [], said: said.get(i.id) ?? [] })),
        // A misspelt query that matched nothing was searched as X-Search-Corrected instead (URI-encoded: it may hold CJK);
        // a query that did match still offers a "did you mean" spelling in X-Search-Suggested.
        undefined,
        {
          "X-Total-Count": String(counted.total ?? list.length),
          ...(counted.corrected ? { "X-Search-Corrected": encodeURIComponent(counted.corrected) } : {}),
          ...(counted.suggested ? { "X-Search-Suggested": encodeURIComponent(counted.suggested) } : {}),
        },
      );
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/items\/(\d+)$/,
    example: "/api/items/1",
    access: "read",
    handler: ({ req, m, send, app: { dn, env } }) => {
      const item = dn.store.get(Number(m[1]));
      if (!item) return send(404, { error: "not found" });
      // A signed card link (app.ts) opens this card alone: no neighbours from the rest of the catalogue.
      const reader = canRead(req, env, dn.store) || isTrustedLocal(req, env);
      if (!reader) {
        // Only a signature got here (a link pasted into a group): the card as published, never the owner's own
        // data (note, flags, who enriched it), and not a card that is in the trash or was flagged for injection.
        if (item.trashedAt || item.flags.includes("injection")) return send(404, { error: "not found" });
        const { note: _note, flags: _flags, enrichedBy: _by, trashedAt: _trashed, suggestions: _picks, ...open } = publicItem(item);
        return send(200, { ...open, related: [] });
      }
      return send(200, { ...publicItem(item), related: item.flags.includes("injection") ? [] : dn.semantic.related(item.id, 5) });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/items\/(\d+)\/shares$/,
    example: "/api/items/1/shares",
    access: "password",
    handler: ({ req, m, send, app: { dn, env } }) => {
      if (!isShareOwner(req, env, dn.store)) return send(403, { error: "owner only" });
      const id = Number(m[1]);
      if (!dn.store.get(id)) return send(404, { error: "not found" });
      const entries = dn.store
        .sourceGroupIds(id)
        .flatMap((cardId) => {
          const card = dn.store.get(cardId);
          if (!card || card.trashedAt || card.flags.includes("injection")) return [];
          return dn.store.shareTimeline(cardId).map((event) => ({ ...event, cardId, cardTitle: card.summary?.name ?? card.title }));
        })
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 100);
      return send(200, entries, undefined, { "cache-control": "no-store" });
    },
  },
  {
    method: ["GET", "POST", "DELETE"],
    pattern: /^\/api\/items\/(\d+)\/source-links$/,
    example: "/api/items/1/source-links",
    access: "password",
    handler: async ({ req, m, json, send, app: { dn, env } }) => {
      if (!isShareOwner(req, env, dn.store)) return send(403, { error: "owner only" });
      const id = Number(m[1]),
        item = dn.store.get(id);
      if (!item || item.trashedAt || item.flags.includes("injection")) return send(404, { error: "not found" });
      if (req.method !== "GET") {
        const body = await json<{ itemId?: unknown }>();
        if (!Number.isSafeInteger(body.itemId) || typeof body.itemId !== "number" || body.itemId <= 0) throw new BadRequest("itemId must be a positive integer");
        const other = dn.store.get(body.itemId);
        if (!other || other.trashedAt || other.flags.includes("injection")) return send(404, { error: "not found" });
        if (req.method === "POST") {
          try {
            dn.store.linkSources(id, body.itemId);
          } catch (err) {
            if (err instanceof ItemError) throw new BadRequest(err.message);
            throw err;
          }
        } else if (!dn.store.unlinkSources(id, body.itemId)) return send(404, { error: "link not found" });
      }
      return send(
        200,
        dn.store
          .sourceLinks(id)
          .filter((card) => !card.trashedAt && !card.flags.includes("injection"))
          .map((card) => ({ id: card.id, title: card.summary?.name ?? card.title })),
        undefined,
        { "cache-control": "no-store" },
      );
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/check-claim$/,
    example: "/api/items/1/check-claim",
    access: "write",
    handler: async ({ m, json, send, app: { dn, env } }) => {
      const item = dn.store.get(Number(m[1]));
      if (!item || item.trashedAt || item.flags.includes("injection")) return send(404, { error: "not found" });
      const body = await json<{ claim?: unknown; sourceUrl?: unknown }>();
      const claim = typeof body.claim === "string" ? body.claim.trim() : "";
      const source = typeof body.sourceUrl === "string" ? body.sourceUrl.trim() : "";
      if (!claim || claim.length > 500 || !source || source.length > 2000) throw new BadRequest("claim and sourceUrl are required");
      let url: URL;
      try {
        url = new URL(source);
      } catch {
        throw new BadRequest("sourceUrl must be an http(s) URL");
      }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new BadRequest("sourceUrl must be an http(s) URL without credentials");
      if (!dn.llm) return send(409, { error: "needs an AI model (Settings → AI)" });
      try {
        return send(200, await checkClaim(dn.llm, claim, url.href, env.DRIFTNET_LANGUAGE || "English"));
      } catch (err) {
        if (err instanceof BlockedUrl || err instanceof FactCheckError) return send(422, { error: err.message });
        console.warn("[driftnet] claim check failed:", err);
        return send(502, { error: "could not check the source" });
      }
    },
  },
  {
    method: ["GET", "PUT"],
    pattern: /^\/api\/items\/(\d+)\/releases$/,
    example: "/api/items/1/releases",
    access: "password",
    handler: async ({ req, m, json, send, app: { dn, env } }) => {
      if (!isShareOwner(req, env, dn.store)) return send(403, { error: "owner only" });
      const item = dn.store.get(Number(m[1]));
      if (!item || item.trashedAt || item.flags.includes("injection")) return send(404, { error: "not found" });
      const repo = releaseRepo(item);
      if (req.method === "PUT") {
        const body = await json<{ enabled?: unknown }>();
        if (typeof body.enabled !== "boolean") throw new BadRequest("enabled must be a boolean");
        if (body.enabled && !repo) throw new BadRequest("this card has no GitHub repository");
        dn.store.setReleaseWatch(item.id, body.enabled ? repo : null);
      }
      const watch = dn.store.releaseWatch(item.id);
      return send(
        200,
        {
          supported: !!repo,
          enabled: !!watch,
          repo: watch?.repo ?? repo,
          initialized: !!watch?.initialized,
          checkedAt: watch?.checkedAt ?? null,
          error: watch?.lastError ?? null,
          events: watch ? dn.store.releaseEvents(item.id) : [],
        },
        undefined,
        { "cache-control": "no-store" },
      );
    },
  },
  // A card's picture, through the proxy (same read rule as the card itself). The stored URL never reaches the page.
  {
    method: "GET",
    pattern: /^\/api\/media\/(\d+)\/(\d+)$/,
    example: "/api/media/1/0",
    access: "read",
    handler: async ({ m, res, send, app: { dn, env } }) => {
      const ref = dn.store.get(Number(m[1]))?.media?.[Number(m[2])];
      if (!ref) return send(404, { error: "not found" });
      try {
        const media = await loadMedia(join(driftnetHome(env), "media"), ref.url, { blockDomains: env.DRIFTNET_BLOCK_DOMAINS, capBytes: mediaCacheBytes(env) });
        res.writeHead(200, {
          "content-type": media.type,
          "content-length": media.bytes.length,
          "cache-control": "private, max-age=86400",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'",
        });
        return res.end(media.bytes);
      } catch (err) {
        if (err instanceof MediaError) return send(err.status, { error: err.message });
        if (err instanceof BlockedUrl) return send(502, { error: err.message });
        throw err;
      }
    },
  },
  // Many cards at once (multi-select in the page); each call is one transaction and returns what undo needs.
  {
    method: "POST",
    pattern: /^\/api\/items\/bulk(\/undo)?$/,
    example: "/api/items/bulk",
    access: "write",
    handler: async ({ req, m, send, json, app: { dn, env } }) => {
      const body = await json<unknown>();
      const out = !m[1] ? bulkAction(dn.store, body, actorOf(req, env, dn.store)) : bulkUndo(dn.store, body, Date.now(), actorOf(req, env, dn.store));
      return send(out.status, out.body);
    },
  },
  // Fetch a card's page again and redo its summary; the reader's note, stars, shares and chosen folder stay.
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/refresh$/,
    example: "/api/items/1/refresh",
    access: "write",
    handler: async ({ m, send, app: { dn } }) => {
      const id = Number(m[1]);
      if (!dn.store.get(id)) return send(404, { error: "not found" });
      try {
        const item = await dn.pipeline.refresh(id);
        return item ? send(200, publicItem(item)) : send(404, { error: "not found" });
      } catch (err) {
        if (err instanceof RefreshBusy) return send(409, { error: err.message });
        if (err instanceof RefreshTooSoon) return send(429, { error: err.message });
        if (err instanceof BlockedUrl) return send(422, { error: err.message });
        console.warn(`[driftnet] refresh ${id} failed:`, (err as Error).message);
        return send(502, { error: (err as Error).message });
      }
    },
  },
  // Re-extract only the card's pictures (no summary, no model): the cheap way to backfill older cards.
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/media\/refresh$/,
    example: "/api/items/1/media/refresh",
    access: "write",
    handler: async ({ m, send, app: { dn } }) => {
      const id = Number(m[1]);
      try {
        const item = await dn.pipeline.refreshMedia(id);
        return item ? send(200, publicItem(item)) : send(404, { error: "not found" });
      } catch (err) {
        if (err instanceof BlockedUrl) return send(422, { error: err.message });
        console.warn(`[driftnet] media refresh ${id} failed:`, (err as Error).message);
        return send(502, { error: (err as Error).message });
      }
    },
  },
  // Check one card's link now (dead / archived / stale / moved / ok); the weekly job does the same in batches.
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/health$/,
    example: "/api/items/1/health",
    access: "write",
    handler: async ({ m, send, app: { dn } }) => {
      const item = dn.store.get(Number(m[1]));
      if (!item) return send(404, { error: "not found" });
      const checked = await healthFor(dn.store).check(item);
      return checked ? send(200, publicItem(checked)) : send(404, { error: "not found" });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/move$/,
    example: "/api/items/1/move",
    access: "write",
    handler: async ({ req, m, send, json, app: { dn, env } }) => {
      const { folder } = await json<{ folder?: string }>();
      try {
        return dn.store.moveItem(Number(m[1]), String(folder ?? ""), actorOf(req, env, dn.store)) ? send(200, publicItem(dn.store.get(Number(m[1]))!)) : send(404, { error: "not found" });
      } catch (err) {
        if (err instanceof FolderError) return send(400, { error: err.message });
        throw err;
      }
    },
  },
  {
    method: "PUT",
    pattern: /^\/api\/items\/(\d+)\/note$/,
    example: "/api/items/1/note",
    access: "write",
    handler: async ({ req, m, send, json, app: { dn, env } }) => {
      const { note } = await json<{ note?: string }>();
      const id = Number(m[1]);
      return dn.store.setNote(id, String(note ?? ""), actorOf(req, env, dn.store)) ? send(200, publicItem(dn.store.get(id)!)) : send(404, { error: "not found" });
    },
  },
  // The tag list is replaced as a whole ([] clears it).
  {
    method: "PUT",
    pattern: /^\/api\/items\/(\d+)\/tags$/,
    example: "/api/items/1/tags",
    access: "write",
    handler: async ({ req, m, send, json, app: { dn, env } }) => {
      const { tags } = await json<{ tags?: unknown }>();
      if (!Array.isArray(tags)) throw new BadRequest("tags must be an array of strings");
      try {
        const item = dn.store.setTags(Number(m[1]), tags as string[], actorOf(req, env, dn.store));
        return item ? send(200, publicItem(item)) : send(404, { error: "not found" });
      } catch (err) {
        if (err instanceof ItemError) return send(422, { error: err.message });
        throw err;
      }
    },
  },
  // Delete a card for good: only from the trash, and its history goes with it.
  {
    method: "DELETE",
    pattern: /^\/api\/items\/(\d+)$/,
    example: "/api/items/1",
    access: "write",
    handler: ({ m, send, app: { dn } }) => {
      try {
        return dn.store.purgeItem(Number(m[1])) ? send(200, { ok: true }) : send(404, { error: "not found" });
      } catch (err) {
        if (err instanceof ItemError) return send(409, { error: err.message });
        throw err;
      }
    },
  },
  // Empty the trash: every trashed card, in one transaction.
  {
    method: "DELETE",
    pattern: "/api/trash",
    access: "write",
    handler: ({ send, app: { dn } }) => send(200, { ok: true, removed: dn.store.purgeTrash() }),
  },
  // What this card looked like before each of its last 20 changes (same read rule as the card), and putting one back.
  {
    method: "GET",
    pattern: /^\/api\/items\/(\d+)\/history$/,
    example: "/api/items/1/history",
    access: "read",
    handler: ({ req, m, send, app: { dn, env } }) => {
      const id = Number(m[1]);
      if (!dn.store.get(id)) return send(404, { error: "not found" });
      // The reader's private note is for admins only; a read key sees what else changed.
      const admin = isAdmin(req, env, dn.store);
      return send(
        200,
        dn.store.history(id).map((h) => {
          if (admin || !("note" in h.before)) return h;
          const { note: _note, ...before } = h.before;
          return { ...h, before };
        }),
      );
    },
  },
  {
    method: "DELETE",
    pattern: /^\/api\/items\/(\d+)\/history$/,
    example: "/api/items/1/history",
    access: "write",
    handler: ({ m, send, app: { dn } }) => {
      const id = Number(m[1]);
      return dn.store.get(id) ? send(200, { ok: true, removed: dn.store.forgetHistory(id) }) : send(404, { error: "not found" });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/history\/(\d+)\/restore$/,
    example: "/api/items/1/history/1/restore",
    access: "write",
    handler: ({ req, m, send, app: { dn, env } }) => {
      try {
        return send(200, publicItem(dn.store.restoreVersion(Number(m[1]), Number(m[2]), actorOf(req, env, dn.store))));
      } catch (err) {
        if (err instanceof HistoryError) return send(err.status, { error: err.message });
        throw err;
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/feedback$/,
    example: "/api/items/1/feedback",
    access: "write",
    handler: async ({ req, m, send, json, app: { dn, env } }) => {
      const id = Number(m[1]);
      if (!dn.store.get(id)) return send(404, { error: "not found" });
      const body = await json<{ vote?: unknown; reason?: unknown }>();
      if (body.vote !== "up" && body.vote !== "down") throw new BadRequest('vote must be "up" or "down"');
      const reason = typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined;
      dn.store.vote(id, body.vote === "up" ? 1 : -1, actorOf(req, env, dn.store) ?? "admin", reason);
      return send(200, { ok: true });
    },
  },
  // Library actions from the web page: trash / restore / favorite / unfavorite.
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/(trash|restore|favorite|unfavorite)$/,
    example: "/api/items/1/trash",
    access: "write",
    handler: ({ req, m, send, app: { dn, env } }) => {
      const id = Number(m[1]);
      const action = m[2];
      const actor = actorOf(req, env, dn.store);
      const ok = action === "trash" || action === "restore" ? dn.store.setTrashed(id, action === "trash", actor) : dn.store.setFavorite(id, action === "favorite", actor);
      return ok ? send(200, publicItem(dn.store.get(id)!)) : send(404, { error: "not found" });
    },
  },
  {
    method: "POST",
    pattern: "/api/ingest",
    access: "write",
    handler: async ({ send, json, app: { dn } }) => {
      const body = await json<{
        text?: string;
        url?: string;
        note?: string;
        chat?: string;
        platform?: string;
        page?: PageContent;
      }>();
      const ctx = {
        platform: /^[a-z0-9-]{1,32}$/.test(body.platform ?? "") ? body.platform! : "http",
        chatId: String(body.chat ?? "api").slice(0, 64),
      };
      // A single URL with what the browser saw on it (the Chrome extension).
      const url = body.page && body.url ? canonicalize(body.url) : null;
      if (url) {
        const page: PageContent = {
          ...(typeof body.page!.title === "string" ? { title: body.page!.title.slice(0, 300) } : {}),
          ...(typeof body.page!.text === "string" ? { text: body.page!.text.slice(0, 20_000) } : {}),
          ...(Array.isArray(body.page!.links) ? { links: body.page!.links.filter((l) => typeof l === "string").slice(0, 50) } : {}),
        };
        const note = body.note?.slice(0, 1000);
        try {
          return send(200, [pubResult(await dn.pipeline.ingest(url, { ...ctx, ...(note ? { note } : {}) }, 0, page))]);
        } catch (err) {
          if (err instanceof BlockedUrl) return send(422, { error: err.message });
          throw err;
        }
      }
      // One link from the page box or the CLI: say why it wasn't saved instead of answering with nothing.
      if (typeof body.url === "string" && !body.text) {
        const raw = body.url.trim();
        const [one, ...more] = extractUrls(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
        if (!one) return send(422, { error: "not a web link: it needs to start with http:// or https://" });
        if (!more.length) {
          const note = body.note?.slice(0, 1000);
          try {
            return send(200, [pubResult(await dn.pipeline.ingest(one, { ...ctx, ...(note ? { note } : {}) }))]);
          } catch (err) {
            if (err instanceof BlockedUrl) return send(422, { error: err.message });
            throw err;
          }
        }
      }
      const text = [body.url, body.text, body.note].filter(Boolean).join(" ");
      return send(200, (await dn.pipeline.ingestMessage(text, ctx)).map(pubResult));
    },
  },
  // The agent queue. Always needs the password: taking work leases items.
  {
    method: "POST",
    pattern: "/api/pending",
    access: "write",
    denied: NEEDS_PASSWORD,
    handler: async ({ req, send, json, app: { dn, env } }) => {
      if (!token(env)) return send(401, { error: NEEDS_PASSWORD });
      const body = await json<{ limit?: number; agent?: string }>();
      const agent = `agent:${String(body.agent ?? "http").slice(0, 40)}`;
      const items = dn.store.claimPending(agent, Number(body.limit ?? 5), 30, actorOf(req, env, dn.store));
      return send(200, {
        pending: dn.store.pendingCount(),
        brief: agentBrief(dn, items.length, env),
        language: env.DRIFTNET_LANGUAGE || "English",
        categories: Object.keys(dn.categories),
        folders: dn.categories,
        ...(env.DRIFTNET_SUMMARY_RULES?.trim() ? { rules: env.DRIFTNET_SUMMARY_RULES.trim() } : {}),
        items: items.map((i) => leaseRow(dn, i, isShareOwner(req, env, dn.store))),
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/items\/(\d+)\/enrich$/,
    example: "/api/items/1/enrich",
    access: "write",
    denied: NEEDS_PASSWORD,
    handler: async ({ m, send, json, app: { dn, env } }) => {
      if (!token(env)) return send(401, { error: NEEDS_PASSWORD });
      const body = await json<Record<string, unknown>>();
      const agent = `agent:${String(body.agent ?? "http").slice(0, 40)}`;
      delete body.agent;
      const r = await dn.pipeline.enrich(Number(m[1]), body, agent);
      return r.ok ? send(200, pubResult(r.result)) : send(422, { error: r.error });
    },
  },
];
