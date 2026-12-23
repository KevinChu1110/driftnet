import type { DatabaseSync } from "node:sqlite";

/** Put before the hash of a vector whose item changed since. */
const STALE = "~";

export interface Hit {
  id: number;
  sim: number;
}

/**
 * Item embeddings: stored as Float32 BLOBs (L2-normalised, so cosine is a plain dot product) and
 * mirrored in one flat Float32Array so a search is a single tight loop with no per-row SQL.
 * Only vectors of the active model count; setModel() drops the rest, readModel() leaves them alone.
 */
export class VectorIndex {
  private model: string | null = null;
  private dim = 0;
  private ids: number[] = [];
  private mat = new Float32Array(0);
  private pos = new Map<number, number>();
  private loaded = false;
  /** Set by readModel(): another process writes the vectors, so look for its changes before each use. */
  private follow = false;
  private seen = -1;

  constructor(private readonly db: DatabaseSync) {}

  get activeModel(): string | null {
    return this.model;
  }

  /** Make `model` the one whose vectors are used; vectors of any other model are deleted. null = semantic search off. */
  setModel(model: string | null): void {
    if (model) this.db.prepare("DELETE FROM item_vec WHERE model <> ?").run(model);
    if (model !== this.model) this.reset();
    this.model = model;
    this.follow = false;
  }

  /** Use the vectors another process keeps up to date: nothing is deleted, and they are read again after it writes. */
  readModel(model: string | null): void {
    if (model !== this.model) this.reset();
    this.model = model;
    this.follow = true;
  }

  /**
   * The item changed, so its text may have: keep the vector in use, but have missing() list the item. The mark is in the
   * file, so it outlives this process and any other can act on it; the hash stays readable behind it (see freshen()).
   * Without an id, every item.
   */
  markStale(id?: number): void {
    const sql = `UPDATE item_vec SET hash = '${STALE}' || hash WHERE hash NOT LIKE '${STALE}%'`;
    if (id === undefined) this.db.prepare(sql).run();
    else this.db.prepare(`${sql} AND item_id = ?`).run(id);
  }

  /** True (and the mark is gone) when the item's vector was already made from this very text: nothing to embed. */
  freshen(id: number, model: string, hash: string): boolean {
    const have = this.meta(id);
    if (have?.model !== model || have.hash.replace(STALE, "") !== hash) return false;
    if (have.hash !== hash) this.db.prepare("UPDATE item_vec SET hash = ? WHERE item_id = ?").run(hash, id);
    return true;
  }

  private reset(): void {
    this.loaded = false;
    this.ids = [];
    this.pos.clear();
    this.mat = new Float32Array(0);
    this.dim = 0;
  }

  meta(id: number): { model: string; hash: string } | undefined {
    return this.db.prepare("SELECT model, hash FROM item_vec WHERE item_id = ?").get(id) as { model: string; hash: string } | undefined;
  }

  put(id: number, model: string, hash: string, vec: Float32Array): void {
    const blob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    this.db
      .prepare(
        `INSERT INTO item_vec (item_id, model, dim, hash, vec, updated_at) VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
       ON CONFLICT(item_id) DO UPDATE SET model = excluded.model, dim = excluded.dim, hash = excluded.hash, vec = excluded.vec, updated_at = excluded.updated_at`,
      )
      .run(id, model, vec.length, hash, blob);
    if (this.loaded && model === this.model) this.cachePut(id, vec);
  }

  /** Forget one item's vector, in the database and in memory (swap-with-last keeps the matrix dense). */
  remove(id: number): void {
    this.db.prepare("DELETE FROM item_vec WHERE item_id = ?").run(id);
    const p = this.pos.get(id);
    if (p === undefined) return;
    const last = this.ids.length - 1;
    if (p !== last) {
      const moved = this.ids[last]!;
      this.mat.copyWithin(p * this.dim, last * this.dim, (last + 1) * this.dim);
      this.ids[p] = moved;
      this.pos.set(moved, p);
    }
    this.ids.pop();
    this.pos.delete(id);
  }

  /** How many items have a vector for the active model. */
  count(): number {
    if (!this.model) return 0;
    this.load();
    return this.ids.length;
  }

