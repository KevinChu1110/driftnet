import type { DatabaseSync } from "node:sqlite";
import { categoryLabel, LOCALES, messages } from "./i18n.ts";

/**
 * Full-text index over items (one row per item, rowid = items.id).
 *
 * tokenize='trigram' is used rather than unicode61: Chinese/Japanese have no spaces, so a word
 * tokenizer cannot match a substring such as "轉成" inside "把PDF轉成Markdown", while trigrams match any
 * substring of 3+ characters, case-insensitively. Terms shorter than 3 characters cannot be
 * looked up in a trigram index; the store answers those with its LIKE path.
 *
 * `folder` holds the names along the card's folder path (a renamed or reader-made folder by its own
 * name, a built-in one by its label in every language); `worth` holds "must-see 必看" for must-see cards.
 */
export const FTS_COLUMNS = ["name", "one_liner", "highlights", "tags", "use_cases", "demo", "why", "title", "url", "note", "chat", "folder", "worth"] as const;

/** bm25 weights, in FTS_COLUMNS order: what the item is called counts far more than a passing chat remark or the shelf it sits on. */
export const FTS_WEIGHTS = [10, 5, 3, 5, 2, 1, 1, 8, 2, 3, 1, 2, 1];

/**
 * A word-level twin of the index (unicode61, contentless: words only, no stored text), read through
 * `item_words_vocab` (fts5vocab) as the vocabulary a misspelt search term is corrected against.
 */
export const WORDS_DDL = [
  "CREATE VIRTUAL TABLE item_words USING fts5(body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2')",
  "CREATE VIRTUAL TABLE item_words_vocab USING fts5vocab(item_words, 'row')",
];

/**
 * A CJK substring vocabulary (one row per distinct substring per card), the counterpart of
 * `item_words` for scripts without spaces: a unicode61 token of Chinese text is a whole
 * sentence, so the Latin vocabulary can never hold the word "工具" on its own. Every
 * substring of 2–12 characters of every CJK run in the indexed text is a term here, so a
 * typed term can be corrected towards (or suggested as) any word the catalogue actually
 * contains, at any position in a sentence. `rterm` is the term reversed: a correction
 * anchored on the term's tail is a prefix scan on `rterm`, the way a correction anchored
 * on its head is a prefix scan on `term`.
 */
export const CJK_DDL = [
  "CREATE TABLE IF NOT EXISTS item_cjk (term TEXT NOT NULL, rterm TEXT NOT NULL, item_id INTEGER NOT NULL, PRIMARY KEY (term, item_id)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS item_cjk_rterm ON item_cjk(rterm)",
  "CREATE INDEX IF NOT EXISTS item_cjk_item ON item_cjk(item_id)",
];
/** Substrings kept per CJK run: 2–12 characters — a typed term longer than 12 is never corrected. Twelve covers the long phrases people actually type ("設計系統工具箱使用手冊"); beyond that the vocabulary would grow faster than the corrections are worth, and a 13+ character term is usually a sentence, not a word. */
const CJK_MIN_LEN = 2;
const CJK_MAX_LEN = 12;
/** Groups read per anchor query: bounds the work however large the catalogue grows. */
const CJK_SCAN = 2000;

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
/** Any single CJK-script character (no /g, so .test stays stateless): the fast path that skips the vocabulary work for Latin-only cards. */
const CJK_ANY = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_CHAR = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

/** Every substring of length 2–12 code points of every CJK run in `texts`, deduped. */
export function cjkSubstrings(texts: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const text of texts) {
    for (const run of text.match(CJK_RUN) ?? []) {
      const chars = [...run];
      for (let len = CJK_MIN_LEN; len <= Math.min(CJK_MAX_LEN, chars.length); len++) {
        for (let i = 0; i + len <= chars.length; i++) out.add(chars.slice(i, i + len).join(""));
      }
    }
  }
  return out;
}

/**
 * Whether this database already has the CJK vocabulary: false only while an old database is
 * mid-migration (migration 6 rebuilds the index before migration 8 creates the table). Only
 * "yes" is cached — a "no" is re-checked, so the table's creation is never missed.
 */
