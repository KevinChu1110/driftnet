import { randomUUID } from "node:crypto";
import type { Health, Item, Judgement, MediaRef, ShareContext, Suggestion, Summary } from "../types.ts";
import { refreshItemFolders, reindexItem } from "../search-index.ts";
import { guard } from "../guard.ts";
import {
  type ItemRow,
  ItemError,
  HistoryError,
  HISTORY_GROUPS,
  type HistoryField,
  HISTORY_KEEP,
  HISTORY_DAYS,
  type HistoryEntry,
  type ShareEvent,
  type ReleaseWatch,
  type ReleaseEvent,
  NOTE_WITHHELD,
  clampInt,
  type RepoFacts,
  repoArgs,
  toItem,
} from "./types.ts";
import { TokenStore } from "./tokens.ts";

/**
 * The id of a new card: one past the highest ever used, not the highest still there. Signed links, notes and
 * saved undos name a card by its id, so the id of a deleted card must not lead to another one.
 */
const NEXT_ID = "1 + MAX(COALESCE((SELECT MAX(id) FROM items), 0), COALESCE((SELECT CAST(value AS INTEGER) FROM state WHERE key = 'last_item_id'), 0))";
const httpOnlyArg = (v: boolean | undefined): number | null => (v === undefined ? null : v ? 1 : 0);

/** Cards: saving and refreshing them, their history, shares, source links and release tracking. */
export class ItemStore extends TokenStore {
  // ── History ──────────────────────────────────────────────────────────────

  /**
   * Remember what a change replaced: one INSERT of only the changed groups' old values, then trim this
   * card to its newest 20 versions and the last 180 days (index-only, same transaction as the change).
   * Nothing is written when nothing differs.
   */
  protected log(id: number, actor: string | undefined, before: Record<string, unknown>, after: Record<string, unknown>): void {
    const fields: HistoryField[] = [];
    const old: Record<string, unknown> = {};
    for (const [group, cols] of Object.entries(HISTORY_GROUPS) as [HistoryField, readonly string[]][]) {
      if (!cols.every((c) => c in before && c in after)) continue;
      if (cols.every((c) => (before[c] ?? null) === (after[c] ?? null))) continue;
      fields.push(group);
      for (const c of cols) old[c] = before[c] ?? null;
    }
    if (!fields.length) return;
    const now = new Date();
    this.db.prepare("INSERT INTO item_history (item_id, at, actor, field_set, before) VALUES (?, ?, ?, ?, ?)").run(id, now.toISOString(), actor || "system", fields.join(","), JSON.stringify(old));
    this.db
      .prepare(`DELETE FROM item_history WHERE item_id = ? AND (at < ? OR id NOT IN (SELECT id FROM item_history WHERE item_id = ? ORDER BY id DESC LIMIT ${HISTORY_KEEP}))`)
      .run(id, new Date(now.getTime() - HISTORY_DAYS * 86_400_000).toISOString(), id);
  }

  /** A card's saved versions, newest first (at most 20). `v` is what {@link restoreVersion} takes. */
  history(id: number): HistoryEntry[] {
    return (
      this.db.prepare("SELECT id, at, actor, field_set, before FROM item_history WHERE item_id = ? ORDER BY id DESC LIMIT ?").all(id, HISTORY_KEEP) as {
        id: number;
        at: string;
        actor: string;
        field_set: string;
        before: string;
      }[]
    ).map((r) => ({ v: r.id, at: r.at, actor: r.actor, fields: r.field_set.split(",") as HistoryField[], before: JSON.parse(r.before) as Record<string, unknown> }));
  }

  /** Forget every saved version of one card (the card itself is untouched). Returns how many were removed. */
  forgetHistory(id: number): number {
    return Number(this.db.prepare("DELETE FROM item_history WHERE item_id = ?").run(id).changes);
  }

