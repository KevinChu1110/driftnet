import { canonicalize } from "./url.ts";
import type { Store } from "./store.ts";
import type { Item } from "./types.ts";

/**
 * A read-only health check of the local catalogue. It reads what is already stored (titles, URLs, summaries, folders,
 * the last link check) and never opens a connection, so "suspect link" means the periodic checker already saw it fail.
 */
export interface LintCard {
  id: number;
  title: string;
  url: string;
}

export interface LintReport {
  /** Cards that are one page: the same canonical URL (`reason: "url"`) or the same or nearly the same title (`"title"`). */
  duplicates: { reason: "url" | "title"; cards: LintCard[] }[];
  /** Cards with no summary. `pending` ones are still waiting for a model or an agent, so they are likely to get one. */
  noSummary: (LintCard & { pending: boolean })[];
  /** Folders you made (not built-in shelves) with no cards in them or below. */
  emptyFolders: { id: string; name: string; parent: string | null }[];
  /** Cards whose last link check said dead or moved, or whose address is not a web address. */
  suspectLinks: (LintCard & { reason: "dead" | "moved" | "invalid-url"; checkedAt: string | null })[];
  counts: { cards: number; duplicates: number; noSummary: number; emptyFolders: number; suspectLinks: number };
}

/** Lower-case, punctuation and spacing removed: "Foo Bar!" and "foo-bar" are the same title. */
export function titleKey(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

const tokens = (title: string): Set<string> => new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

function jaccard(a: Set<string>, b: Set<string>): number {
  let both = 0;
  for (const t of a) if (b.has(t)) both++;
  return both / (a.size + b.size - both || 1);
}

/** Pairwise title comparison is quadratic, so beyond this many cards only identical titles are grouped. */
const NEAR_LIMIT = 3000;
const NEAR_SIMILARITY = 0.85;

const card = (i: Item): LintCard => ({ id: i.id, title: i.summary?.name || i.title || i.url, url: i.url });

/** Union-find over card ids, so a chain of near matches ends up as one group. */
function groups(pairs: [number, number][]): number[][] {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while ((parent.get(r) ?? r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  for (const [a, b] of pairs) parent.set(find(a), find(b));
  const out = new Map<number, number[]>();
  for (const id of new Set(pairs.flat())) {
    const r = find(id);
    out.set(r, [...(out.get(r) ?? []), id]);
  }
  return [...out.values()].map((g) => g.sort((a, b) => a - b));
}

export function lintCatalogue(store: Store, opts: { limit?: number } = {}): LintReport {
  const cap = opts.limit ?? 200;
  const items: Item[] = [];
  for (let offset = 0; ; offset += 500) {
    // Cards flagged for prompt injection or voted away stay hidden here, as everywhere an agent can read.
    const page = store.list({ view: "all", clean: true, limit: 500, offset, sort: "newest", fuzzy: false });
    items.push(...page);
    if (page.length < 500) break;
  }
  const byId = new Map(items.map((i) => [i.id, i]));

  // Duplicates: by canonical URL first, then by title among the cards not already grouped.
  const duplicates: LintReport["duplicates"] = [];
  const byUrl = new Map<string, Item[]>();
  for (const i of items) {
    const key = canonicalize(i.url) ?? i.url;
    byUrl.set(key, [...(byUrl.get(key) ?? []), i]);
  }
  const grouped = new Set<number>();
  for (const list of byUrl.values()) {
    if (list.length < 2) continue;
    duplicates.push({ reason: "url", cards: list.map(card) });
    for (const i of list) grouped.add(i.id);
  }
  const titled = items.filter((i) => !grouped.has(i.id) && titleKey(i.summary?.name || i.title).length >= 6);
  const pairs: [number, number][] = [];
  const exact = new Map<string, Item[]>();
  for (const i of titled) {
    const k = titleKey(i.summary?.name || i.title);
    exact.set(k, [...(exact.get(k) ?? []), i]);
  }
  for (const list of exact.values()) for (let k = 1; k < list.length; k++) pairs.push([list[0]!.id, list[k]!.id]);
  if (titled.length <= NEAR_LIMIT) {
    const sets = titled.map((i) => tokens(i.summary?.name || i.title));
    for (let a = 0; a < titled.length; a++) {
      if (sets[a]!.size < 3) continue; // two-word titles are too easily alike
      for (let b = a + 1; b < titled.length; b++) {
        if (sets[b]!.size < 3) continue;
        if (jaccard(sets[a]!, sets[b]!) >= NEAR_SIMILARITY) pairs.push([titled[a]!.id, titled[b]!.id]);
      }
    }
  }
  for (const g of groups(pairs)) duplicates.push({ reason: "title", cards: g.map((id) => card(byId.get(id)!)) });

  const noSummary = items.filter((i) => !i.summary).map((i) => ({ ...card(i), pending: i.pending }));

  const folders = store.folders();
  const total = new Map<string, number>();
  const sum = (id: string): number => {
    if (total.has(id)) return total.get(id)!;
    total.set(id, 0); // guards a (corrupt) cycle
    const n = (folders.find((f) => f.id === id)?.count ?? 0) + folders.filter((f) => f.parent === id).reduce((s, c) => s + sum(c.id), 0);
    total.set(id, n);
    return n;
  };
  const emptyFolders = folders.filter((f) => !f.builtin && sum(f.id) === 0).map((f) => ({ id: f.id, name: f.name ?? f.id, parent: f.parent }));

  const suspectLinks: LintReport["suspectLinks"] = [];
  for (const i of items) {
    if (!canonicalize(i.url)) suspectLinks.push({ ...card(i), reason: "invalid-url", checkedAt: null });
    else if (i.health === "dead" || i.health === "moved") suspectLinks.push({ ...card(i), reason: i.health, checkedAt: i.healthCheckedAt ?? null });
  }

  const counts = { cards: items.length, duplicates: duplicates.length, noSummary: noSummary.length, emptyFolders: emptyFolders.length, suspectLinks: suspectLinks.length };
  return {
    duplicates: duplicates.slice(0, cap),
    noSummary: noSummary.slice(0, cap),
    emptyFolders: emptyFolders.slice(0, cap),
    suspectLinks: suspectLinks.slice(0, cap),
    counts,
  };
}

/** The report as plain text for a terminal. */
export function formatLint(r: LintReport): string {
  const line = (c: LintCard) => `  #${c.id} ${c.title}`;
  const out = [`${r.counts.cards} cards checked (nothing was fetched; link health is from the last periodic check).`];
  if (r.duplicates.length) {
    out.push("", `Duplicates (${r.counts.duplicates}):`);
    for (const d of r.duplicates) out.push(` ${d.reason === "url" ? "same address" : "same title"}:`, ...d.cards.map(line));
  }
  if (r.noSummary.length) out.push("", `No summary (${r.counts.noSummary}):`, ...r.noSummary.map((c) => `${line(c)}${c.pending ? " (waiting for a model)" : ""}`));
  if (r.emptyFolders.length) out.push("", `Empty folders (${r.counts.emptyFolders}):`, ...r.emptyFolders.map((f) => `  ${f.id} ${f.name}`));
  if (r.suspectLinks.length) out.push("", `Suspect links (${r.counts.suspectLinks}):`, ...r.suspectLinks.map((c) => `${line(c)} [${c.reason}] ${c.url}`));
  if (!r.duplicates.length && !r.noSummary.length && !r.emptyFolders.length && !r.suspectLinks.length) out.push("", "Nothing to tidy.");
  const cut = r.counts.duplicates > r.duplicates.length || r.counts.noSummary > r.noSummary.length || r.counts.emptyFolders > r.emptyFolders.length || r.counts.suspectLinks > r.suspectLinks.length;
  if (cut) out.push("", "(lists are cut at the first entries; use --json --limit N for more)");
  return out.join("\n");
}
