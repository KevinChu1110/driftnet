import { guard } from "./guard.ts";
import { attrs, Needle, stripTags, Tags } from "./html.ts";
import { categoryLabel, LOCALES } from "./i18n.ts";
import { isPackJson, parsePack, privateHost, sameCard, type PackFolder, type PackItem, type ParsedPack } from "./pack.ts";
import { stripInvisible } from "./guard.ts";
import type { Pipeline } from "./pipeline.ts";
import { type Folder, FolderError, type Store } from "./store.ts";
import type { Item } from "./types.ts";
import { canonicalize, extractUrls } from "./url.ts";

/**
 * Bring bookmarks in from other tools. Small hand-written parsers, no dependencies:
 * a browser's bookmarks file (Netscape HTML), Pocket (HTML or CSV), Raindrop (CSV or HTML), Omnivore (JSON), Readwise Reader (CSV),
 * a JSON list like the one `GET /api/items` returns, or any text with links in it.
 */
export type ImportFormat = "html" | "pocket" | "raindrop" | "omnivore" | "readwise" | "json" | "text" | "pack";
export const IMPORT_FORMATS: readonly ImportFormat[] = ["html", "pocket", "raindrop", "omnivore", "readwise", "json", "text", "pack"];
/** Most links one import takes; the rest are left out and reported. */
export const IMPORT_CAP = 5000;

export interface ImportEntry {
  url: string;
  title?: string;
  note?: string;
  /** The bookmark folders it sat in, outermost first. */
  folderPath?: string[];
  /** ISO time the bookmark was made (read from the file; the catalogue stamps its own). */
  addedAt?: string;
  /** A card from a folder pack: already summarised, so it is stored as given and no model is called. */
  pack?: PackItem;
}

// ---------- small helpers ----------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1]!.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const text = (html: string) => decode(stripTags(html, "")).replace(/\s+/g, " ").trim();
const clean = (s: unknown): string | undefined => (typeof s === "string" && s.trim() ? s.trim() : undefined);

/** Seconds (or milliseconds) since 1970, or any date string → ISO; undefined if it isn't a date. */
function isoTime(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  let d: Date;
  if (typeof v === "number" || /^\d{9,13}$/.test(String(v).trim())) {
    const n = Number(v);
    d = new Date(n < 1e11 ? n * 1000 : n);
  } else d = new Date(String(v));
  return Number.isNaN(d.getTime()) || d.getFullYear() < 1990 || d.getFullYear() > 2100 ? undefined : d.toISOString();
}

const tagAttrs = (raw: string): Record<string, string> => Object.fromEntries(Object.entries(attrs(raw)).map(([k, v]) => [k, decode(v)]));

/** The browser's own top-level folders say nothing about where the reader put a bookmark. */
const ROOT_FOLDER = /^(bookmarks( bar| menu| toolbar)?|favorites( bar)?|other bookmarks|mobile bookmarks|書籤列|書籤選單|書籤工具列|其他書籤|我的最愛)$/i;

// ---------- Netscape bookmarks / Pocket HTML ----------

export function parseHtml(html: string): ImportEntry[] {
  const out: ImportEntry[] = [];
  const stack: (string | null)[] = [];
  let pending: string | null = null;
  let last: ImportEntry | undefined;
  // A linear walk (html.ts): a bookmark file is the reader's own, but a tag that never closes should still not stall the server.
  const scan = new Tags(html);
  // A folder name or a title is read when its tag closes (a title also ends at the next link), so no text is read twice.
  let nameFrom = -1;
  let open: { entry: ImportEntry; from: number } | undefined;
  // Nesting beyond any real bookmark tree is counted, not kept: every bookmark carries its whole path.
  const MAX_DEPTH = 50;
  let deeper = 0;
  const ddEnd = /<(dt|\/dl|dd|h3)\b/gi;
  for (let t = scan.next(0); t; t = scan.next(t.end)) {
    const { name: tag, closing: close } = t;
    if (tag === "dl" || tag === "ul") {
      if (close) {
        if (deeper) deeper--;
        else stack.pop();
      } else {
        if (stack.length < MAX_DEPTH) stack.push(pending);
        else deeper++;
        pending = null;
      }
    } else if (tag === "h3") {
      if (!close) pending = null;
      else if (nameFrom >= 0) pending = text(html.slice(nameFrom, t.start)) || null;
      nameFrom = close ? -1 : t.end;
    } else if (tag === "a") {
      if (open) {
        const title = text(html.slice(open.from, t.start));
        if (title) open.entry.title = title;
        open = undefined;
      }
      if (close) continue;
      const a = tagAttrs(t.raw);
      if (!a.href) continue;
      const folders = stack.filter((f): f is string => !!f);
      if (folders.length && ROOT_FOLDER.test(folders[0]!)) folders.shift();
      last = {
        url: a.href,
        ...(folders.length ? { folderPath: folders } : {}),
        ...(isoTime(a.add_date ?? a.time_added) ? { addedAt: isoTime(a.add_date ?? a.time_added)! } : {}),
      };
      out.push(last);
      open = { entry: last, from: t.end };
    } else if (tag === "dd" && !close && last) {
      // Netscape: the description of the bookmark just above.
      ddEnd.lastIndex = t.end;
      const end = ddEnd.exec(html)?.index ?? html.length;
      const note = text(html.slice(t.end, end));
      if (note) last.note = note;
    }
  }
  return out;
}