const cjkTables = new WeakMap<DatabaseSync, boolean>();
function hasCjkTable(db: DatabaseSync): boolean {
  if (cjkTables.get(db)) return true;
  const n = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'item_cjk'").get() as { n: number }).n;
  if (n) cjkTables.set(db, true);
  return n > 0;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): string => (Array.isArray(v) ? v.map(str).filter(Boolean).join("\n") : "");
const uniq = (xs: string[]) => xs.filter((x, i) => x && xs.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i);

/** What a folder is called: its own name once the reader named it, else the built-in label in every language. */
export function folderNames(id: string, name: string | null): string[] {
  return name ? [name] : uniq(LOCALES.map((l) => categoryLabel(id, l)));
}

/** The names along a folder's path, root first ("" for a folder that doesn't exist). */
export function folderPathText(db: DatabaseSync, id: string): string {
  const read = db.prepare("SELECT parent_id AS parent, name FROM folders WHERE id = ?");
  const names: string[][] = [];
  const seen = new Set<string>();
  for (let cur: string | null = id; cur && !seen.has(cur);) {
    seen.add(cur);
    const r = read.get(cur) as { parent: string | null; name: string | null } | undefined;
    if (!r) break;
    names.unshift(folderNames(cur, r.name));
    cur = r.parent;
  }
  return names.flat().join("\n");
}

export function worthText(worth: string): string {
  return worth === "must-see" ? uniq(["must-see", ...LOCALES.map((l) => messages(l).rich.worthName["must-see"])]).join("\n") : "";
}

/**
 * A write to an index table. FTS5 stores its own pages (and the contentless table its tombstones) under
 * rowids above 2^53, which then become the connection's last-insert rowid: node:sqlite would throw "too
 * large to be represented as a JavaScript number" on this run and on the next plain statement that runs.
 * So this run reads it as a BigInt, and a one-row temp table puts the last-insert rowid back to 0.
 */
const resets = new WeakMap<DatabaseSync, { run(): unknown }>();
/** Make that temp table. The store calls this before its first transaction: made inside one that is undone, the table would go with it. */
export function initIndexWrites(db: DatabaseSync): { run(): unknown } {
  let reset = resets.get(db);
  if (!reset) {
    db.exec("CREATE TEMP TABLE IF NOT EXISTS dn_rowid_reset (x)");
    reset = db.prepare("INSERT OR REPLACE INTO temp.dn_rowid_reset (rowid) VALUES (0)");
    resets.set(db, reset);
  }
  return reset;
}
function write(db: DatabaseSync, sql: string) {
  const st = db.prepare(sql);
  st.setReadBigInts(true);
  const r = initIndexWrites(db);
  return {
    run: (...args: (string | number | null)[]) => {
      st.run(...args);
      r.run();
    },
  };
}

/** Take an item out of both indexes (it was deleted). */
export function unindexItem(db: DatabaseSync, id: number): void {
  write(db, "DELETE FROM item_fts WHERE rowid = ?").run(id);
  write(db, "DELETE FROM item_words WHERE rowid = ?").run(id);
  if (hasCjkTable(db)) db.prepare("DELETE FROM item_cjk WHERE item_id = ?").run(id);
}

