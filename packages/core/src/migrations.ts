/**
 * Versioned schema migrations, keyed by PRAGMA user_version.
 *
 * To add a feature column/table/index: APPEND one entry to MIGRATIONS (next version number, never edit
 * or reorder an existing one) and put the DDL/backfill in its `up`. Everything pending runs in one
 * transaction together with the user_version bumps: a failure rolls back to the version the file had and
 * throws, and another process that opens the file meanwhile sees the old schema or the new one, never a
 * step in between. A database newer than the last entry is refused. Before pending migrations touch an
 * existing non-empty file, a copy is written to `<db>.bak-v<old version>` (once).
 *
 * Migration 1 is the whole 0.7.0 schema and is idempotent, so a pre-versioning database (user_version 0
 * with tables already there) is caught up and stamped by the same code that builds a fresh one.
 */
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CJK_DDL, FTS_COLUMNS, reindexAll, WORDS_DDL } from "./search-index.ts";

export interface Migration {
  version: number;
  description: string;
  up(db: DatabaseSync): void;
}

export class MigrationError extends Error {}

const hasColumn = (db: DatabaseSync, table: string, col: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);

function v1(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      category TEXT NOT NULL,
      worth TEXT NOT NULL,
      is_ai_tool REAL NOT NULL,
      summary TEXT,
      judge_engine TEXT NOT NULL,
      flags TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      share_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
    CREATE TABLE IF NOT EXISTS aliases (
      url TEXT PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS shares (
      id INTEGER PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      platform TEXT NOT NULL, chat_id TEXT NOT NULL, user_id TEXT, note TEXT,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
      reason TEXT,
      voter TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      UNIQUE (item_id, voter)
    );
    CREATE TABLE IF NOT EXISTS state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    -- The reader's own tree of shelves. Items point at a folder through items.category.
    -- name NULL = a built-in shelf still showing its translated label.
    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES folders(id),
      name TEXT,
      description TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0
    );
    -- "child was found inside parent": repos named or linked in a post.
    CREATE TABLE IF NOT EXISTS found_in (
      parent_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      child_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      PRIMARY KEY (parent_id, child_id)
    );
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
    -- One key per agent, so a leaked config is one revoke away and the admin password stays private.
    CREATE TABLE IF NOT EXISTS agent_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
      hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      last_used_at TEXT,
      revoked_at TEXT
    );
    -- One-time codes that turn a QR scan into a device token. Only the hash is kept.
    CREATE TABLE IF NOT EXISTS pair_codes (
      hash TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS items_category ON items(category);
    CREATE INDEX IF NOT EXISTS shares_item ON shares(item_id);
    CREATE INDEX IF NOT EXISTS aliases_item ON aliases(item_id);
    CREATE INDEX IF NOT EXISTS items_source ON items(source);
  `);
  // Links recorded before found_in existed live in share notes; recover them once.
  const done = db.prepare("SELECT value FROM state WHERE key = 'found_in_recovered'").get() as { value: string } | undefined;
  if (done?.value !== "1") {
    db.exec(`
      INSERT OR IGNORE INTO found_in (parent_id, child_id)
      SELECT p.id, s.item_id FROM shares s
      JOIN items p ON p.url = substr(s.note, CASE WHEN s.note LIKE 'Mentioned in %' THEN 14 ELSE 13 END)
      WHERE (s.note LIKE 'Mentioned in %' OR s.note LIKE 'Linked from %') AND p.id <> s.item_id`);
    db.exec("INSERT INTO state (key, value) VALUES ('found_in_recovered', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
  }
  // Columns added after the first release.
  for (const [name, type] of [
    ["claimed_at", "TEXT"],
    ["claimed_by", "TEXT"],
    ["enriched_by", "TEXT"],
    ["trashed_at", "TEXT"],
    ["favorite", "INTEGER NOT NULL DEFAULT 0"],
    // 1 once the reader moved the item: nobody re-classifies it after that.
    ["user_placed", "INTEGER NOT NULL DEFAULT 0"],
    // The reader's own words about the item.
    ["note", "TEXT"],
    // Who acted, when known: "admin" or "agent:<token id>".
    ["claimed_actor", "TEXT"],
    ["moved_by", "TEXT"],
    // The classifier's top folders as JSON [{folder, score}]: what the Inbox offers as one-tap chips.
    ["suggestions", "TEXT"],
    // Candidate pictures as JSON [{url, kind, alt}] (original URLs; the server proxies them).
    ["media", "TEXT"],
  ] as const) {
    if (!hasColumn(db, "items", name)) db.exec(`ALTER TABLE items ADD COLUMN ${name} ${type}`);
  }
  // Which folders came from the seed (the reader didn't make them): an AI plan may rename or merge only those.
  if (!hasColumn(db, "folders", "builtin")) {
    db.exec("ALTER TABLE folders ADD COLUMN builtin INTEGER NOT NULL DEFAULT 0");
    // Folders made before the marker existed: a never-renamed shelf is certainly a built-in one.
    db.exec("UPDATE folders SET builtin = 1 WHERE name IS NULL");
  }
}

export const MIGRATIONS: Migration[] = [
  { version: 1, description: "base schema (0.7.0)", up: v1 },
  {
    version: 2,
    description: "full-text search index",
    up(db) {
      // The 0.8 columns, frozen: migration 6 rebuilds the table with today's columns and fills it.
      db.exec("CREATE VIRTUAL TABLE item_fts USING fts5(name, one_liner, highlights, tags, use_cases, demo, why, title, url, note, chat, tokenize='trigram')");
    },
  },
  {
    version: 3,
    description: "link health (dead / archived / stale / moved) and repo stars",
    up(db) {
      for (const [name, type] of [
        ["health", "TEXT"],
        ["health_checked_at", "TEXT"],
        ["stars", "INTEGER"],
        ["pushed_at", "TEXT"],
      ] as const) {
        if (!hasColumn(db, "items", name)) db.exec(`ALTER TABLE items ADD COLUMN ${name} ${type}`);
      }
    },
  },
  {
    version: 4,
    description: "item vectors for optional semantic search",
    up(db) {
      // One L2-normalised Float32 vector per item. `model` lets a model change drop stale vectors;
      // `hash` is of the embedded text, so an unchanged summary is never embedded twice.
      db.exec(`CREATE TABLE IF NOT EXISTS item_vec (
        item_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL,
        hash TEXT NOT NULL DEFAULT '', vec BLOB NOT NULL, updated_at TEXT NOT NULL
      )`);
    },
  },
  {
    version: 5,
    description: "per-card change history (undo / restore)",
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS item_history (
        id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
        field_set TEXT NOT NULL, before TEXT NOT NULL
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_item_history_item ON item_history (item_id, id)");
    },
  },
  {
    version: 6,
    description: "search matches folder names and must-see; word vocabulary for typo correction",
    up(db) {
      // FTS5 tables can't gain columns: rebuild the index (every row) with the folder and worth columns,
      // plus the word-level twin whose vocabulary corrects misspelt terms.
      db.exec("DROP TABLE IF EXISTS item_fts; DROP TABLE IF EXISTS item_words_vocab; DROP TABLE IF EXISTS item_words");
      db.exec(`CREATE VIRTUAL TABLE item_fts USING fts5(${FTS_COLUMNS.join(", ")}, tokenize='trigram')`);
      for (const sql of WORDS_DDL) db.exec(sql);
      reindexAll(db);
    },
  },
  {
    version: 7,
    description: "OAuth: expiring agent tokens with refresh, and registered OAuth clients that survive a restart",
    up(db) {
      for (const [name, type] of [
        ["expires_at", "TEXT"],
        ["refresh_hash", "TEXT"],
        ["refresh_expires_at", "TEXT"],
      ] as const) {
        if (!hasColumn(db, "agent_tokens", name)) db.exec(`ALTER TABLE agent_tokens ADD COLUMN ${name} ${type}`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL,
        created_at TEXT NOT NULL, last_used_at TEXT NOT NULL
      )`);
    },
  },
  {
    version: 8,
    description: "CJK substring vocabulary for typo correction and suggestion",
    up(db) {
      for (const sql of CJK_DDL) db.exec(sql);
      reindexAll(db);
    },
  },
  {
    version: 9,
    description: "CJK vocabulary keeps substrings up to 12 characters, so longer phrases correct too",
    up(db) {
      // The longer cap only changes what reindexAll writes into item_cjk; rebuild it the
      // way migration 8 built it. (A database created after this change never runs this.)
      reindexAll(db);
    },
  },
  {
    version: 10,
    description: "original URL for each share",
    up(db) {
      if (!hasColumn(db, "shares", "source_url")) db.exec("ALTER TABLE shares ADD COLUMN source_url TEXT");
    },
  },
  {
    version: 11,
    description: "opt-in GitHub release tracking",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS release_watches (
          item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
          repo TEXT NOT NULL, initialized INTEGER NOT NULL DEFAULT 0,
          latest_id TEXT, latest_published_at TEXT, latest_ids TEXT NOT NULL DEFAULT '[]', next_check INTEGER NOT NULL DEFAULT 0,
          checked_at TEXT, last_error TEXT, lease_id TEXT, lease_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS release_watches_due ON release_watches(next_check, lease_until);
        CREATE TABLE IF NOT EXISTS release_events (
          item_id INTEGER NOT NULL REFERENCES release_watches(item_id) ON DELETE CASCADE,
          release_id TEXT NOT NULL, tag TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
          published_at TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY (item_id, release_id)
        );
      `);
    },
  },
  {
    version: 12,
    description: "owner-confirmed links between source cards",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS source_links (
          item_a INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          item_b INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          CHECK (item_a < item_b), PRIMARY KEY (item_a, item_b)
        );
        CREATE INDEX IF NOT EXISTS source_links_b ON source_links(item_b);
      `);
    },
  },
  {
    version: 13,
    description: "pages that only answer over http; cards missing from search",
    up(db) {
      // items.url stays the https key that finds duplicates. 1: the page was read over plain http, so that is the link to open. NULL: not known.
      if (!hasColumn(db, "items", "http_only")) db.exec("ALTER TABLE items ADD COLUMN http_only INTEGER");
      // Up to 2.1.3 a save that lost a race for the file could leave a card without its search row.
      reindexAll(db);
    },
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export function schemaVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

const newer = (version: number, latest: number) => new MigrationError(`this database was written by a newer driftnet (schema ${version}); upgrade driftnet (this version knows schema ${latest})`);

/**
 * Run `fn`, and again for up to a minute while another process holds the file. SQLite's own wait (the
 * connection's timeout) does not cover every lock, e.g. two processes switching a new file to WAL, and is
 * shorter than a long migration.
 */
export function whenFree<T>(fn: () => T, waitMs = 60_000): T {
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      const busy = (((err as { errcode?: number }).errcode ?? 0) & 0xff) === 5; // SQLITE_BUSY and its variants
      if (!busy || Date.now() >= end) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.random() * 40);
    }
  }
}

