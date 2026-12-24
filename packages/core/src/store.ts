import type { Item } from "./types.ts";
import {
  correctCjkTerm,
  correctMixedTerm,
  correctTerm,
  cjkDocs,
  folderNames,
  ftsMatchQuery,
  FTS_WEIGHTS,
  isCjkTerm,
  isMixedTerm,
  suggestCjkTerm,
  suggestMixedTerm,
  suggestTerm,
} from "./search-index.ts";
import type { Hit } from "./vectors.ts";
import { type ItemRow, type ListQuery, RRF_K, SEMANTIC_MAX, DEFAULT_FLOOR, clampInt, WORTH_ORDER, toItem } from "./store/types.ts";
import { CurationStore } from "./store/curation.ts";

export { DATA_RESTORED } from "./store/base.ts";
export { FolderError, ItemError, HistoryError, HISTORY_KEEP, HISTORY_DAYS, NOTE_WITHHELD, OAUTH_ACCESS_TTL_MS, OAUTH_REFRESH_TTL_MS, hashToken, DEFAULT_FLOOR } from "./store/types.ts";
export type { Reputation, Folder, FolderRow, HistoryEntry, ShareEvent, ReleaseWatch, ReleaseEvent, AgentToken, Note, ListQuery, RepoFacts } from "./store/types.ts";

/** The catalogue. Its parts live in ./store/, one layer per area; this top layer adds search and statistics. */
export class Store extends CurationStore {
  /** Net votes per item, for hiding items the community voted down. */
  private static readonly NET_VOTES = "(SELECT COALESCE(SUM(vote), 0) FROM feedback f WHERE f.item_id = items.id)";

  /**
   * `out.total` receives how many rows match, ignoring limit/offset (for paging); `out.corrected` the
   * query actually searched when the typed one matched nothing and a spelling correction did;
   * `out.suggested` a "did you mean" spelling of the typed query, set only when the typed query
   * DID match cards but a far more common near-word exists and searching the suggested query
   * returns cards too — the typed results are returned unchanged, the suggestion is only offered.
   */
  list(query: ListQuery = {}, out?: { total?: number; corrected?: string; suggested?: string }): Item[] {
    const items = this.listOnce(query, out);
    if (items.length) {
      if (out && query.fuzzy !== false && !query.excludeShareNotes && query.q?.trim()) {
        const suggested = this.suggestQuery(query.q);
        if (suggested) {
          const counted: { total?: number } = {};
          this.listOnce({ ...query, q: suggested }, counted);
          if (counted.total) out.suggested = suggested;
        }
      }
      return items;
    }
    if (query.fuzzy === false || query.excludeShareNotes || !query.q?.trim()) return items;
    // An empty page past the end is not "nothing matched".
    if (out ? out.total : query.offset && this.listOnce({ ...query, offset: 0, limit: 1 }).length) return items;
    const corrected = this.correctQuery(query.q);
    if (!corrected) return items;
    const counted: { total?: number } = {};
    const again = this.listOnce({ ...query, q: corrected }, counted);
    if (!counted.total) return items;
    if (out) {
      out.total = counted.total;
      out.corrected = corrected;
    }
    return again;
  }