/** Rebuild one item's index row from the current database contents. `folders` caches path texts across calls. */
export function reindexItem(db: DatabaseSync, id: number, folders?: Map<string, string>): void {
  unindexItem(db, id);
  const row = db.prepare("SELECT title, url, note, summary, category, worth FROM items WHERE id = ?").get(id) as
    { title: string; url: string; note: string | null; summary: string | null; category: string; worth: string } | undefined;
  if (!row) return;
  let s: Record<string, unknown> = {};
  try {
    const p = JSON.parse(row.summary ?? "null");
    if (p && typeof p === "object") s = p as Record<string, unknown>;
  } catch {
    /* no summary */
  }
  // driftnet's own "Mentioned in …" / "Linked from …" bookkeeping is not something anyone said.
  const chat = (db.prepare("SELECT note FROM shares WHERE item_id = ? AND note IS NOT NULL AND note NOT LIKE 'Mentioned in %' AND note NOT LIKE 'Linked from %'").all(id) as { note: string }[])
    .map((r) => r.note)
    .join("\n");
  let folder = folders?.get(row.category);
  if (folder === undefined) {
    folder = folderPathText(db, row.category);
    folders?.set(row.category, folder);
  }
  const text = [str(s.name), str(s.oneLiner), list(s.highlights), list(s.tags), list(s.useCases), str(s.demo), str(s.why), row.title, row.url, row.note ?? "", chat];
  write(db, `INSERT INTO item_fts (rowid, ${FTS_COLUMNS.join(", ")}) VALUES (?, ${FTS_COLUMNS.map(() => "?").join(", ")})`).run(id, ...text, folder, worthText(row.worth));
  // The URL is left out of the vocabulary: "https", "www" and path slugs are not words to correct towards.
  const wordsText = text.filter((_, i) => i !== 8).join("\n");
  write(db, "INSERT INTO item_words (rowid, body) VALUES (?, ?)").run(id, wordsText);
  // Latin-only cards skip the vocabulary work entirely (one regex test): reindexing is on the
  // write path of every note edit, so the CJK cost must stay zero when there is no CJK.
  if (hasCjkTable(db)) {
    const cjkText = `${wordsText}\n${folder}\n${worthText(row.worth)}`;
    if (CJK_ANY.test(cjkText)) {
      const ins = db.prepare("INSERT OR IGNORE INTO item_cjk (term, rterm, item_id) VALUES (?, ?, ?)");
      for (const sub of cjkSubstrings([cjkText])) {
        ins.run(sub, [...sub].reverse().join(""), id);
      }
    }
  }
}

export function reindexAll(db: DatabaseSync): void {
  db.exec("DELETE FROM item_fts");
  db.exec("INSERT INTO item_words (item_words) VALUES ('delete-all')");
  if (hasCjkTable(db)) db.exec("DELETE FROM item_cjk");
  const folders = new Map<string, string>();
  for (const r of db.prepare("SELECT id FROM items").all() as { id: number }[]) reindexItem(db, r.id, folders);
}

/**
 * Bring the folder column up to date for every card directly in `folderIds` (after a rename, a move of
 * the folder, a merge): one UPDATE per folder, the caller's transaction around all of them.
 */
export function refreshFolderText(db: DatabaseSync, folderIds: Iterable<string>): void {
  const up = write(db, "UPDATE item_fts SET folder = ? WHERE rowid IN (SELECT id FROM items WHERE category = ?) AND folder IS NOT ?");
  for (const id of new Set(folderIds)) {
    const text = folderPathText(db, id);
    up.run(text, id, text);
  }
}

/** Bring the folder column up to date for these cards (after they were moved). */
export function refreshItemFolders(db: DatabaseSync, itemIds: Iterable<number>): void {
  const cat = db.prepare("SELECT category FROM items WHERE id = ?");
  const up = write(db, "UPDATE item_fts SET folder = ? WHERE rowid = ? AND folder IS NOT ?");
  const texts = new Map<string, string>();
  for (const id of itemIds) {
    const c = (cat.get(id) as { category: string } | undefined)?.category;
    if (c === undefined) continue;
    if (!texts.has(c)) texts.set(c, folderPathText(db, c));
    up.run(texts.get(c)!, id, texts.get(c)!);
  }
}

/** Quote each term as an FTS5 string (double quotes stripped) and AND them: no user input is ever syntax. */
export function ftsMatchQuery(terms: string[]): string {
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" AND ");
}

// ── Typo tolerance ─────────────────────────────────────────────────────────

/** Only words in Latin letters and digits are corrected; CJK (and anything else) is left exactly as typed. */
const FUZZABLE = /^[\p{Script=Latin}\p{Nd}]{4,40}$/u;
/** Rows read from the vocabulary per prefix: bounds the work however large the catalogue grows. */
const VOCAB_SCAN = 5000;

/** Optimal-string-alignment distance over code-point arrays (a swap of two neighbours counts 1), or max + 1 once it can't stay within `max`. */
function osa(a: string[], b: string[], max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2]! + 1);
      cur.push(d);
      if (d < best) best = d;
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Optimal-string-alignment distance (a swap of two neighbours counts 1), or max + 1 once it can't stay within `max`. */
export function editDistance(a: string, b: string, max: number): number {
  return osa([...a], [...b], max);
}

/**
 * The normalised form a term is looked up under, or null when it can never be corrected or
 * suggested: only words in Latin letters and digits are corrected; CJK (and anything else) is
 * left exactly as typed.
 */