  /** Items with no vector yet, or one marked stale (newest first), for the background backfill. */
  missing(limit: number): number[] {
    return (
      this.db.prepare(`SELECT id FROM items WHERE id NOT IN (SELECT item_id FROM item_vec WHERE model = ? AND hash NOT LIKE '${STALE}%') ORDER BY id DESC LIMIT ?`).all(this.model ?? "", limit) as {
        id: number;
      }[]
    ).map((r) => r.id);
  }

  /** Ids that have a vector for the active model (empty when semantic search is off). */
  embeddedIds(): number[] {
    if (!this.model) return [];
    return (this.db.prepare("SELECT item_id FROM item_vec WHERE model = ?").all(this.model) as { item_id: number }[]).map((r) => r.item_id);
  }

  vectorOf(id: number): Float32Array | undefined {
    this.load();
    const p = this.pos.get(id);
    return p === undefined ? undefined : this.mat.subarray(p * this.dim, (p + 1) * this.dim);
  }

  /** Items most similar to `q` (cosine ≥ floor), best first; `allowed` restricts the candidates. */
  nearest(q: Float32Array, o: { floor: number; max: number; allowed?: Set<number>; exclude?: number }): Hit[] {
    if (!this.model) return [];
    this.load();
    const { dim, mat, ids } = this;
    if (!ids.length || q.length !== dim) return [];
    const max = Math.max(0, Math.floor(o.max));
    // Only the best `max` are kept while scanning (a sorted array: max is small), never every hit above the floor.
    const top: Hit[] = [];
    if (!max) return top;
    for (let r = 0, off = 0; r < ids.length; r++, off += dim) {
      let dot = 0;
      for (let k = 0; k < dim; k++) dot += mat[off + k]! * q[k]!;
      if (dot < o.floor) continue;
      const id = ids[r]!;
      if (top.length === max) {
        const worst = top[max - 1]!;
        if (dot < worst.sim || (dot === worst.sim && id > worst.id)) continue;
      }
      if (id === o.exclude || (o.allowed && !o.allowed.has(id))) continue;
      // Binary search for the slot: best first, equal similarity by lower id.
      let lo = 0,
        hi = top.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1,
          m = top[mid]!;
        if (m.sim > dot || (m.sim === dot && m.id < id)) lo = mid + 1;
        else hi = mid;
      }
      top.splice(lo, 0, { id, sim: dot });
      if (top.length > max) top.pop();
    }
    return top;
  }

  private load(): void {
    if (!this.model) return;
    if (this.follow) {
      // Changes only when another connection wrote to the file. Read before the vectors: a write in between is seen next time.
      const { data_version } = this.db.prepare("PRAGMA data_version").get() as { data_version: number };
      if (data_version !== this.seen) this.reset();
      this.seen = data_version;
    }
    if (this.loaded) return;
    this.loaded = true;
    // Sized once from the row count, so loading never grows (and copies) the matrix.
    const rows = (this.db.prepare("SELECT COUNT(*) AS n FROM item_vec WHERE model = ?").get(this.model) as { n: number }).n;
    for (const r of this.db.prepare("SELECT item_id, dim, vec FROM item_vec WHERE model = ?").iterate(this.model) as Iterable<{ item_id: number; dim: number; vec: Uint8Array }>) {
      if (r.vec.byteLength !== r.dim * 4) continue;
      if (this.dim && r.dim !== this.dim) continue; // one model, one size; anything else is damage
      if (!this.dim && r.dim > 0) this.mat = new Float32Array(rows * r.dim);
      // Copy: the driver's buffer is not guaranteed 4-byte aligned.
      this.cachePut(r.item_id, new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)));
    }
  }

  private cachePut(id: number, vec: Float32Array): void {
    if (!this.dim) this.dim = vec.length;
    if (vec.length !== this.dim) return;
    let p = this.pos.get(id);
    if (p === undefined) {
      p = this.ids.length;
      if ((p + 1) * this.dim > this.mat.length) {
        const bigger = new Float32Array(Math.max(64, p * 2) * this.dim);
        bigger.set(this.mat);
        this.mat = bigger;
      }
      this.ids.push(id);
      this.pos.set(id, p);
    }
    this.mat.set(vec, p * this.dim);
  }
}