// ---------- CSV ----------

/** RFC 4180-ish: quoted fields may hold commas, doubled quotes and line breaks; CRLF or LF; a leading BOM is ignored. */
export function parseCsv(src: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = src.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

/**
 * Pocket (title,url,time_added,tags,status), Raindrop (id,title,note,excerpt,url,folder,tags,created,…) and
 * Readwise Reader (Title,Author,Source,URL,Document tags,Saved date,…): columns are found by name.
 */
export function parseCsvBookmarks(src: string): ImportEntry[] {
  const [head, ...rows] = parseCsv(src);
  if (!head) return [];
  const col = (...names: string[]) => head.findIndex((h) => names.includes(h.trim().toLowerCase()));
  const iUrl = col("url", "link", "href", "source url");
  if (iUrl < 0) return [];
  const iTitle = col("title", "name");
  const iNote = col("note", "notes");
  const iFolder = col("folder", "collection");
  const iTime = col("time_added", "created", "date", "added", "saved date");
  const out: ImportEntry[] = [];
  for (const r of rows) {
    const url = clean(r[iUrl]);
    if (!url) continue;
    const title = iTitle >= 0 ? clean(r[iTitle]) : undefined;
    const note = iNote >= 0 ? clean(r[iNote]) : undefined;
    const folder = iFolder >= 0 ? clean(r[iFolder]) : undefined;
    const at = iTime >= 0 ? isoTime(r[iTime]?.trim()) : undefined;
    out.push({ url, ...(title ? { title } : {}), ...(note ? { note } : {}), ...(folder ? { folderPath: [folder] } : {}), ...(at ? { addedAt: at } : {}) });
  }
  return out;
}

// ---------- JSON ----------

/** A list of objects, or `{ items: [...] }`: the shape the items API and exports use. A folder is `folderPath: []`, or `folder` / `path` as "A › B" or "A/B". */
export function parseJson(src: string): ImportEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(src);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : Array.isArray((data as { items?: unknown })?.items) ? (data as { items: unknown[] }).items : [];
  const out: ImportEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (o.state === "DELETED") continue; // Omnivore keeps deleted articles in its export
    const url = clean(o.url);
    if (!url) continue;
    const summary = o.summary && typeof o.summary === "object" ? (o.summary as { name?: unknown }) : undefined;
    const title = clean(o.title) ?? clean(summary?.name);
    const note = clean(o.note);
    const fp = Array.isArray(o.folderPath)
      ? o.folderPath.map(clean).filter((x): x is string => !!x)
      : ((clean(o.folder) ?? clean(o.path))
          ?.split(/[›/>]/)
          .map((x) => x.trim())
          .filter(Boolean) ?? []);
    const at = isoTime(o.addedAt ?? o.savedAt ?? o.createdAt ?? o.created_at ?? o.added);
    out.push({ url, ...(title ? { title } : {}), ...(note ? { note } : {}), ...(fp.length ? { folderPath: fp } : {}), ...(at ? { addedAt: at } : {}) });
  }
  return out;
}

// ---------- plain text / Markdown ----------

export function parseText(src: string): ImportEntry[] {
  const titles = new Map<string, string>();
  const link = /\[([^\]\n]{1,200})\]\((https?:\/\/[^)\s]+)/g;
  for (let m = link.exec(src); m; m = link.exec(src)) {
    if (src[link.lastIndex] !== ")") {
      // Never closed. Any other link inside this address runs into the same end, so go on near it (a title is at most 200 characters).
      link.lastIndex = Math.max(m.index + 1, link.lastIndex - 201);
      continue;
    }
    const url = canonicalize(m[2]!);
    if (url && !titles.has(url)) titles.set(url, m[1]!.trim());
  }
  return extractUrls(src).map((url) => ({ url, ...(titles.has(url) ? { title: titles.get(url)! } : {}) }));
}