function fuzzable(term: string): string | null {
  const t = term.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return FUZZABLE.test(t) ? t : null;
}

/**
 * Catalogue words near a term (edit distance at most `max`), each with how many cards it is on.
 * Candidates are words that start with the term's first or second letter (so a slip anywhere but
 * the very first letter is caught, and a swap of the first two too), plus `extra` words (folder
 * names). The term itself is included when it is in the catalogue, with its own card count.
 */
function nearWords(db: DatabaseSync, t: string, max: number, extra: Iterable<string>): Map<string, number> {
  const scan = db.prepare(`SELECT term, doc FROM item_words_vocab WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ? LIMIT ${VOCAB_SCAN}`);
  const seen = new Map<string, number>();
  for (const c of new Set([t[0]!, t[1]!])) {
    const next = String.fromCodePoint(c.codePointAt(0)! + 1);
    for (const r of scan.all(c, next, t.length - max, t.length + max) as { term: string; doc: number }[]) seen.set(r.term, r.doc);
  }
  for (const w of extra) {
    const k = w.toLowerCase();
    if (!seen.has(k)) seen.set(k, 1);
  }
  return seen;
}

/** Near words, best first (edit distance, then the one on the most cards), at most `limit`. */
function rankedLatin(seen: Map<string, number>, t: string, max: number, limit = 3): { word: string; docs: number }[] {
  const scored: { word: string; docs: number; d: number }[] = [];
  for (const [w, n] of seen) {
    if (w === t || !FUZZABLE.test(w)) continue;
    const d = editDistance(t, w, max);
    if (d <= max) scored.push({ word: w, docs: n, d });
  }
  scored.sort((a, b) => a.d - b.d || b.docs - a.docs);
  return scored.slice(0, limit).map(({ word, docs }) => ({ word, docs }));
}

/** Among near words, the closest to `t` (ties: the one on the most cards), or null when none is close. */
function closest(seen: Map<string, number>, t: string, max: number): { word: string; docs: number } | null {
  return rankedLatin(seen, t, max, 1)[0] ?? null;
}

/**
 * The closest known word to a misspelt `term` (edit distance 1; 2 for terms of 8+ characters), or null.
 */
export function correctTerm(db: DatabaseSync, term: string, extra: Iterable<string> = []): string | null {
  const t = fuzzable(term);
  if (!t) return null;
  const max = t.length >= 8 ? 2 : 1;
  const c = closest(nearWords(db, t, max, extra), t, max);
  return c?.word ?? null;
}

/**
 * Cards holding the typed word but not the candidate word (whole-word counts from
 * the word vocabulary): the typed term's standalone support. The vocabulary doc
 * count can't answer this — a word like "tool" also appears in the text of the
 * "tools" cards ("a great tool for…"), so the raw count inflates until no
 * candidate can ever be twice as common. A single MATCH with NOT counts exactly
 * the cards the typed word stands on alone. (A trigram phrase count would be
 * worse, not better: "tool" matches "tools" as a substring there too.)
 */
export function standaloneDocs(db: DatabaseSync, term: string, candidate: string): number {
  const q = `${ftsMatchQuery([term])} NOT ${ftsMatchQuery([candidate])}`;
  return (db.prepare("SELECT COUNT(*) AS n FROM item_words WHERE item_words MATCH ?").get(q) as { n: number }).n;
}

/** Cards holding the CJK substring `term` but not `candidate`: the item_cjk counterpart of standaloneDocs (a trigram MATCH can't see two-character terms, so the substring table answers instead). */
export function standaloneCjkDocs(db: DatabaseSync, term: string, candidate: string): number {
  if (!hasCjkTable(db)) return 0;
  return (db.prepare("SELECT COUNT(*) AS n FROM item_cjk WHERE term = ? AND item_id NOT IN (SELECT item_id FROM item_cjk WHERE term = ?)").get(term, candidate) as { n: number }).n;
}

/**
 * The "did you mean" guard, shared by suggestTerm, suggestCjkTerm and mixed terms:
 * only when the candidate is on at least 3 cards and at least twice as many cards
 * as the typed term stands on *alone* (see standaloneDocs). The typed term must
 * also stand on at least one card of its own: otherwise the suggestion would only
 * show cards the user already sees — "轉換" on cards that all also say "轉換工"
 * must never suggest "轉換工". A rare-but-right word is never second-guessed: it
 * has to be the candidate that dominates, not merely the more common spelling of
 * a word the catalogue barely uses.
 */
