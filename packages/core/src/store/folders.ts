import { refreshFolderText, refreshItemFolders } from "../search-index.ts";
import { categoryLabel, LOCALES } from "../i18n.ts";
import { type Folder, type FolderRow, FolderError } from "./types.ts";
import { ItemStore } from "./items.ts";

/** Folders, and moving cards between them. */
export class FolderStore extends ItemStore {
  // ── Folders ──────────────────────────────────────────────────────────────

  /** First run: the built-in (or DRIFTNET_CATEGORIES) shelves become the starting tree. */
  seedFolders(seed: Record<string, string>): void {
    const empty = () => (this.db.prepare("SELECT COUNT(*) AS n FROM folders").get() as { n: number }).n === 0;
    if (!empty()) return;
    this.transaction(() => {
      if (!empty()) return; // another process starting right now made them first
      const insert = this.db.prepare("INSERT INTO folders (id, description, position, builtin) VALUES (?, ?, ?, 1)");
      Object.entries(seed).forEach(([id, description], i) => insert.run(id, description, i));
      if (!("other" in seed)) insert.run("other", "Anything that fits none of the above", Object.keys(seed).length);
    });
  }

  /** Every item ever stored, trash included: a template may only replace the tree of an empty catalogue. */
  itemCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
  }

  /**
   * Swap the whole folder tree for `seed`. Callers check it is safe (no items,
   * untouched tree); this only does it, in one transaction.
   */
  replaceFolders(seed: Record<string, string>): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM folders");
      this.seedFolders(seed);
      this.setState("folder_uses", "{}");
    });
  }

  folders(): Folder[] {
    const rows = this.db
      .prepare(
        `SELECT f.id, f.parent_id AS parent, f.name, f.description, f.position, f.builtin,
                (SELECT COUNT(*) FROM items i WHERE i.category = f.id AND i.trashed_at IS NULL) AS count
         FROM folders f ORDER BY f.position, f.id`,
      )
      .all() as unknown as Folder[];
    const uses = this.folderUses();
    return rows.map((r) => ({
      id: r.id,
      parent: r.parent ?? null,
      name: r.name ?? null,
      description: r.description,
      position: r.position,
      builtin: Number(r.builtin) === 1,
      count: r.count,
      uses: uses[r.id] ?? 0,
    }));
  }

  /** The move counter per folder: one JSON object in the state table. */
  protected folderUses(): Record<string, number> {
    try {
      return JSON.parse(this.getState("folder_uses") ?? "{}") || {};
    } catch {
      return {};
    }
  }

  /** Count a move into (or, with a negative `by`, an undone move out of) a folder. Never goes below 0. */
  bumpFolderUse(folderId: string, by = 1): void {
    const uses = this.folderUses();
    const n = Math.max(0, (uses[folderId] ?? 0) + by);
    if (n > 0) uses[folderId] = n;
    else delete uses[folderId];
    this.setState("folder_uses", JSON.stringify(uses));
  }

  /** The folders filed into most often (at most `limit`), ties in tree order. Folders never used are left out. */
  topFolders(limit = 9): Folder[] {
    const all = this.folders();
    const order = new Map<string, number>();
    const walk = (parent: string | null) => {
      for (const f of all)
        if (f.parent === parent && !order.has(f.id)) {
          order.set(f.id, order.size);
          walk(f.id);
        }
    };
    walk(null);
    return all
      .filter((f) => f.uses > 0)
      .sort((a, b) => b.uses - a.uses || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .slice(0, limit);
  }

  /** A folder and every folder below it. */
  descendants(id: string): string[] {
    const all = this.folders();
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const f of all) if (f.parent === out[i]) out.push(f.id);
    return out;
  }

  createFolder(input: { name: string; description?: string; parent?: string | null }): Folder {
    const name = input.name.trim().slice(0, 60);
    if (!name || /^\.+$/.test(name)) throw new FolderError("a folder needs a name");
    const parent = input.parent || null;
    if (parent && !this.folderExists(parent)) throw new FolderError(`no folder ${parent}`);
    // Two folders with the same name side by side can't be told apart (in the tree, or by the classifier).
    // A built-in folder goes by its label in every language ("Other", "其他"), not just its id.
    const names = (f: Folder) => (f.name ? [f.name] : [f.id, ...LOCALES.map((l) => categoryLabel(f.id, l))]).map((x) => x.toLowerCase());
    if (this.folders().some((f) => (f.parent ?? null) === parent && names(f).includes(name.toLowerCase()))) {
      throw new FolderError(`there is already a folder called “${name}” here`);
    }
    const base = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);
    let id = base.length >= 2 ? base : `f-${Math.random().toString(36).slice(2, 8)}`;
    while (this.folderExists(id)) id = `${base || "f"}-${Math.random().toString(36).slice(2, 6)}`;
    const position = (this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM folders WHERE parent_id IS ?").get(parent) as { p: number }).p;
    this.db.prepare("INSERT INTO folders (id, parent_id, name, description, position) VALUES (?, ?, ?, ?, ?)").run(id, parent, name, (input.description ?? "").trim().slice(0, 300), position);
    return this.folders().find((f) => f.id === id)!;
  }

  updateFolder(id: string, patch: { name?: string; description?: string; parent?: string | null; position?: number }): Folder {
    if (!this.folderExists(id)) throw new FolderError(`no folder ${id}`);
    if (patch.parent !== undefined && patch.parent !== null) {
      if (!this.folderExists(patch.parent)) throw new FolderError(`no folder ${patch.parent}`);
      if (this.descendants(id).includes(patch.parent)) throw new FolderError("a folder can't go inside itself");
    }
    if (patch.name !== undefined && (!patch.name.trim() || /^\.+$/.test(patch.name.trim()))) throw new FolderError("a folder needs a name");
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE folders SET
             name = COALESCE(?, name), description = COALESCE(?, description),
             parent_id = CASE WHEN ? THEN ? ELSE parent_id END, position = COALESCE(?, position)
           WHERE id = ?`,
        )
        .run(patch.name?.trim().slice(0, 60) ?? null, patch.description?.trim().slice(0, 300) ?? null, patch.parent !== undefined ? 1 : 0, patch.parent ?? null, patch.position ?? null, id);
      // A new name or place changes the folder path of every card below it, which search matches.
      if (patch.name !== undefined || patch.parent !== undefined) refreshFolderText(this.db, this.descendants(id));
    });
    return this.folders().find((f) => f.id === id)!;
  }

  /** Items and sub-folders move up one level ("other" if there is no parent). "other" itself stays. */
  deleteFolder(id: string): void {
    if (id === "other") throw new FolderError("“other” catches everything unsorted and can't be deleted");
    const row = this.db.prepare("SELECT parent_id AS parent FROM folders WHERE id = ?").get(id) as { parent: string | null } | undefined;
    if (!row) throw new FolderError(`no folder ${id}`);
    this.transaction(() => {
      const below = this.descendants(id).slice(1);
      this.db.prepare("UPDATE items SET category = ? WHERE category = ?").run(row.parent ?? "other", id);
      this.db.prepare("UPDATE folders SET parent_id = ? WHERE parent_id = ?").run(row.parent, id);
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
      refreshFolderText(this.db, [...below, row.parent ?? "other"]);
      if (this.folderUses()[id]) this.bumpFolderUse(id, -Infinity);
    });
  }

  /** The reader put this item here; classification won't touch it again. */
  moveItem(itemId: number, folderId: string, actor?: string): boolean {
    if (!this.folderExists(folderId)) throw new FolderError(`no folder ${folderId}`);
    const moved = this.transaction(() => {
      const old = this.db.prepare("SELECT category, user_placed FROM items WHERE id = ?").get(itemId) as Record<string, unknown> | undefined;
      const did = this.db.prepare("UPDATE items SET category = ?, user_placed = 1, moved_by = ? WHERE id = ?").run(folderId, actor ?? null, itemId).changes > 0;
      if (did) {
        this.log(itemId, actor, old!, { category: folderId, user_placed: 1 });
        refreshItemFolders(this.db, [itemId]);
        this.moved(itemId);
      }
      return did;
    });
    if (moved) this.bumpFolderUse(folderId);
    return moved;
  }

  /** Move many items at once, all or nothing. Returns each item's earlier folder so the whole batch can be undone. */
  moveItems(ids: number[], folderId: string, actor?: string): { id: number; category: string; user_placed: number }[] {
    if (!this.folderExists(folderId)) throw new FolderError(`no folder ${folderId}`);
    const before = this.inTransaction(ids, "category, user_placed", (id, before) => {
      this.db.prepare("UPDATE items SET category = ?, user_placed = 1, moved_by = ? WHERE id = ?").run(folderId, actor ?? null, id);
      this.log(id, actor, before, { category: folderId, user_placed: 1 });
      refreshItemFolders(this.db, [id]);
      this.moved(id);
      return { id, category: String(before.category), user_placed: Number(before.user_placed) };
    });
    this.bumpFolderUse(folderId, ids.length);
    return before;
  }

  /** Put items back exactly as an earlier bulk action found them (folder and placement, trash, star). */
  restoreItems(rows: { id: number; category?: string; user_placed?: number; trashed_at?: string | null; favorite?: number }[], actor = "system"): void {
    const ids = rows.map((r) => r.id);
    for (const r of rows) if (r.category !== undefined && !this.folderExists(r.category)) throw new FolderError(`no folder ${r.category}`);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const undone = new Map<string, number>();
    this.inTransaction(ids, "category, user_placed, trashed_at, favorite", (id, before) => {
      const r = byId.get(id)!;
      const after = {
        category: r.category ?? before.category,
        user_placed: r.category !== undefined ? (r.user_placed ?? 0) : before.user_placed,
        trashed_at: r.trashed_at !== undefined ? r.trashed_at : before.trashed_at,
        favorite: r.favorite !== undefined ? (r.favorite ? 1 : 0) : before.favorite,
      };
      this.log(id, actor, before, after);
      if (r.category !== undefined) undone.set(String(before.category), (undone.get(String(before.category)) ?? 0) + 1);
      if (r.category !== undefined) {
        this.db.prepare("UPDATE items SET category = ?, user_placed = ? WHERE id = ?").run(r.category, r.user_placed ?? 0, id);
        refreshItemFolders(this.db, [id]);
        this.moved(id);
      }
      if (r.trashed_at !== undefined) this.db.prepare("UPDATE items SET trashed_at = ? WHERE id = ?").run(r.trashed_at, id);
      if (r.favorite !== undefined) this.db.prepare("UPDATE items SET favorite = ? WHERE id = ?").run(r.favorite ? 1 : 0, id);
      return undefined;
    });
    // Undoing a move takes back the count it added to the folder the items were sitting in.
    for (const [folder, n] of undone) this.bumpFolderUse(folder, -n);
  }

  /** The whole folder table as stored, for an undo snapshot. */
  snapshotFolders(): FolderRow[] {
    return this.db.prepare("SELECT id, parent_id AS parent, name, description, position, builtin FROM folders ORDER BY position, id").all() as unknown as FolderRow[];
  }

  /** Put the folder table back exactly as a snapshot found it. Cards left in a folder that no longer exists go to "other". */
  restoreFolders(rows: FolderRow[]): void {
    this.transaction(() => {
      this.db.exec("PRAGMA defer_foreign_keys = ON");
      this.db.exec("DELETE FROM folders");
      const ins = this.db.prepare("INSERT INTO folders (id, parent_id, name, description, position, builtin) VALUES (?, ?, ?, ?, ?, ?)");
      // Parents first, so a foreign key never points at a row that isn't there yet.
      const done = new Set<string>();
      const pending = [...rows];
      while (pending.length) {
        const before = pending.length;
        for (let i = pending.length - 1; i >= 0; i--) {
          const r = pending[i]!;
          if (r.parent && !done.has(r.parent)) continue;
          ins.run(r.id, r.parent, r.name, r.description, r.position, r.builtin);
          done.add(r.id);
          pending.splice(i, 1);
        }
        if (pending.length === before) throw new FolderError("folder snapshot has a loop");
      }
      if (!done.has("other")) this.db.prepare("INSERT INTO folders (id, description, position, builtin) VALUES ('other', 'Anything that fits none of the above', 9999, 1)").run();
      this.db.prepare("UPDATE items SET category = 'other' WHERE category NOT IN (SELECT id FROM folders)").run();
      refreshFolderText(
        this.db,
        (this.db.prepare("SELECT id FROM folders").all() as { id: string }[]).map((f) => f.id),
      );
    });
  }

  /** Cards of `ids` that are still waiting for the reader: not filed by hand, not trashed. */
  movableCards(ids: number[]): { id: number; folder: string }[] {
    const read = this.db.prepare("SELECT id, category FROM items WHERE id = ? AND user_placed = 0 AND trashed_at IS NULL");
    return ids.flatMap((id) => {
      const r = read.get(id) as { id: number; category: string } | undefined;
      return r ? [{ id: r.id, folder: r.category }] : [];
    });
  }

  /** Folder and placement of each existing item, for an undo snapshot. */
  itemPlacement(ids: number[]): { id: number; folder: string; user_placed: number }[] {
    const read = this.db.prepare("SELECT id, category, user_placed FROM items WHERE id = ?");
    return ids.flatMap((id) => {
      const r = read.get(id) as { id: number; category: string; user_placed: number } | undefined;
      return r ? [{ id: r.id, folder: r.category, user_placed: r.user_placed }] : [];
    });
  }

  /** Every item (trash included) sitting directly in a folder. */
  categoryItemIds(folder: string): number[] {
    return (this.db.prepare("SELECT id FROM items WHERE category = ?").all(folder) as { id: number }[]).map((r) => r.id);
  }

  /** Folders that hold at least one card the reader filed by hand. */
  placedFolders(): Set<string> {
    return new Set((this.db.prepare("SELECT DISTINCT category FROM items WHERE user_placed = 1").all() as { category: string }[]).map((r) => r.category));
  }

  /** Fold `from` into `into`: its cards and sub-folders go there, the folder goes away, its move count carries over. */
  mergeFolders(from: string, into: string): void {
    if (from === "other") throw new FolderError("“other” can't be merged away");
    if (!this.folderExists(from) || !this.folderExists(into)) throw new FolderError(`no folder ${from} / ${into}`);
    if (from === into || this.descendants(from).includes(into)) throw new FolderError("a folder can't be merged into itself");
    this.transaction(() => {
      this.db.prepare("UPDATE items SET category = ? WHERE category = ?").run(into, from);
      this.db.prepare("UPDATE folders SET parent_id = ? WHERE parent_id = ?").run(into, from);
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(from);
      refreshFolderText(this.db, this.descendants(into));
    });
    const n = this.folderUses()[from] ?? 0;
    if (n) {
      this.bumpFolderUse(from, -Infinity);
      this.bumpFolderUse(into, n);
    }
  }

  /** Is this a shelf that came with driftnet (not one the reader or an AI plan made)? */
  isBuiltinFolder(id: string): boolean {
    return (this.db.prepare("SELECT builtin FROM folders WHERE id = ?").get(id) as { builtin: number } | undefined)?.builtin === 1;
  }

  /**
   * What the judge and the model choose from: every folder, described by its
   * path and the reader's note, e.g. "Games › MapleStory — MapleStory tools".
   */
  folderChoices(label: (f: Folder) => string): Record<string, string> {
    const all = this.folders();
    const byId = new Map(all.map((f) => [f.id, f]));
    const path = (f: Folder): string => (f.parent && byId.has(f.parent) ? `${path(byId.get(f.parent)!)} › ` : "") + label(f);
    return Object.fromEntries(all.map((f) => [f.id, f.description ? `${path(f)} — ${f.description}` : path(f)]));
  }

  /** Remember that `childId` was found inside `parentId` (a repo named in a post). */
  linkFound(parentId: number, childId: number): void {
    if (parentId !== childId) this.db.prepare("INSERT OR IGNORE INTO found_in (parent_id, child_id) VALUES (?, ?)").run(parentId, childId);
  }

  /** Every parent → children pair, for building the tree. */
  foundLinks(): { parent: number; child: number }[] {
    return (this.db.prepare("SELECT parent_id AS parent, child_id AS child FROM found_in").all() as { parent: number; child: number }[]).map(({ parent, child }) => ({ parent, child }));
  }
}