// ---------- detection and the front door ----------

/** Whether a tag of one of these names is in the text (with that attribute, if given). One pass, also over tags that never close. */
function hasTag(html: string, names: string[], attr?: string): boolean {
  const scan = new Tags(html);
  for (let t = scan.next(0); t; t = scan.next(t.end)) if (!t.closing && names.includes(t.name) && (!attr || attr in attrs(t.raw))) return true;
  return false;
}

export function detectFormat(src: string): ImportFormat {
  const head = src.replace(/^﻿/, "").trimStart();
  if (/^[[{]/.test(head)) {
    try {
      const data = JSON.parse(head);
      if (isPackJson(data)) return "pack";
      // Omnivore's metadata_*.json: a list of articles with a slug and a savedAt.
      const first = Array.isArray(data) ? data[0] : undefined;
      return first && typeof first === "object" && "slug" in first && "savedAt" in first ? "omnivore" : "json";
    } catch {
      /* maybe text that starts with a bracket */
    }
  }
  if (hasTag(head.slice(0, 200_000), ["dt", "a"]) && hasTag(head, ["a"], "href")) return /\btime_added\s*=/i.test(head) ? "pocket" : "html";
  const first = head
    .split(/\r?\n/, 1)[0]!
    .toLowerCase()
    .split(",")
    .map((h) => h.trim().replace(/^"|"$/g, ""));
  if (first.length > 1 && first.includes("url")) {
    return first.includes("time_added") ? "pocket" : first.includes("saved date") || first.includes("document tags") ? "readwise" : "raindrop";
  }
  return "text";
}

export function parseImport(content: string, format: ImportFormat | "auto" = "auto"): { format: ImportFormat; entries: ImportEntry[]; pack?: ParsedPack } {
  const f = format === "auto" ? detectFormat(content) : format;
  if (f === "pack") {
    const pack = parsePack(content);
    return { format: f, pack, entries: pack.pack.items.map((p) => ({ url: p.url, title: p.name, folderPath: p.folder, pack: p })) };
  }
  const entries =
    f === "json" || f === "omnivore"
      ? parseJson(content)
      : f === "html"
        ? parseHtml(content)
        : f === "text"
          ? parseText(content)
          : // Pocket and Raindrop each come as CSV or (Pocket) HTML.
            hasTag(content, ["a"], "href")
            ? parseHtml(content)
            : parseCsvBookmarks(content);
  return { format: f, entries };
}

// ---------- plan and run ----------

export interface ImportPlan {
  /** Links to ingest: canonical, unique, new to the catalogue. */
  entries: (ImportEntry & { url: string })[];
  /** Repeats inside the file, and links the catalogue already has. */
  duplicates: number;
  /** Not http(s), not a link, private or local addresses, or over the cap. */
  skipped: number;
  capped: boolean;
}

/**
 * The card a pack's card already is here, if any. A pack lists a card under the link it recommends, so a card with the same
 * words that recommends the link is the same one: the pack was made from this catalogue, or was taken in before.
 */
function findPacked(store: Pick<Store, "findByUrl" | "recommending">): (p: PackItem) => Item | null {
  let recommending: { link: string | null; card: Item }[] | undefined;
  return (p) => {
    const url = canonicalize(p.url);
    const exact = url ? store.findByUrl(url) : null;
    if (exact) return exact;
    if (p.primary_url) {
      const under = store.findByUrl(canonicalize(p.primary_url) ?? p.primary_url);
      return under && sameCard(under, p) ? under : null;
    }
    recommending ??= store.recommending().map((card) => ({ link: canonicalize(card.summary!.primaryUrl!), card }));
    return recommending.find((r) => r.link === url && sameCard(r.card, p))?.card ?? null;
  };
}

export function planImport(store: Pick<Store, "findByUrl" | "recommending">, parsed: ImportEntry[], cap = IMPORT_CAP): ImportPlan {
  const packed = findPacked(store);
  const seen = new Set<string>();
  const entries: ImportPlan["entries"] = [];
  let duplicates = 0,
    skipped = 0,
    capped = false;
  for (const e of parsed) {
    const url = canonicalize(e.url);
    if (!url || privateHost(url)) {
      skipped++;
      continue;
    }
    if (seen.has(url)) {
      duplicates++;
      continue;
    }
    seen.add(url);
    if (e.pack ? packed(e.pack) : store.findByUrl(url)) {
      duplicates++;
      continue;
    }
    if (entries.length >= cap) {
      skipped++;
      capped = true;
      continue;
    }
    entries.push({ ...e, url });
  }
  return { entries, duplicates, skipped, capped };
}

export interface ImportProgress {
  total: number;
  done: number;
  added: number;
  already: number;
  failed: number;
  /** The first 10 failures, as "url: reason". */
  errors: string[];
}

export const IMPORT_FOLDER = "Imported";

/** A pack's names come without invisible characters (guard.ts); Persian folder names, for one, have them. */
const plainName = (name: string): string => stripInvisible(name).trim().toLowerCase();

/** Whether a folder goes by this name. A built-in one goes by its id and its label in every language: the names createFolder refuses next to it. */
const isNamed = (f: Folder, name: string): boolean => (f.name ? [f.name] : [f.id, ...LOCALES.map((l) => categoryLabel(f.id, l))]).some((n) => plainName(n) === plainName(name));

/** The folder of this name under `parent`; one the reader named comes before a built-in one. */
function findFolder(store: Store, parent: string | null, name: string): Folder | undefined {
  const found = store.folders().filter((f) => (f.parent ?? null) === parent && isNamed(f, name));
  return found.find((f) => f.name) ?? found[0];
}

/** Finds or makes IMPORT_FOLDER › A › B, reusing a folder of that name under the same parent. */
export function importFolder(store: Store, path: string[]): string {
  let parent: string | null = null;
  for (const raw of [IMPORT_FOLDER, ...path]) {
    const name = raw.trim().slice(0, 60);
    if (!name || /^\.+$/.test(name)) continue;
    const found = findFolder(store, parent, name);
    try {
      parent = found?.id ?? store.createFolder({ name, parent }).id;
    } catch (err) {
      // A name the folder tree refuses: file under what we have so far.
      if (!(err instanceof FolderError)) throw err;
      break;
    }
  }
  return parent ?? "other";
}

/** Ingest every entry two at a time. A link whose page can't be fetched still becomes an item; only a throw counts as failed. */
export async function runImport(
  dn: { pipeline: Pick<Pipeline, "ingest">; store: Store },
  entries: ImportEntry[],
  opts: { folders?: "keep" | "none" } = {},
  progress: ImportProgress = { total: entries.length, done: 0, added: 0, already: 0, failed: 0, errors: [] },
): Promise<ImportProgress> {
  const keep = opts.folders === "keep";
  const folderIds = new Map<string, string>();
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < entries.length; i = next++) {
      const e = entries[i]!;
      try {
        const note = [e.title, e.note].filter(Boolean).join(" — ").slice(0, 600);
        const title = guard(e.title ?? "")
          .text.replace(/\s+/g, " ")
          .trim()
          .slice(0, 300);
        // Some apps write the address where there was no title.
        const named = title && !/^https?:\/\//i.test(title);
        const r = await dn.pipeline.ingest(e.url, { platform: "import", chatId: "import", ...(note ? { note } : {}), ...(named ? { title } : {}) });
        if (r.cached) progress.already++;
        else progress.added++;
        // A card that was here already and that the reader filed by hand stays where it is.
        if (keep && e.folderPath?.length && !(r.cached && r.item.placed)) {
          const key = e.folderPath.join("\u0000");
          let id = folderIds.get(key);
          if (!id) {
            id = importFolder(dn.store, e.folderPath);
            folderIds.set(key, id);
          }
          // The reader's own placement: automatic sorting leaves it alone.
          dn.store.moveItems([r.item.id], id, "import");
        }
      } catch (err) {
        progress.failed++;
        if (progress.errors.length < 10) progress.errors.push(`${e.url}: ${(err as Error).message}`.slice(0, 300));
      }
      progress.done++;
    }
  };
  await Promise.all([worker(), worker()]);
  return progress;
}