/** Copy the untouched file to `<path>.bak-v<version>`, whole or not at all, whoever else is starting right now. */
function backup(db: DatabaseSync, path: string, version: number): void {
  const bak = `${path}.bak-v${version}`;
  if (existsSync(bak)) return;
  const tmp = `${bak}.${process.pid}-${Date.now()}`;
  try {
    whenFree(() => {
      rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    });
    chmodSync(tmp, 0o600);
    const copy = new DatabaseSync(tmp, { readOnly: true });
    const copied = schemaVersion(copy);
    copy.close();
    // Another process may have upgraded the file just before the copy: it made the backup, and this is not one.
    if (copied === version) renameSync(tmp, bak);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Bring `db` to the newest schema. `path` enables the pre-migration backup (omit or ":memory:" to skip). */
export function migrate(db: DatabaseSync, opts: { path?: string; migrations?: Migration[] } = {}): void {
  const migrations = opts.migrations ?? MIGRATIONS;
  const latest = migrations[migrations.length - 1]!.version;
  const current = schemaVersion(db);
  if (current > latest) throw newer(current, latest);
  if (current === latest) return;

  const { path } = opts;
  const nonEmpty = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get() as { n: number }).n > 0;
  if (path && path !== ":memory:" && nonEmpty) backup(db, path, current);

  whenFree(() => db.exec("BEGIN IMMEDIATE"));
  let at: Migration | undefined;
  try {
    // Read again under the lock: another process may have done the work while this one waited.
    const locked = schemaVersion(db);
    if (locked > latest) throw newer(locked, latest);
    for (const m of migrations) {
      if (m.version <= locked) continue;
      at = m;
      m.up(db);
      db.exec(`PRAGMA user_version = ${Math.trunc(m.version)}`);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    if (!at) throw err;
    throw new MigrationError(`migration ${at.version} (${at.description}) failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`);
  }
}
