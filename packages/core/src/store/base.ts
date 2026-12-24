import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, whenFree } from "../migrations.ts";
import { initIndexWrites } from "../search-index.ts";
import { VectorIndex } from "../vectors.ts";
import { ItemError, HISTORY_DAYS } from "./types.ts";

/** The answer to everything once {@link StoreBase.replaced} is true. */
export const DATA_RESTORED =
  "driftnet's data file was replaced (a backup was restored) or removed, but this process still has the old one open, so nothing it saves is kept. " +
  "Restart driftnet or, in an agent, reconnect the driftnet MCP server; then do this again.";

/** Tells a file from another one put in its place: "" when there is none, undefined where the file system cannot say. */
function fileId(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return ino ? `${dev}:${ino}` : undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
}

/** The open database, transactions, and a small key/value memory: what every part of the store stands on. */
export class StoreBase {
  protected readonly db: DatabaseSync;
  /** Item embeddings for semantic search (empty and unused unless an embedder is configured). */
  readonly vectors: VectorIndex;
  /** Called after an item's searchable text changed; semantic search queues the item for embedding. */
  onIndexed?: (id: number) => void;
  /** Called (never awaited) after an item went to the trash or came back. */
  onTrash?: (id: number, trashed: boolean) => void;
  /** The file as it was opened; not set for ":memory:". */
  private readonly opened?: { path: string; id: string };

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    // The server, `driftnet mcp` and the CLI may have the file open together: wait for a write to finish instead of failing.
    this.db = new DatabaseSync(path, { timeout: 5000 });
    const id = path === ":memory:" ? undefined : fileId(path);
    if (id) this.opened = { path: resolve(path), id };
    whenFree(() => this.db.exec("PRAGMA journal_mode = WAL"));
    if (path !== ":memory:") {
      chmodSync(path, 0o600);
      for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
        if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
      }
    }
    this.db.exec("PRAGMA trusted_schema = OFF"); // a trigger or view in a foreign file may not call risky functions
    initIndexWrites(this.db);
    migrate(this.db, { path });
    // Once per start: forget what is older than the retention (per-card pruning keeps the rest short).
    this.db.prepare("DELETE FROM item_history WHERE at < ?").run(new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString());
    this.vectors = new VectorIndex(this.db);
  }

  /** Close the file. Only for a host that opens many catalogues (the cloud server) and lets idle ones go. */
  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /**
   * True once another file is where this one was opened, which is how a backup is restored. Reading and writing still
   * work, but on a file nobody else sees: what is saved there is lost, so ask this where work comes in and before
   * saying "saved".
   */
  get replaced(): boolean {
    if (!this.opened) return false;
    const now = fileId(this.opened.path);
    return now !== undefined && now !== this.opened.id;
  }

  protected txDepth = 0;

  /** Run `fn` all or nothing; calls inside it (moveItems, …) join the same transaction through savepoints. */
  transaction<T>(fn: () => T): T {
    const name = `sp${this.txDepth}`;
    this.db.exec(this.txDepth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
    this.txDepth++;
    try {
      const out = fn();
      this.txDepth--;
      this.db.exec(this.txDepth === 0 ? "COMMIT" : `RELEASE ${name}`);
      return out;
    } catch (err) {
      this.txDepth--;
      this.db.exec(this.txDepth === 0 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    }
  }

  /** Run `fn` for every id in one transaction; an unknown id rolls the whole batch back. `cols` are read first and passed in. */
  protected inTransaction<T>(ids: number[], cols: string, fn: (id: number, before: Record<string, unknown>) => T): T[] {
    const read = this.db.prepare(`SELECT ${cols} FROM items WHERE id = ?`);
    return this.transaction(() =>
      ids.map((id) => {
        const before = read.get(id) as Record<string, unknown> | undefined;
        if (!before) throw new ItemError(`no item ${id}`);
        return fn(id, before);
      }),
    );
  }

  /** Small key/value memory for adapters, e.g. the last message seen per channel. */
  getState(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM state WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  stateWithPrefix(prefix: string): { key: string; value: string }[] {
    return this.db.prepare("SELECT key, value FROM state WHERE key LIKE ? ESCAPE '\\'").all(prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + "%") as { key: string; value: string }[];
  }

  setState(key: string, value: string): void {
    this.db.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  deleteState(key: string): void {
    this.db.prepare("DELETE FROM state WHERE key = ?").run(key);
  }

  protected folderExists(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM folders WHERE id = ?").get(id));
  }
}