// ---------- folder packs ----------

/** Finds or makes a folder of this name under `parent` (case-insensitive), so importing a pack twice reuses its folders. */
function findOrMake(store: Store, parent: string | null, name: string, description: string): string | null {
  const found = findFolder(store, parent, name);
  if (found) return found.id;
  try {
    return store.createFolder({ name, description, parent }).id;
  } catch (err) {
    // A name the tree refuses: keep what we have so far.
    if (!(err instanceof FolderError)) throw err;
    return null;
  }
}

/**
 * Take a pack in: the folder tree under a top-level folder named after the pack (existing folders of the
 * same name are reused, built-in ones too), the cards stored exactly as the pack summarised them. No page is
 * fetched and no model is called. A link the catalogue already has keeps its own summary; it is only filed into
 * the pack's folder if it was never filed anywhere by hand. Importing the same pack again, or into the catalogue
 * it came from, changes nothing (but for cards more than 8 folders deep: a pack keeps 8).
 */
export function runPackImport(store: Store, parsed: ParsedPack, progress: ImportProgress): ImportProgress {
  const { pack } = parsed;
  const ids = new Map<string, string>();
  const packed = findPacked(store);
  const mine = new Map(store.folders().map((f) => [f.id, f]));
  /** The card is in a folder of the pack's name and path, wherever that sits (a pack can be made from a sub-folder, or be given another name). */
  const inPlace = (category: string, path: string[]): boolean => {
    let at = mine.get(category);
    const below: Folder[] = [];
    while (at && !isNamed(at, pack.name) && !isNamed(at, pack.folders.name)) {
      below.push(at);
      at = at.parent ? mine.get(at.parent) : undefined;
    }
    if (!at || below.length < path.length || (below.length > path.length && path.length < 8)) return false;
    const actual = below.slice(-path.length).reverse();
    return path.every((name, i) => isNamed(actual[i]!, name));
  };
  const walk = (f: PackFolder, parent: string, path: string[]) => {
    for (const c of f.children) {
      const id = findOrMake(store, parent, c.name, c.description) ?? parent;
      ids.set([...path, c.name].join("\u0000"), id);
      walk(c, id, [...path, c.name]);
    }
  };
  // The pack's folders are made when the first card needs one: a pack whose cards all stay where they are leaves the tree alone.
  let root: string | undefined;
  const makeFolders = (): string => {
    root = findOrMake(store, null, pack.name, pack.description) ?? "other";
    walk(pack.folders, root, []);
    return root;
  };
  const folderFor = (path: string[]): string => {
    let id = root ?? makeFolders();
    // A path the tree doesn't list (hand-edited pack): make the folders it needs.
    for (let i = 0; i < path.length; i++) {
      const key = path.slice(0, i + 1).join("\u0000");
      let next = ids.get(key);
      if (!next) {
        next = findOrMake(store, id, path[i]!, "") ?? id;
        ids.set(key, next);
      }
      id = next;
    }
    return id;
  };
  store.transaction(() => {
    if (!pack.items.length) makeFolders();
    for (const p of pack.items) {
      progress.done++;
      try {
        const url = canonicalize(p.url);
        if (!url || privateHost(url)) {
          progress.failed++;
          continue;
        }
        const existing = packed(p);
        if (existing) {
          progress.already++;
          if (!existing.placed && !existing.trashedAt && !inPlace(existing.category, p.folder)) store.moveItems([existing.id], folderFor(p.folder), "pack");
          continue;
        }
        const folder = folderFor(p.folder);
        const hasSummary = !!(p.one_liner || p.highlights.length);
        const item = store.upsert({
          url,
          aliases: [],
          title: p.name,
          judgement: { isAiTool: 0.5, category: folder, kind: p.kind, worth: p.worth, engine: "pack", confidence: 1 },
          summary: hasSummary
            ? {
                name: p.name,
                oneLiner: p.one_liner,
                highlights: p.highlights,
                useCases: [],
                tags: p.tags,
                ...(p.demo ? { demo: p.demo } : {}),
                ...(p.why ? { why: p.why } : {}),
                ...(p.try_it ? { tryIt: p.try_it } : {}),
                ...(p.primary_url && !privateHost(p.primary_url) ? { primaryUrl: p.primary_url } : {}),
              }
            : null,
          flags: [],
          source: "pack",
          httpOnly: p.url.startsWith("http:"),
          ...(p.media?.length ? { media: p.media } : {}),
        });
        store.moveItems([item.id], folder, "pack");
        progress.added++;
      } catch (err) {
        progress.failed++;
        if (progress.errors.length < 10) progress.errors.push(`${p.url}: ${(err as Error).message}`.slice(0, 300));
      }
    }
  });
  return progress;
}