  /**
   * Put a card's earlier values back as one new change (itself recorded, so it can be undone).
   * Goes through the same limits as a normal write: note length, the injection guard on summary text,
   * folders that still exist. A trashed card only takes a version that brings it back.
   */
  restoreVersion(id: number, v: number, actor?: string): Item {
    const ver = this.db.prepare("SELECT before FROM item_history WHERE id = ? AND item_id = ?").get(v, id) as { before: string } | undefined;
    if (!ver) throw new HistoryError(`no version ${v} for item ${id}`, 404);
    const b = JSON.parse(ver.before) as Record<string, unknown>;
    const cur = this.db.prepare("SELECT title, summary, category, user_placed, note, favorite, trashed_at FROM items WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!cur) throw new HistoryError(`no item ${id}`, 404);
    if (cur.trashed_at && !("trashed_at" in b && b.trashed_at === null)) throw new HistoryError("this card is in the trash; restore it from the trash first", 409);

    const patch: Record<string, unknown> = {};
    if ("note" in b) patch.note = typeof b.note === "string" ? b.note.trim().slice(0, 5000) || null : null;
    if ("title" in b) patch.title = String(b.title ?? "").slice(0, 300);
    if ("summary" in b) {
      if (b.summary !== null) {
        let ok = false;
        try {
          const o = JSON.parse(String(b.summary));
          ok = !!o && typeof o === "object" && !Array.isArray(o) && typeof o.name === "string";
        } catch {
          /* not JSON */
        }
        if (!ok) throw new HistoryError("that version's summary is not valid", 422);
        const g = guard(String(b.summary));
        if (g.flags.length) throw new HistoryError(`Rejected: ${g.flags.join(", ")} in the summary.`, 422);
      }
      patch.summary = b.summary ?? null;
    }
    if ("category" in b) {
      if (!this.folderExists(String(b.category))) throw new HistoryError(`the folder ${String(b.category)} no longer exists`, 409);
      patch.category = String(b.category);
      patch.user_placed = Number(b.user_placed ?? 0) ? 1 : 0;
    }
    if ("favorite" in b) patch.favorite = Number(b.favorite) ? 1 : 0;
    if ("trashed_at" in b) patch.trashed_at = b.trashed_at === null ? null : String(b.trashed_at);

    this.transaction(() => {
      const cols = Object.keys(patch);
      const row = this.db
        .prepare(
          `UPDATE items SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? RETURNING title, summary, category, user_placed, note, favorite, trashed_at`,
        )
        .get(...(cols.map((c) => patch[c]) as (string | number | null)[]), id) as Record<string, unknown>;
      this.log(id, actor, cur, row);
      if (patch.note !== undefined || patch.summary !== undefined || patch.title !== undefined) this.reindex(id);
      else if (patch.category !== undefined) {
        refreshItemFolders(this.db, [id]);
        this.moved(id);
      }
    });
    if ("trashed_at" in patch && (patch.trashed_at === null) !== (cur.trashed_at === null)) {
      const trashed = patch.trashed_at !== null;
      setImmediate(() => {
        try {
          if (!!this.get(id)?.trashedAt === trashed) this.onTrash?.(id, trashed);
        } catch {
          /* a hook must not break the store */
        }
      });
    }
    return this.get(id)!;
  }

  /** Looks up by canonical URL or any URL that previously resolved to the same item. */
  findByUrl(url: string): Item | null {
    url = url.replace(/^http:/, "https:"); // a card's own http:// address (Item.url) is stored under its https key
    const row = (this.db.prepare("SELECT * FROM items WHERE url = ?").get(url) ?? this.db.prepare("SELECT i.* FROM aliases a JOIN items i ON i.id = a.item_id WHERE a.url = ?").get(url)) as
      ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Every card, in the trash or not, whose summary recommends a link. */
  recommending(): Item[] {
    return (this.db.prepare("SELECT * FROM items WHERE summary LIKE '%\"primaryUrl\"%'").all() as unknown as ItemRow[]).map(toItem).filter((i) => i.summary?.primaryUrl);
  }

  /** Remember another URL for this card without overwriting its user-edited data. */
  addAlias(itemId: number, url: string): void {
    this.db.prepare("INSERT OR IGNORE INTO aliases (url, item_id) VALUES (?, ?)").run(url, itemId);
  }

  get(id: number): Item | null {
    const row = this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  upsert(
    input: {
      url: string;
      aliases: string[];
      title: string;
      judgement: Judgement;
      summary: Summary | null;
      flags: string[];
      source: string;
      suggestions?: Suggestion[];
      media?: MediaRef[];
      /** Repo facts the extractor already fetched: stars, last push, archived (stored as health 'archived'). */
      repo?: RepoFacts;
      /** The page was read over plain http (true) or https (false); absent when it wasn't read. */
      httpOnly?: boolean;
    },
    actor = "system",
  ): Item {
    return this.transaction(() => this.upsertRow(input, actor));
  }

  protected upsertRow(input: Parameters<ItemStore["upsert"]>[0], actor: string): Item {
    const { judgement: j } = input;
    // An existing card is overwritten by the ON CONFLICT branch: remember what it replaces.
    const old = this.db.prepare("SELECT id, title, summary, category, user_placed FROM items WHERE url = ?").get(input.url) as Record<string, unknown> | undefined;
    const row = this.db
      .prepare(
        `INSERT INTO items (id, url, title, kind, category, worth, is_ai_tool, summary, judge_engine, flags, source, suggestions, media, stars, pushed_at, health, health_checked_at, http_only)
         VALUES (${NEXT_ID}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           title = excluded.title, kind = excluded.kind, category = CASE WHEN user_placed = 1 THEN category ELSE excluded.category END, worth = excluded.worth,
           is_ai_tool = excluded.is_ai_tool, summary = excluded.summary, judge_engine = excluded.judge_engine,
           flags = excluded.flags, source = excluded.source, suggestions = COALESCE(excluded.suggestions, suggestions), media = COALESCE(excluded.media, media),
           stars = COALESCE(excluded.stars, stars), pushed_at = COALESCE(excluded.pushed_at, pushed_at),
           health = COALESCE(excluded.health, health), health_checked_at = COALESCE(excluded.health_checked_at, health_checked_at),
           http_only = COALESCE(excluded.http_only, http_only),
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
         RETURNING *`,
      )
      .get(
        input.url,
        input.title,
        j.kind,
        j.category,
        j.worth,
        j.isAiTool,
        input.summary ? JSON.stringify(input.summary) : null,
        j.engine,
        input.flags.join(","),
        input.source,
        input.suggestions?.length ? JSON.stringify(input.suggestions) : null,
        input.media?.length ? JSON.stringify(input.media) : null,
        ...repoArgs(input.repo),
        httpOnlyArg(input.httpOnly),
      ) as unknown as ItemRow;
    const alias = this.db.prepare("INSERT OR IGNORE INTO aliases (url, item_id) VALUES (?, ?)");
    for (const a of input.aliases) if (a !== input.url) alias.run(a, row.id);
    if (old) this.log(row.id, actor, old, row as unknown as Record<string, unknown>);
    this.reindex(row.id);
    return toItem(row);
  }

  /**
   * Overwrite what a fresh fetch decides (content, summary, judgement), keep what the
   * reader owns: shares, note, favorite, trash state, and a folder they placed.
   */
  refreshItem(
    id: number,
    input: {
      title: string;
      judgement: Judgement;
      summary: Summary | null;
      flags: string[];
      source: string;
      suggestions?: Suggestion[];
      media?: MediaRef[];
      repo?: RepoFacts;
      httpOnly?: boolean;
    },
  ): Item | null {
    return this.transaction(() => this.refreshRow(id, input));
  }

  protected refreshRow(id: number, input: Parameters<ItemStore["refreshItem"]>[1]): Item | null {
    const j = input.judgement;
    // No new summary (no model, it failed, source distrusted): the old summary and what came with it stay; only metadata moves.
    const old = this.db.prepare("SELECT id, title, summary, category, user_placed FROM items WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    const keep = !input.summary && old?.summary ? 1 : 0;
    const row = this.db
      .prepare(
        `UPDATE items SET title = CASE WHEN ? THEN title ELSE ? END, kind = ?,
           category = CASE WHEN user_placed = 1 OR ? THEN category ELSE ? END,
           worth = CASE WHEN ? THEN worth ELSE ? END, is_ai_tool = CASE WHEN ? THEN is_ai_tool ELSE ? END,
           summary = COALESCE(?, summary), judge_engine = CASE WHEN ? THEN judge_engine ELSE ? END,
           flags = ?, source = ?, suggestions = CASE WHEN ? THEN suggestions ELSE ? END, media = COALESCE(?, media),
           stars = COALESCE(?, stars), pushed_at = COALESCE(?, pushed_at),
           health = COALESCE(?, health), health_checked_at = COALESCE(?, health_checked_at), http_only = COALESCE(?, http_only),
           enriched_by = CASE WHEN ? THEN enriched_by ELSE NULL END,
           claimed_at = CASE WHEN ? THEN claimed_at ELSE NULL END, claimed_by = CASE WHEN ? THEN claimed_by ELSE NULL END,
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
         WHERE id = ? RETURNING *`,
      )
      .get(
        keep,
        input.title,
        j.kind,
        keep,
        j.category,
        keep,
        j.worth,
        keep,
        j.isAiTool,
        input.summary ? JSON.stringify(input.summary) : null,
        keep,
        j.engine,
        input.flags.join(","),
        input.source,
        keep,
        input.suggestions?.length ? JSON.stringify(input.suggestions) : null,
        input.media?.length ? JSON.stringify(input.media) : null,
        ...repoArgs(input.repo),
        httpOnlyArg(input.httpOnly),
        keep,
        keep,
        keep,
        id,
      ) as unknown as ItemRow | undefined;
    if (row && old) this.log(id, "system:refresh", old, row as unknown as Record<string, unknown>);
    if (row) this.reindex(row.id);
    return row ? toItem(row) : null;
  }

  /** A card changed folder: its embedding text names the folder, so the vector may need redoing (the text hash decides). */
  protected moved(id: number): void {
    try {
      this.onIndexed?.(id);
    } catch {
      /* a hook must not break the store */
    }
  }

  /** Rebuild one item's search row; every writer of an indexed field (title, summary, note, share notes) calls this. */
  protected reindex(id: number): void {
    reindexItem(this.db, id);
    try {
      this.onIndexed?.(id);
    } catch {
      /* a hook must not break the store */
    }
  }

  /** Replace an item's pictures (empty list keeps what is there: a page that is down must not wipe them). */
  setMedia(id: number, media: MediaRef[]): Item | null {
    if (!media.length) return this.get(id);
    const row = this.db.prepare("UPDATE items SET media = ? WHERE id = ? RETURNING *").get(JSON.stringify(media), id) as ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Record a link check. `health` null leaves the state as it was (inconclusive); stars/pushedAt only overwrite when given. */
  setHealth(id: number, r: { health?: Health | null; stars?: number | null; pushedAt?: string | null; checkedAt?: string }): Item | null {
    const row = this.db
      .prepare(
        `UPDATE items SET health = COALESCE(?, health), health_checked_at = ?, stars = COALESCE(?, stars), pushed_at = COALESCE(?, pushed_at)
       WHERE id = ? RETURNING *`,
      )
      .get(r.health ?? null, r.checkedAt ?? new Date().toISOString(), r.stars ?? null, r.pushedAt ?? null, id) as ItemRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Items whose link was never checked or last checked before `olderThan` (ISO), never-checked and oldest first. Trash is skipped. */
  healthDue(limit: number, olderThan: string): Item[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM items WHERE trashed_at IS NULL AND (health_checked_at IS NULL OR health_checked_at < ?)
       ORDER BY health_checked_at IS NOT NULL, health_checked_at, id LIMIT ?`,
        )
        .all(olderThan, clampInt(limit, 1, 500, 20)) as unknown as ItemRow[]
    ).map(toItem);
  }

  recordShare(itemId: number, ctx: ShareContext, sourceUrl?: string): void {
    // What a person wrote around a link is read by agents later (shared_with), so it is guarded at the door every
    // time, not only when the card is first analysed: anyone in a group can share a known link again with a note.
    const g = ctx.note ? guard(ctx.note.slice(0, 1000)) : null;
    const note = !g ? null : g.flags.includes("injection") ? NOTE_WITHHELD : g.text;
    this.transaction(() => {
      this.db
        .prepare("INSERT INTO shares (item_id, platform, chat_id, user_id, note, source_url) VALUES (?, ?, ?, ?, ?, ?)")
        .run(itemId, ctx.platform, ctx.chatId, ctx.userId ?? null, note, sourceUrl?.slice(0, 2000) ?? null);
      // Shared again after being trashed: someone wants it, so it comes back.
      this.db.prepare("UPDATE items SET share_count = share_count + 1, trashed_at = NULL WHERE id = ?").run(itemId);
      this.reindex(itemId);
    });
  }

  /** The latest share events for the catalogue owner, newest first. */
  shareTimeline(itemId: number, limit = 100): ShareEvent[] {
    return this.db
      .prepare(
        `SELECT platform, chat_id AS chatId, user_id AS userId, note, at, source_url AS sourceUrl
       FROM shares WHERE item_id = ? ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(itemId, clampInt(limit, 1, 100, 100)) as unknown as ShareEvent[];
  }

  /** Direct, owner-confirmed card links; both cards and their metadata stay independent. */
  sourceLinks(itemId: number): Item[] {
    return (
      this.db
        .prepare(
          `SELECT i.* FROM source_links s JOIN items i
      ON i.id = CASE WHEN s.item_a = ? THEN s.item_b ELSE s.item_a END
      WHERE s.item_a = ? OR s.item_b = ? ORDER BY i.id`,
        )
        .all(itemId, itemId, itemId) as unknown as ItemRow[]
    ).map(toItem);
  }

  sourceGroupIds(itemId: number): number[] {
    return (
      this.db
        .prepare(
          `WITH RECURSIVE linked(id) AS (
      SELECT ? UNION SELECT CASE WHEN s.item_a = linked.id THEN s.item_b ELSE s.item_a END
      FROM source_links s JOIN linked ON s.item_a = linked.id OR s.item_b = linked.id
    ) SELECT id FROM linked ORDER BY id`,
        )
        .all(itemId) as { id: number }[]
    ).map((row) => row.id);
  }

  linkSources(first: number, second: number): void {
    if (first === second) throw new ItemError("a card cannot be linked to itself");
    this.transaction(() => {
      const a = this.get(first),
        b = this.get(second);
      if (!a || !b || a.trashedAt || b.trashedAt || a.flags.includes("injection") || b.flags.includes("injection")) throw new ItemError("card not found");
      const combined = new Set([...this.sourceGroupIds(first), ...this.sourceGroupIds(second)]);
      if (combined.size > 50) throw new ItemError("a source group cannot contain more than 50 cards");
      this.db.prepare("INSERT OR IGNORE INTO source_links (item_a, item_b) VALUES (?, ?)").run(Math.min(first, second), Math.max(first, second));
    });
  }

  unlinkSources(first: number, second: number): boolean {
    return Number(this.db.prepare("DELETE FROM source_links WHERE item_a = ? AND item_b = ?").run(Math.min(first, second), Math.max(first, second)).changes) > 0;
  }

  releaseWatch(itemId: number): ReleaseWatch | null {
    return (
      (this.db
        .prepare(
          `SELECT item_id AS itemId, repo, initialized, latest_id AS latestId, latest_published_at AS latestPublishedAt, latest_ids AS latestIds, next_check AS nextCheck,
      checked_at AS checkedAt, last_error AS lastError, lease_id AS leaseId, lease_until AS leaseUntil
      FROM release_watches WHERE item_id = ?`,
        )
        .get(itemId) as ReleaseWatch | undefined) ?? null
    );
  }

  setReleaseWatch(itemId: number, repo: string | null): void {
    if (repo === null) this.db.prepare("DELETE FROM release_watches WHERE item_id = ?").run(itemId);
    else this.db.prepare("INSERT INTO release_watches (item_id, repo) VALUES (?, ?) ON CONFLICT(item_id) DO NOTHING").run(itemId, repo);
  }

  releaseEvents(itemId: number): ReleaseEvent[] {
    return this.db
      .prepare(
        `SELECT release_id AS releaseId, tag, name, url, published_at AS publishedAt, body
      FROM release_events WHERE item_id = ? ORDER BY published_at DESC, release_id DESC LIMIT 50`,
      )
      .all(itemId) as unknown as ReleaseEvent[];
  }

  /** Claim one due watch atomically across server processes. */
  claimReleaseWatch(now: number, leaseMs: number): ReleaseWatch | null {
    const leaseId = randomUUID();
    const row = this.db
      .prepare(
        `UPDATE release_watches SET lease_id = ?, lease_until = ?
      WHERE item_id = (SELECT w.item_id FROM release_watches w JOIN items i ON i.id = w.item_id
        WHERE w.next_check <= ? AND w.lease_until <= ? AND i.trashed_at IS NULL
        ORDER BY w.next_check, w.item_id LIMIT 1)
      RETURNING item_id AS itemId`,
      )
      .get(leaseId, now + leaseMs, now, now) as { itemId: number } | undefined;
    return row ? this.releaseWatch(row.itemId) : null;
  }

  finishReleaseWatch(
    watch: ReleaseWatch,
    update: { now: number; nextCheck: number; latestId?: string | null; latestPublishedAt?: string | null; latestIds?: string[]; events?: ReleaseEvent[]; error?: string | null },
  ): boolean {
    return this.transaction(() => {
      const current = this.releaseWatch(watch.itemId);
      if (!current || !watch.leaseId || current.leaseId !== watch.leaseId) return false;
      if (update.events?.length) {
        const insert = this.db.prepare(`INSERT OR IGNORE INTO release_events
          (item_id, release_id, tag, name, url, published_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const e of update.events) insert.run(watch.itemId, e.releaseId, e.tag, e.name, e.url, e.publishedAt, e.body);
      }
      this.db
        .prepare(
          `UPDATE release_watches SET initialized = ?, latest_id = ?, latest_published_at = ?, latest_ids = ?, checked_at = ?, next_check = ?,
        last_error = ?, lease_id = NULL, lease_until = 0 WHERE item_id = ?`,
        )
        .run(
          update.latestId === undefined ? current.initialized : 1,
          update.latestId === undefined ? current.latestId : update.latestId,
          update.latestPublishedAt === undefined ? current.latestPublishedAt : update.latestPublishedAt,
          update.latestIds === undefined ? current.latestIds : JSON.stringify(update.latestIds),
          new Date(update.now).toISOString(),
          update.nextCheck,
          update.error ?? null,
          watch.itemId,
        );
      return true;
    });
  }
}
