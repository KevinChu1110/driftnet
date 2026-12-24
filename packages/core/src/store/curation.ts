import type { Item, Summary, Worth } from "../types.ts";
import { unindexItem } from "../search-index.ts";
import { guard } from "../guard.ts";
import { type ItemRow, type Reputation, ItemError, type Note, clampInt, WORTH_ORDER, PENDING_SQL, toItem, type NoteRow, toNote } from "./types.ts";
import { DATA_RESTORED } from "./base.ts";
import { FolderStore } from "./folders.ts";

/** What readers and agents do to cards: notes, trash, tags, favorites, votes, and the queue of cards waiting for a summary. */
export class CurationStore extends FolderStore {
  // ── Notes ────────────────────────────────────────────────────────────────

  /** The reader's note on an item; empty text clears it. */
  setNote(id: number, note: string, actor?: string): boolean {
    const text = note.trim().slice(0, 5000);
    return this.transaction(() => {
      const old = this.db.prepare("SELECT note FROM items WHERE id = ?").get(id) as { note: string | null } | undefined;
      const changed = this.db.prepare("UPDATE items SET note = ? WHERE id = ?").run(text || null, id).changes > 0;
      if (changed) {
        this.log(id, actor, old!, { note: text || null });
        this.reindex(id);
      }
      return changed;
    });
  }