function passesSuggestGuard(docs: number, ownAlone: number): boolean {
  return docs >= 3 && ownAlone >= 1 && docs >= 2 * ownAlone;
}

/**
 * A candidate shorter than the typed term is only suggested when the typed term is
 * rare (on fewer than 3 cards): an established word is never second-guessed by its
 * own prefix, so "tools" never suggests "tool", while a one-card typo like
 * "designn" still suggests "design".
 */
function allowsShorter(typedLen: number, candidateLen: number, typedDocs: number): boolean {
  return candidateLen >= typedLen || typedDocs < 3;
}

/**
 * The closest known word to a term that DID match cards, when it is probably a misspelling of a
 * far more common word — the "did you mean" suggestion, as opposed to correctTerm's silent
 * replacement of a term that matched nothing. The caller still checks the suggested query returns results.
 */
export function suggestTerm(db: DatabaseSync, term: string, extra: Iterable<string> = []): string | null {
  const t = fuzzable(term);
  if (!t) return null;
  const max = t.length >= 8 ? 2 : 1;
  const seen = nearWords(db, t, max, extra);
  const c = closest(seen, t, max);
  if (!c || c.docs < 3) return null;
  const own = standaloneDocs(db, t, c.word);
  const typedDocs = seen.get(t) ?? 0;
  if (!passesSuggestGuard(c.docs, own) || !allowsShorter([...t].length, [...c.word].length, typedDocs)) return null;
  return c.word;
}

// ── Mixed terms (Latin + CJK in one word, e.g. "PDF轉換") ─────────────────────

/** A term holding both Latin/digit and CJK-script characters: neither vocabulary covers it whole. */
export function isMixedTerm(term: string): boolean {
  return /[\p{Script=Latin}\p{Nd}]/u.test(term) && CJK_ANY.test(term);
}

export type MixedSegment = { text: string; kind: "latin" | "cjk" | "other" };

/** A term cut into its script runs: Latin/digit runs, CJK runs, and everything else kept verbatim. */
export function splitMixedTerm(term: string): MixedSegment[] {
  const out: MixedSegment[] = [];
  const re = /[\p{Script=Latin}\p{Nd}]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
  let last = 0;
  for (const m of term.matchAll(re)) {
    if (m.index! > last) out.push({ text: term.slice(last, m.index), kind: "other" });
    out.push({ text: m[0], kind: CJK_ANY.test(m[0]) ? "cjk" : "latin" });
    last = m.index! + m[0].length;
  }
  if (last < term.length) out.push({ text: term.slice(last), kind: "other" });
  return out;
}

/**
 * Ranked fixes for one run of a mixed term, best first: Latin runs in the word vocabulary,
 * CJK runs in the substring vocabulary. `suggest` applies the "did you mean" guard per run;
 * a correction takes the closest run whatever its count. At most three candidates per run:
 * the fix below only ever tries them one run at a time.
 */
function mixedOptions(db: DatabaseSync, seg: MixedSegment, extra: Iterable<string>, suggest: boolean): { word: string; docs: number }[] {
  if (seg.kind === "latin") {
    const t = fuzzable(seg.text);
    if (!t) return [];
    const max = t.length >= 8 ? 2 : 1;
    const seen = nearWords(db, t, max, extra);
    const list = rankedLatin(seen, t, max);
    if (!suggest) return list;
    const typedDocs = seen.get(t) ?? 0;
    return list.filter((c) => {
      if (c.docs < 3) return false;
      const own = standaloneDocs(db, t, c.word);
      return passesSuggestGuard(c.docs, own) && allowsShorter([...t].length, [...c.word].length, typedDocs);
    });
  }
  if (seg.kind === "cjk") {
    if (!isCjkTerm(seg.text) || !hasCjkTable(db)) return [];
    const max = [...seg.text].length >= 8 ? 2 : 1;
    const seen = nearCjkWords(db, seg.text, max);
    const list = rankedCjk(db, seen, seg.text, max);
    if (!suggest) return list;
    const typedDocs = seen.get(seg.text) ?? cjkDocs(db, seg.text);
    return list.filter((c) => {
      if (c.docs < 3) return false;
      const own = standaloneCjkDocs(db, seg.text, c.word);
      return passesSuggestGuard(c.docs, own) && allowsShorter([...seg.text].length, [...c.word].length, typedDocs);
    });
  }
  return [];
}