  /**
   * `q` with every word that is probably a misspelling of a far more common catalogue word swapped
   * for that word, or null when nothing changed. Only words that match cards on their own are
   * considered — a word matching nothing is correctQuery's job, and only runs when nothing matched.
   * Latin words need 4+ letters; CJK words need 2–12 characters, all CJK script, and are looked up
   * in the CJK substring vocabulary (a 2-character term cannot be looked up in the trigram index);
   * mixed words (Latin + CJK, e.g. "PDF轉換") are corrected run by run in each vocabulary.
   */
  private suggestQuery(q: string): string | null {
    if (/^\s*#\d{1,9}\s*$/.test(q)) return null;
    const terms = q
      .slice(0, 200)
      .split(/\s+/)
      .map((t) => t.replace(/"/g, ""))
      .filter(Boolean)
      .slice(0, 8);
    const hits = this.db.prepare("SELECT 1 FROM item_fts WHERE item_fts MATCH ? LIMIT 1");
    let folderWords: string[] | undefined;
    let changed = false;
    const out = terms.map((t) => {
      if (isCjkTerm(t)) {
        if (!cjkDocs(this.db, t)) return t;
        const s = suggestCjkTerm(this.db, t);
        if (s) changed = true;
        return s ?? t;
      }
      if (isMixedTerm(t)) {
        if (!hits.get(ftsMatchQuery([t]))) return t;
        folderWords ??= this.folderWords();
        const s = suggestMixedTerm(this.db, t, folderWords);
        if (s) changed = true;
        return s ?? t;
      }
      if ([...t].length < 4 || !hits.get(ftsMatchQuery([t]))) return t;
      folderWords ??= this.folderWords();
      const s = suggestTerm(this.db, t, folderWords);
      if (s) changed = true;
      return s ?? t;
    });
    return changed ? out.join(" ") : null;
  }

  /**
   * `q` with every misspelt word swapped for its closest catalogue word, or null when nothing changed.
   * A word is misspelt when it matches no card on its own; Latin words need 4+ letters, CJK words
   * 2–12 characters, all CJK script (looked up in the CJK substring vocabulary, not the trigram index),
   * and mixed words are corrected run by run in each vocabulary.
   */
  private correctQuery(q: string): string | null {
    if (/^\s*#\d{1,9}\s*$/.test(q)) return null;
    const terms = q
      .slice(0, 200)
      .split(/\s+/)
      .map((t) => t.replace(/"/g, ""))
      .filter(Boolean)
      .slice(0, 8);
    const hits = this.db.prepare("SELECT 1 FROM item_fts WHERE item_fts MATCH ? LIMIT 1");
    let folderWords: string[] | undefined;
    let changed = false;
    const out = terms.map((t) => {
      if (isCjkTerm(t)) {
        if (cjkDocs(this.db, t)) return t;
        const c = correctCjkTerm(this.db, t);
        if (c) changed = true;
        return c ?? t;
      }
      if (isMixedTerm(t)) {
        if (hits.get(ftsMatchQuery([t]))) return t;
        folderWords ??= this.folderWords();
        const c = correctMixedTerm(this.db, t, folderWords);
        if (c) changed = true;
        return c ?? t;
      }
      if ([...t].length < 4 || hits.get(ftsMatchQuery([t]))) return t;
      folderWords ??= this.folderWords();
      const c = correctTerm(this.db, t, folderWords);
      if (c) changed = true;
      return c ?? t;
    });
    return changed ? out.join(" ") : null;
  }

  /** Every word of every folder name (labels in all languages for built-in ones): part of the vocabulary. */
  private folderWords(): string[] {
    const rows = this.db.prepare("SELECT id, name FROM folders").all() as { id: string; name: string | null }[];
    return [
      ...new Set(
        rows.flatMap(
          (r) =>
            folderNames(r.id, r.name)
              .join(" ")
              .toLowerCase()
              .match(/[\p{L}\p{N}]+/gu) ?? [],
        ),
      ),
    ];
  }

  private listOnce(query: ListQuery, out?: { total?: number }): Item[] {
    const where: string[] = [query.view === "trash" ? "trashed_at IS NOT NULL" : "trashed_at IS NULL"];
    const args: (string | number)[] = [];
    if (query.view === "favorites") where.push("favorite = 1");
    if (query.view === "inbox") where.push("user_placed = 0");
    if (query.health?.length) {
      where.push(`health IN (${query.health.map(() => "?").join(",")})`);
      args.push(...query.health);
    }
    if (query.category) {
      // A folder shows everything below it too.
      const ids = this.descendants(query.category);
      where.push(`category IN (${ids.map(() => "?").join(",")})`);
      args.push(...ids);
    }
    if (query.kind) {
      where.push("kind = ?");
      args.push(query.kind);
    }
    if (query.since) {
      where.push("created_at >= ?");
      args.push(query.since);
    }
    if (query.minWorth) {
      where.push(`${WORTH_ORDER} >= ${["skip", "low", "normal", "must-see"].indexOf(query.minWorth)}`);
    }
    if (query.clean !== false) {
      where.push("flags NOT LIKE '%injection%'", `${Store.NET_VOTES} > -2`);
    }
    // "#47" is a card number, as printed on every card and used in notes.
    const byId = /^#(\d{1,9})$/.exec((query.q ?? "").trim());
    if (byId) {
      where.push("items.id = ?");
      args.push(Number(byId[1]));
    }
    const terms = byId
      ? []
      : (query.q ?? "")
          .slice(0, 200)
          .split(/\s+/)
          .map((t) => t.replace(/"/g, "").replace(/^http:\/\//i, "")) // a card's http:// address is indexed as https://
          .filter(Boolean)
          .slice(0, 8);
    // Terms of 3+ characters go to the trigram index (substring match, CJK included); shorter ones
    // cannot be looked up there and keep the LIKE scan.
    const ftsTerms = terms.filter((t) => [...t].length >= 3);
    const likeTerms = terms.filter((t) => [...t].length < 3);
    const joinArgs: string[] = [];
    let join = "";
    const baseWhere = where.length;
    const baseArgs = args.length;
    if (ftsTerms.length) {
      join = "JOIN (SELECT rowid, bm25(item_fts, " + FTS_WEIGHTS.join(", ") + ") AS rank FROM item_fts WHERE item_fts MATCH ?) f ON f.rowid = items.id";
      const match = ftsMatchQuery(ftsTerms);
      joinArgs.push(query.excludeShareNotes ? `{name one_liner highlights tags use_cases demo why title url note folder worth} : (${match})` : match);
    }
    for (const term of likeTerms) {
      // The reader's note and what people said in chat are searchable too. Summary fields are read
      // one by one: matching the raw JSON would make "tags" or "name" hit every item.
      const f = (path: string) => `json_extract(summary, '$.${path}')`;
      const like = (col: string) => `${col} LIKE ? ESCAPE '\\'`;
      where.push(
        `(${[
          like("title"),
          like("url"),
          like("note"),
          ...(query.excludeShareNotes ? [] : [`EXISTS (SELECT 1 FROM shares s WHERE s.item_id = items.id AND ${like("s.note")})`]),
          ...["name", "oneLiner", "demo", "why"].map((k) => like(f(k))),
          ...["highlights", "tags", "useCases"].map((k) => `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(summary) THEN summary ELSE '{}' END, '$.${k}') e WHERE ${like("e.value")})`),
          // The folder path and "must-see" live only in the index row ("必看" is too short for the trigrams).
          `EXISTS (SELECT 1 FROM item_fts x WHERE x.rowid = items.id AND (${like("x.folder")} OR ${like("x.worth")}))`,
        ].join(" OR ")})`,
      );
      const pat = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
      args.push(...Array<string>(query.excludeShareNotes ? 12 : 13).fill(pat));
    }
    // The trash lists what was removed last first; elsewhere the best comes first.
    const order =
      query.view === "trash"
        ? "trashed_at DESC"
        : query.view === "inbox"
          ? "created_at DESC, id DESC"
          : query.sort === "newest"
            ? "created_at DESC, id DESC"
            : query.sort === "shared"
              ? `share_count DESC, ${WORTH_ORDER} DESC, updated_at DESC`
              : join
                ? `f.rank, ${WORTH_ORDER} DESC, updated_at DESC`
                : `${WORTH_ORDER} DESC, updated_at DESC`;
    const sem = query.semantic;
    if (sem && terms.length && this.vectors.count() > 0 && (!query.sort || query.sort === "best") && (!query.view || query.view === "all" || query.view === "favorites")) {
      return this.hybrid(sem, { join, joinArgs, where, args, baseWhere, baseArgs, order }, query, out);
    }
    if (out) out.total = (this.db.prepare(`SELECT COUNT(*) AS n FROM items ${join} WHERE ${where.join(" AND ")}`).get(...joinArgs, ...args) as { n: number }).n;
    const sql = `SELECT items.* FROM items ${join} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`;
    args.push(clampInt(query.limit, 1, 500, 50), clampInt(query.offset, 0, 1_000_000, 0));
    return (this.db.prepare(sql).all(...joinArgs, ...args) as unknown as ItemRow[]).map(toItem);
  }

  /**
   * Keyword rank + vector rank, fused. Every filter still applies (the vector side only considers items
   * the filters allow), and the page and total are cut from the fused list, so X-Total-Count is its length.
   */
  private hybrid(
    sem: { vec: Float32Array; floor?: number },
    q: { join: string; joinArgs: string[]; where: string[]; args: (string | number)[]; baseWhere: number; baseArgs: number; order: string },
    query: ListQuery,
    out?: { total?: number },
  ): Item[] {
    const lex = (this.db.prepare(`SELECT items.id FROM items ${q.join} WHERE ${q.where.join(" AND ")} ORDER BY ${q.order}`).all(...q.joinArgs, ...q.args) as { id: number }[]).map((r) => r.id);
    const near = this.nearestAllowed(sem.vec, sem.floor ?? DEFAULT_FLOOR, SEMANTIC_MAX, q.where.slice(0, q.baseWhere).join(" AND "), q.args.slice(0, q.baseArgs));
    const score = new Map<number, number>();
    const lexRank = new Map<number, number>();
    lex.forEach((id, i) => {
      lexRank.set(id, i);
      score.set(id, 1 / (RRF_K + i + 1));
    });
    near.forEach((h, i) => score.set(h.id, (score.get(h.id) ?? 0) + 1 / (RRF_K + i + 1)));
    const merged = [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || (lexRank.get(a) ?? 1e9) - (lexRank.get(b) ?? 1e9) || a - b);
    if (out) out.total = merged.length;
    const page = merged.slice(clampInt(query.offset, 0, 1_000_000, 0)).slice(0, clampInt(query.limit, 1, 500, 50));
    if (!page.length) return [];
    const rows = this.db.prepare(`SELECT * FROM items WHERE id IN (${page.map(() => "?").join(",")})`).all(...page) as unknown as ItemRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return page.map((id) => byId.get(id)!).map(toItem);
  }

  /**
   * The `want` nearest items that also pass `filter` (SQL over items, with `args`). The scan keeps only a
   * few times `want` candidates and one query checks them, instead of loading every allowed id; when the
   * filter throws too many away it widens the scan, so the result is the same as filtering first.
   */
  private nearestAllowed(vec: Float32Array, floor: number, want: number, filter: string, args: (string | number)[], exclude?: number): Hit[] {
    const total = this.vectors.count();
    for (let k = want * 4; ; k *= 4) {
      const near = this.vectors.nearest(vec, exclude === undefined ? { floor, max: k } : { floor, max: k, exclude });
      const ok = new Set<number>();
      for (let i = 0; i < near.length; i += 500) {
        // chunks stay under SQLite's variable limit
        const part = near.slice(i, i + 500).map((h) => h.id);
        for (const r of this.db.prepare(`SELECT id FROM items WHERE id IN (${part.map(() => "?").join(",")}) AND ${filter}`).all(...part, ...args) as { id: number }[]) ok.add(r.id);
      }
      const kept = near.filter((h) => ok.has(h.id));
      if (kept.length >= want || near.length < k || k >= total) return kept.slice(0, want);
    }
  }

  /**
   * Cards like this one, as {id, name}: nearest by vector when vectors exist, topped up (or replaced)
   * by shared tags and name words. Never the card itself, trashed, down-voted or injection-flagged ones.
   */
  related(id: number, limit = 5, floor = DEFAULT_FLOOR + 0.15): { id: number; name: string }[] {
    const clean = `trashed_at IS NULL AND flags NOT LIKE '%injection%' AND ${Store.NET_VOTES} > -2`;
    const picked: number[] = [];
    const vec = this.vectors.count() > 0 ? this.vectors.vectorOf(id) : undefined;
    if (vec) {
      picked.push(...this.nearestAllowed(vec, floor, limit, clean, [], id).map((h) => h.id));
    }
    if (picked.length < limit) {
      for (const c of this.relatedByWords(id, clean)) if (picked.length < limit && !picked.includes(c)) picked.push(c);
    }
    if (!picked.length) return [];
    const rows = this.db
      .prepare(`SELECT id, title, json_extract(CASE WHEN json_valid(summary) THEN summary ELSE '{}' END, '$.name') AS name FROM items WHERE id IN (${picked.map(() => "?").join(",")})`)
      .all(...picked) as { id: number; title: string; name: string | null }[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return picked.map((pid) => byId.get(pid)!).map((r) => ({ id: r.id, name: r.name || r.title }));
  }

  /** The no-vector fallback: a shared tag is worth 1, a shared word of the name 2; at least 2 to count. */
  private relatedByWords(id: number, clean: string): number[] {
    const item = this.get(id);
    if (!item) return [];
    const tags = [...new Set((item.summary?.tags ?? []).map((t) => t.replace(/"/g, "").trim()).filter((t) => [...t].length >= 3))].slice(0, 8);
    const name = item.summary?.name ?? item.title;
    const words = [
      ...new Set(
        name
          .split(/[\s\-_/:.,()]+/)
          .map((w) => w.replace(/"/g, ""))
          .filter((w) => [...w].length >= 3),
      ),
    ].slice(0, 3);
    const score = new Map<number, number>();
    const find = (col: string, term: string, weight: number) => {
      for (const r of this.db.prepare("SELECT rowid FROM item_fts WHERE item_fts MATCH ? LIMIT 500").all(`${col} : ${ftsMatchQuery([term])}`) as { rowid: number }[]) {
        if (r.rowid !== id) score.set(r.rowid, (score.get(r.rowid) ?? 0) + weight);
      }
    };
    for (const t of tags) find("tags", t, 1);
    for (const w of words) find("name", w, 2);
    const cands = [...score].filter(([, v]) => v >= 2).map(([k]) => k);
    if (!cands.length) return [];
    const ok = new Set((this.db.prepare(`SELECT id FROM items WHERE id IN (${cands.map(() => "?").join(",")}) AND ${clean}`).all(...cands) as { id: number }[]).map((r) => r.id));
    return cands.filter((c) => ok.has(c)).sort((a, b) => score.get(b)! - score.get(a)! || a - b);
  }

  /** Items shared at least `min` times since `since` (counting share events, not the lifetime total), most first. */
  sharedSince(since: string, min = 2, limit = 10): { id: number; shares: number }[] {
    return this.db.prepare("SELECT item_id AS id, COUNT(*) AS shares FROM shares WHERE at >= ? GROUP BY item_id HAVING COUNT(*) >= ? ORDER BY shares DESC, item_id LIMIT ?").all(since, min, limit) as {
      id: number;
      shares: number;
    }[];
  }

  /** Cards the link check marked dead, archived or stale (the "Needs review" view). */
  reviewCount(): number {
    return (
      this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE health IN ('dead','archived','stale') AND trashed_at IS NULL AND flags NOT LIKE '%injection%' AND ${Store.NET_VOTES} > -2`).get() as {
        n: number;
      }
    ).n;
  }

  /** Cards waiting in the Inbox: not filed by hand, not trashed. */
  inboxCount(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE user_placed = 0 AND trashed_at IS NULL AND flags NOT LIKE '%injection%' AND ${Store.NET_VOTES} > -2`).get() as { n: number }).n;
  }

  stats(): { items: number; shares: number; favorites: number; trash: number; byCategory: Record<string, number> } {
    const t = this.db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE trashed_at IS NULL) AS items,
                COALESCE(SUM(share_count) FILTER (WHERE trashed_at IS NULL), 0) AS shares,
                COUNT(*) FILTER (WHERE trashed_at IS NULL AND favorite = 1) AS favorites,
                COUNT(*) FILTER (WHERE trashed_at IS NOT NULL) AS trash
         FROM items`,
      )
      .get() as { items: number; shares: number; favorites: number; trash: number };
    const rows = this.db.prepare("SELECT category, COUNT(*) AS n FROM items WHERE trashed_at IS NULL GROUP BY category").all() as {
      category: string;
      n: number;
    }[];
    return {
      items: t.items,
      shares: t.shares,
      favorites: t.favorites,
      trash: t.trash,
      byCategory: Object.fromEntries(rows.map((r) => [r.category, r.n])),
    };
  }
}