  /**
   * What people said when they shared each item (the chat message around the
   * link), newest first, without driftnet's own "Mentioned in …" bookkeeping.
   */
  chatNotes(ids: number[]): Map<number, string[]> {
    const out = new Map<number, string[]>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT item_id AS id, note FROM shares
         WHERE item_id IN (${ids.map(() => "?").join(",")}) AND note IS NOT NULL AND note <> ''
           AND note NOT LIKE 'Mentioned in %' AND note NOT LIKE 'Linked from %'
         GROUP BY item_id, note ORDER BY MAX(at) DESC`,
      )
      .all(...ids) as { id: number; note: string }[];
    for (const { id, note } of rows) out.set(id, [...(out.get(id) ?? []), note]);
    return out;
  }

  listNotes(q?: string): Note[] {
    const like = q ? `%${q}%` : null;
    return (this.db.prepare(`SELECT * FROM notes ${like ? "WHERE title LIKE ? OR body LIKE ?" : ""} ORDER BY updated_at DESC, id DESC`).all(...(like ? [like, like] : [])) as unknown as NoteRow[]).map(
      toNote,
    );
  }

  getNote(id: number): Note | null {
    const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as NoteRow | undefined;
    return row ? toNote(row) : null;
  }

  /** Every item worth keeping in an export: not trashed, not flagged for prompt injection. */
  exportable(): Item[] {
    return (this.db.prepare(`SELECT * FROM items WHERE trashed_at IS NULL AND flags NOT LIKE '%injection%' ORDER BY ${WORTH_ORDER} DESC, id`).all() as unknown as ItemRow[]).map(toItem);
  }

  /** New note without an id; null when updating a note that doesn't exist. */
  saveNote(input: { id?: number; title: string; body: string }): Note | null {
    const title = input.title.trim().slice(0, 200);
    const body = input.body.slice(0, 100_000);
    const row = input.id
      ? this.db.prepare("UPDATE notes SET title = ?, body = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? RETURNING *").get(title, body, input.id)
      : this.db.prepare("INSERT INTO notes (title, body) VALUES (?, ?) RETURNING *").get(title, body);
    return row ? toNote(row as unknown as NoteRow) : null;
  }

  deleteNote(id: number): boolean {
    return this.db.prepare("DELETE FROM notes WHERE id = ?").run(id).changes > 0;
  }

  /** Soft delete: hidden everywhere, restorable from the trash. Returns false if there is no such item. */
  setTrashed(id: number, trashed: boolean, actor?: string): boolean {
    const changed = this.transaction(() => {
      const old = this.db.prepare("SELECT trashed_at FROM items WHERE id = ?").get(id) as { trashed_at: string | null } | undefined;
      const did =
        this.db
          .prepare("UPDATE items SET trashed_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%SZ','now') ELSE NULL END WHERE id = ? AND (trashed_at IS NOT NULL) <> ?")
          .run(trashed ? 1 : 0, id, trashed ? 1 : 0).changes > 0;
      if (did) this.log(id, actor, old!, { trashed_at: trashed ? "now" : null });
      return did;
    });
    if (changed) {
      // Announced after the (possibly enclosing) transaction has settled; a rolled-back change is not announced.
      setImmediate(() => {
        try {
          if (!!this.get(id)?.trashedAt === trashed) this.onTrash?.(id, trashed);
        } catch {
          /* a hook must not break the store */
        }
      });
    }
    return changed || this.db.prepare("SELECT 1 FROM items WHERE id = ?").get(id) !== undefined;
  }

  /**
   * Replace a card's tag list (the reader's or an agent's correction of the summary). At most 8 tags, each
   * trimmed, lower-cased, 1-40 characters without control characters, duplicates dropped; [] clears them.
   * Null when there is no such item. Needs a summary to hold the tags.
   */
  setTags(id: number, tags: string[], actor?: string): Item | null {
    if (!Array.isArray(tags) || tags.length > 8) throw new ItemError("at most 8 tags");
    const clean: string[] = [];
    for (const raw of tags) {
      const t = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (!t || [...t].length > 40) throw new ItemError("each tag must be 1-40 characters");
      if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(t)) throw new ItemError("tags cannot contain control characters");
      if (guard(t).flags.length) throw new ItemError("tag rejected");
      if (!clean.includes(t)) clean.push(t);
    }
    const out = this.transaction(() => {
      const old = this.db.prepare("SELECT summary FROM items WHERE id = ?").get(id) as { summary: string | null } | undefined;
      if (!old) return false;
      let s: Record<string, unknown> | null = null;
      try {
        const p = JSON.parse(old.summary ?? "null");
        if (p && typeof p === "object" && !Array.isArray(p)) s = p as Record<string, unknown>;
      } catch {
        /* no usable summary */
      }
      if (!s) throw new ItemError("no summary yet");
      const next = JSON.stringify({ ...s, tags: clean });
      this.db.prepare("UPDATE items SET summary = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?").run(next, id);
      this.log(id, actor, old, { summary: next });
      this.reindex(id);
      return true;
    });
    return out ? this.get(id) : null;
  }

  /**
   * Delete a trashed card for good, with everything keyed by it, in one transaction. Only a card already in the
   * trash qualifies. False when there is no such item. (Cached pictures are keyed by URL and age out on their own.)
   */
  purgeItem(id: number, _actor?: string): boolean {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT trashed_at FROM items WHERE id = ?").get(id) as { trashed_at: string | null } | undefined;
      if (!row) return false;
      if (!row.trashed_at) throw new ItemError("move it to the trash first");
      this.dropItem(id);
      return true;
    });
  }

  /** Delete every trashed card ({@link purgeItem} for each, all or nothing). Returns how many went. */
  purgeTrash(): number {
    return this.transaction(() => {
      const ids = (this.db.prepare("SELECT id FROM items WHERE trashed_at IS NOT NULL").all() as { id: number }[]).map((r) => r.id);
      for (const id of ids) this.dropItem(id);
      return ids.length;
    });
  }

  protected dropItem(id: number): void {
    // Its id is never given to another card: saving a new one counts on from here.
    this.db.prepare("INSERT INTO state (key, value) VALUES ('last_item_id', ?) ON CONFLICT(key) DO UPDATE SET value = MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER))").run(String(id));
    for (const sql of [
      "DELETE FROM aliases WHERE item_id = ?",
      "DELETE FROM shares WHERE item_id = ?",
      "DELETE FROM feedback WHERE item_id = ?",
      "DELETE FROM found_in WHERE parent_id = ? OR child_id = ?",
      "DELETE FROM item_history WHERE item_id = ?",
      "DELETE FROM items WHERE id = ?",
    ])
      this.db.prepare(sql).run(...(sql.includes("OR") ? [id, id] : [id]));
    unindexItem(this.db, id);
    this.vectors.remove(id);
  }

  setFavorite(id: number, favorite: boolean, actor?: string): boolean {
    return this.transaction(() => {
      const old = this.db.prepare("SELECT favorite FROM items WHERE id = ?").get(id) as { favorite: number } | undefined;
      const changed = this.db.prepare("UPDATE items SET favorite = ? WHERE id = ?").run(favorite ? 1 : 0, id).changes > 0;
      if (changed) this.log(id, actor, old!, { favorite: favorite ? 1 : 0 });
      return changed;
    });
  }

  /** Bulk {@link setTrashed}, all or nothing. Returns each item's earlier trash time for undo. */
  setTrashedMany(ids: number[], trashed: boolean, actor?: string): { id: number; trashed_at: string | null }[] {
    return this.inTransaction(ids, "trashed_at", (id, before) => {
      this.setTrashed(id, trashed, actor);
      return { id, trashed_at: (before.trashed_at as string | null) ?? null };
    });
  }

  /** Bulk {@link setFavorite}, all or nothing. Returns each item's earlier star for undo. */
  setFavoriteMany(ids: number[], favorite: boolean, actor?: string): { id: number; favorite: number }[] {
    return this.inTransaction(ids, "favorite", (id, before) => {
      this.setFavorite(id, favorite, actor);
      return { id, favorite: Number(before.favorite) };
    });
  }

  /** One vote per voter per item; voting again replaces the earlier vote. */
  vote(itemId: number, vote: 1 | -1, voter: string, reason?: string): void {
    this.db
      .prepare(
        `INSERT INTO feedback (item_id, vote, voter, reason) VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id, voter) DO UPDATE SET vote = excluded.vote, reason = excluded.reason`,
      )
      .run(itemId, vote, voter, reason ?? null);
    if (this.replaced) throw new Error(DATA_RESTORED); // chats answer "noted" to a vote
  }

  /**
   * Reputation of a source (a GitHub owner, a domain, a channel) from every vote
   * on every item it produced. This is how driftnet "learns" what to skip: no
   * training, just counts that gate the expensive steps.
   */
  reputation(source: string): Reputation {
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(f.vote = 1), 0) AS up, COALESCE(SUM(f.vote = -1), 0) AS down
         FROM feedback f JOIN items i ON i.id = f.item_id WHERE i.source = ?`,
      )
      .get(source) as { up: number; down: number };
    return { source, up: r.up, down: r.down, score: (r.up + 1) / (r.up + r.down + 2) };
  }

  /**
   * Hand out up to `limit` pending items to an agent and lease them for
   * `leaseMinutes`, so two agents working the queue don't do the same item.
   * Most-shared first, then oldest.
   */
  claimPending(agent: string, limit: number, leaseMinutes = 30, actor?: string): Item[] {
    const rows = this.db
      .prepare(
        `UPDATE items SET claimed_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), claimed_by = ?, claimed_actor = ?
         WHERE id IN (
           SELECT id FROM items
           WHERE ${PENDING_SQL}
             AND (claimed_at IS NULL OR claimed_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now', ?))
           ORDER BY share_count DESC, created_at ASC LIMIT ?)
         RETURNING *`,
      )
      .all(agent, actor ?? null, `-${clampInt(leaseMinutes, 0, 1440, 30)} minutes`, clampInt(limit, 1, 20, 5)) as unknown as ItemRow[];
    return rows.map(toItem).sort((a, b) => b.shareCount - a.shareCount || a.createdAt.localeCompare(b.createdAt));
  }

  pendingCount(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE ${PENDING_SQL}`).get() as { n: number }).n;
  }

  /** Notes people shared the link with: the context an agent needs to read it. */
  notes(itemId: number, limit = 5): string[] {
    return (
      this.db.prepare("SELECT note FROM shares WHERE item_id = ? AND note IS NOT NULL ORDER BY at DESC LIMIT ?").all(itemId, limit) as {
        note: string;
      }[]
    ).map((r) => r.note);
  }

  /** Store an agent's summary; optionally its classification. Releases the lease. */
  enrich(id: number, summary: Summary, by: string, classify?: { category?: string; worth?: Worth }): Item {
    return this.transaction(() => this.enrichRow(id, summary, by, classify));
  }

  /**
   * {@link enrich} for the queue: null, and nothing stored, when the card is no longer pending. Checked with the write
   * lock held, so of two agents that wrote about the same card (in any process) only the first is stored.
   */
  enrichPending(id: number, summary: Summary, by: string, classify?: { category?: string; worth?: Worth }): Item | null {
    return this.transaction(() => (this.db.prepare(`SELECT 1 FROM items WHERE id = ? AND ${PENDING_SQL}`).get(id) ? this.enrichRow(id, summary, by, classify) : null));
  }

  protected enrichRow(id: number, summary: Summary, by: string, classify?: { category?: string; worth?: Worth }): Item {
    const old = this.db.prepare("SELECT id, title, summary, category, user_placed FROM items WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    const row = this.db
      .prepare(
        `UPDATE items SET summary = ?, title = ?, enriched_by = ?, claimed_at = NULL, claimed_by = NULL,
           category = CASE WHEN user_placed = 1 THEN category ELSE COALESCE(?, category) END, worth = COALESCE(?, worth),
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
         WHERE id = ? RETURNING *`,
      )
      .get(JSON.stringify(summary), summary.name, by, classify?.category ?? null, classify?.worth ?? null, id) as unknown as ItemRow;
    if (old) this.log(id, by, old, row as unknown as Record<string, unknown>);
    this.reindex(id);
    return toItem(row);
  }
}