/**
 * A mixed term with each run fixed in its own vocabulary (Latin runs in the word
 * vocabulary, CJK runs in the substring vocabulary), or null when nothing changed. A run
 * too short to fix in either vocabulary is left exactly as typed, so "PDF轉換" can
 * become "PDF轉煥" corrected back without ever touching the "PDF". The fixed term has
 * to exist in the catalogue: the best fix for one run can be a common word that never
 * joins into a phrase with the other runs ("轉成" beats "轉換" for "轉煥", but the
 * catalogue holds "PDF轉換", not "PDF轉成"), so when the all-best fix matches nothing,
 * each changed run is retried with its next-best candidate, one run at a time.
 */
function fixMixedTerm(db: DatabaseSync, term: string, extra: Iterable<string>, suggest: boolean): string | null {
  const segs = splitMixedTerm(term);
  const options = segs.map((seg) => mixedOptions(db, seg, extra, suggest));
  const changed = segs.map((_, i) => i).filter((i) => options[i]!.length > 0);
  if (!changed.length) return null;
  const hits = db.prepare("SELECT 1 FROM item_fts WHERE item_fts MATCH ? LIMIT 1");
  const joined = (pick: Map<number, number>) =>
    segs
      .map((seg, i) => {
        const p = pick.get(i);
        return p === undefined ? seg.text : options[i]![p]!.word;
      })
      .join("");
  const best = new Map(changed.map((i) => [i, 0]));
  const first = joined(best);
  if (first !== term && hits.get(ftsMatchQuery([first]))) return first;
  for (const i of changed) {
    for (let k = 1; k < options[i]!.length; k++) {
      const pick = new Map(best);
      pick.set(i, k);
      const j = joined(pick);
      if (j !== term && hits.get(ftsMatchQuery([j]))) return j;
    }
  }
  return null;
}

/** The closest known spelling of a misspelt mixed term, or null. */
export function correctMixedTerm(db: DatabaseSync, term: string, extra: Iterable<string> = []): string | null {
  return fixMixedTerm(db, term, extra, false);
}

/** The "did you mean" spelling of a mixed term that DID match cards, or null. Same guard as suggestTerm/suggestCjkTerm, applied per run. */
export function suggestMixedTerm(db: DatabaseSync, term: string, extra: Iterable<string> = []): string | null {
  return fixMixedTerm(db, term, extra, true);
}

// ── CJK typo tolerance ───────────────────────────────────────────────────────

/**
 * Whether a term is CJK-correctable: made entirely of CJK-script characters, 2–12 of them.
 * Mixed terms (e.g. "PDF轉換") and longer phrases are left exactly as typed — the vocabulary
 * holds CJK substrings only; mixed terms go through correctMixedTerm/suggestMixedTerm instead.
 */
export function isCjkTerm(term: string): boolean {
  const chars = [...term];
  return chars.length >= CJK_MIN_LEN && chars.length <= CJK_MAX_LEN && chars.every((c) => CJK_CHAR.test(c));
}

/** How many cards a CJK term appears on (0 when the vocabulary is absent). */
export function cjkDocs(db: DatabaseSync, term: string): number {
  if (!hasCjkTable(db)) return 0;
  return (db.prepare("SELECT COUNT(*) AS n FROM item_cjk WHERE term = ?").get(term) as { n: number }).n;
}

/** The string just past every string starting with `prefix` (for prefix range scans). */
function prefixUpper(prefix: string): string {
  const chars = [...prefix];
  const last = chars[chars.length - 1]!;
  return chars.slice(0, -1).join("") + String.fromCodePoint(last.codePointAt(0)! + 1);
}

/**
 * Catalogue CJK words near `t`, each with how many cards it is on. One query per split point:
 * a word within `max` edits of `t` shares the head before the first edit or the tail after it,
 * so it is caught by the prefix scan on `term` (head) or on `rterm` (tail) at that split — the
 * longer anchor wins. Lengths run `max` either side of `t`, the way nearWords scans Latin.
 */
function nearCjkWords(db: DatabaseSync, t: string, max: number): Map<string, number> {
  const chars = [...t];
  const n = chars.length;
  const seen = new Map<string, number>();
  const byHead = db.prepare(`SELECT term, COUNT(*) AS docs FROM item_cjk WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ? GROUP BY term LIMIT ${CJK_SCAN}`);
  const byTail = db.prepare(`SELECT term, COUNT(*) AS docs FROM item_cjk WHERE rterm >= ? AND rterm < ? AND length(term) BETWEEN ? AND ? GROUP BY term LIMIT ${CJK_SCAN}`);
  for (let i = 0; i <= n; i++) {
    const head = chars.slice(0, i).join("");
    const tail = chars.slice(i + 1).join("");
    const revTail = [...tail].reverse().join("");
    const rows =
      head.length >= tail.length
        ? (byHead.all(head, prefixUpper(head), n - max, n + max) as { term: string; docs: number }[])
        : (byTail.all(revTail, prefixUpper(revTail), n - max, n + max) as { term: string; docs: number }[]);
    for (const r of rows) if (!seen.has(r.term)) seen.set(r.term, r.docs);
  }
  return seen;
}

/** Near CJK words, best first — edit distance, then whether the candidate is a word in its own right (a whole token in item_words_vocab), then length closeness, then the one on the most cards — at most `limit`. The word check matters because the vocabulary holds every substring: without it, "工具" suggests the fragment "納工具" (from "收納工具的箱子") over the real word "工具箱", the two tying on distance, length and cards. Length first matters because the vocabulary holds every prefix of the right word too — without it, "設計系統工貝" corrects to the prefix "設計系統工" instead of "設計系統工具". */
function rankedCjk(db: DatabaseSync, seen: Map<string, number>, t: string, max: number, limit = 3): { word: string; docs: number }[] {
  const ta = [...t];
  const scored: { word: string; docs: number; d: number; isWord: boolean; l: number }[] = [];
  for (const [w, n] of seen) {
    if (w === t) continue;
    const d = osa(ta, [...w], max);
    if (d > max) continue;
    scored.push({ word: w, docs: n, d, isWord: false, l: Math.abs([...w].length - ta.length) });
  }
  if (scored.length > 1) {
    const isWord = db.prepare("SELECT 1 FROM item_words_vocab WHERE term = ?");
    for (const s of scored) s.isWord = !!isWord.get(s.word);
  }
  scored.sort((a, b) => a.d - b.d || Number(b.isWord) - Number(a.isWord) || a.l - b.l || b.docs - a.docs);
  return scored.slice(0, limit).map(({ word, docs }) => ({ word, docs }));
}

/** Among near CJK words, the closest to `t` (ties: a real word first, then the closest in length, then the one on the most cards), or null when none is close. */
function closestCjk(db: DatabaseSync, seen: Map<string, number>, t: string, max: number): { word: string; docs: number } | null {
  return rankedCjk(db, seen, t, max, 1)[0] ?? null;
}

/** The closest known CJK word to a misspelt `term` (edit distance 1; 2 for terms of 8 characters), or null. */
export function correctCjkTerm(db: DatabaseSync, term: string): string | null {
  if (!isCjkTerm(term) || !hasCjkTable(db)) return null;
  const max = [...term].length >= 8 ? 2 : 1;
  return closestCjk(db, nearCjkWords(db, term, max), term, max)?.word ?? null;
}

/**
 * The closest known CJK word to a term that DID match cards, when it is probably a misspelling
 * of a far more common word — the "did you mean" suggestion, as opposed to correctCjkTerm's
 * silent replacement of a term that matched nothing. Same guard as suggestTerm.
 */
export function suggestCjkTerm(db: DatabaseSync, term: string): string | null {
  if (!isCjkTerm(term) || !hasCjkTable(db)) return null;
  const max = [...term].length >= 8 ? 2 : 1;
  const seen = nearCjkWords(db, term, max);
  const c = closestCjk(db, seen, term, max);
  if (!c || c.docs < 3) return null;
  const own = standaloneCjkDocs(db, term, c.word);
  const typedDocs = seen.get(term) ?? cjkDocs(db, term);
  if (!passesSuggestGuard(c.docs, own) || !allowsShorter([...term].length, [...c.word].length, typedDocs)) return null;
  return c.word;
}
