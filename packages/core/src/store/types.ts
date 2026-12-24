import { createHash } from "node:crypto";
import { normalizeMedia } from "../media.ts";
import type { Health, Item, Judgement, Kind, MediaRef, Suggestion, Summary, Worth } from "../types.ts";

export interface ItemRow {
  id: number;
  url: string;
  title: string;
  kind: string;
  category: string;
  worth: string;
  is_ai_tool: number;
  summary: string | null;
  judge_engine: string;
  enriched_by: string | null;
  trashed_at: string | null;
  favorite: number;
  note: string | null;
  user_placed: number;
  suggestions: string | null;
  media: string | null;
  flags: string;
  source: string;
  share_count: number;
  created_at: string;
  updated_at: string;
  health: string | null;
  health_checked_at: string | null;
  stars: number | null;
  pushed_at: string | null;
  /** 1: the page answered only over plain http (see migration 13). */
  http_only: number | null;
}

export interface Reputation {
  source: string;
  up: number;
  down: number;
  /** Laplace-smoothed share of upvotes, 0..1; 0.5 with no votes. */
  score: number;
}

export interface Folder {
  id: string;
  parent: string | null;
  /** null: a built-in shelf, shown with its translated label until renamed. */
  name: string | null;
  description: string;
  position: number;
  /** Items directly in this folder (not counting sub-folders), trash excluded. */
  count: number;
  /** Came with driftnet; false for folders the reader (or an accepted AI plan) made. */
  builtin: boolean;
  /** How often items were filed here by hand or by an agent (moves minus undone moves): higher = filed into more often. */
  uses: number;
}

export interface FolderRow {
  id: string;
  parent: string | null;
  name: string | null;
  description: string;
  position: number;
  builtin: number;
}

export class FolderError extends Error {}
/** A bulk action named an item that doesn't exist; nothing was changed. */
export class ItemError extends Error {}
/** A history version that cannot be shown or applied; `status` is the HTTP code the route answers with. */
export class HistoryError extends ItemError {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422,
  ) {
    super(message);
  }
}

/** The card fields a change can touch, grouped the way the reader thinks of them. */
export const HISTORY_GROUPS = {
  note: ["note"],
  summary: ["summary"],
  title: ["title"],
  folder: ["category", "user_placed"],
  favorite: ["favorite"],
  trashed: ["trashed_at"],
} as const;
export type HistoryField = keyof typeof HISTORY_GROUPS;
export const HISTORY_KEEP = 20;
export const HISTORY_DAYS = 180;
export interface HistoryEntry {
  v: number;
  at: string;
  actor: string;
  fields: HistoryField[];
  before: Record<string, unknown>;
}

export interface ShareEvent {
  platform: string;
  chatId: string;
  userId: string | null;
  note: string | null;
  at: string;
  sourceUrl: string | null;
}

export interface ReleaseWatch {
  itemId: number;
  repo: string;
  initialized: number;
  latestId: string | null;
  latestPublishedAt: string | null;
  latestIds: string;
  nextCheck: number;
  checkedAt: string | null;
  lastError: string | null;
  leaseId: string | null;
  leaseUntil: number;
}

export interface ReleaseEvent {
  releaseId: string;
  tag: string;
  name: string;
  url: string;
  publishedAt: string;
  body: string;
}

/** A named key for one agent. Only its sha256 is stored; the token itself is shown once, at creation. */
export interface AgentToken {
  id: string;
  name: string;
  /** read: the reading tools and routes. write: everything the admin password may do except settings. */
  scope: "read" | "write";
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** Stands in for a share note that looked like instructions aimed at an AI. */
export const NOTE_WITHHELD = "[note withheld: it looked like an instruction aimed at an AI]";

/** OAuth access tokens live an hour; the refresh token that renews them, 60 days (and rotates on every use). */
export const OAUTH_ACCESS_TTL_MS = 60 * 60_000;
export const OAUTH_REFRESH_TTL_MS = 60 * 86_400_000;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** A free-standing note: Markdown, may point at items as #12. */
export interface Note {
  id: number;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListQuery {
  /** all (default, trash excluded), favorites, trash, or inbox (not filed by hand yet, newest first). */
  view?: "all" | "favorites" | "trash" | "inbox";
  /** Only items whose last link check found one of these. */
  health?: Health[];
  q?: string;
  /** Exclude chat share notes from keyword search. */
  excludeShareNotes?: boolean;
  category?: string;
  kind?: Kind;
  minWorth?: Worth;
  /** Hide items flagged by the pollution guard or down-voted away. Default true. */
  clean?: boolean;
  since?: string;
  /** best (worth, then recent; the default) | newest | shared (most shared first). */
  sort?: "best" | "newest" | "shared";
  limit?: number;
  /** Skip this many rows (paging). */
  offset?: number;
  /**
   * The query's embedding, computed beforehand (it is async; list is not). With it, a text search fuses
   * the keyword rank and the vector rank (reciprocal-rank fusion) instead of keywords alone. Ignored for
   * the trash, the inbox and explicit sorts, and when no vectors are stored.
   */
  semantic?: { vec: Float32Array; floor?: number };
  /**
   * When a text search matches nothing, retry once with each misspelt word (4+ Latin letters, a
   * 2–12 character term made only of CJK-script characters, or a mixed Latin + CJK word, matching
   * nothing on its own) replaced by the closest word in the catalogue; `out.corrected` then says
   * what was searched instead. Default true.
   */
  fuzzy?: boolean;
}

/** RRF constant (Cormack et al.): flattens the head of each ranking so neither one dominates. */
export const RRF_K = 60;
/** At most this many vector-only candidates join a text search: it bounds the result set however low the floor is. */
export const SEMANTIC_MAX = 50;
export const DEFAULT_FLOOR = 0.35;

/** Untrusted numbers (query strings, JSON bodies) → an integer in range, never NaN. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

export const WORTH_ORDER = "CASE worth WHEN 'skip' THEN 0 WHEN 'low' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END";

/** SQL twin of isPending(). */
export const PENDING_SQL = "summary IS NULL AND worth <> 'skip' AND flags NOT LIKE '%injection%' AND flags NOT LIKE '%low-reputation%' AND trashed_at IS NULL";

/** Worth reading, not blocked, and nobody has summarised it yet. */
/** What a repo extractor already knows at ingest time. */
export interface RepoFacts {
  stars?: number;
  pushedAt?: string;
  archived?: boolean;
}

/** Bind values for (stars, pushed_at, health, health_checked_at) in that order. */
export function repoArgs(r?: RepoFacts): (string | number | null)[] {
  return [r?.stars ?? null, r?.pushedAt ?? null, r?.archived ? "archived" : null, r?.archived ? new Date().toISOString() : null];
}

export function isPending(r: ItemRow): boolean {
  return r.summary === null && r.worth !== "skip" && !/injection|low-reputation/.test(r.flags) && r.trashed_at === null;
}

export function toItem(r: ItemRow): Item {
  return {
    id: r.id,
    // The column is the https key that finds duplicates; the card shows the address that works.
    url: r.http_only === 1 ? r.url.replace(/^https:/, "http:") : r.url,
    title: r.title,
    kind: r.kind as Kind,
    category: r.category,
    worth: r.worth as Worth,
    isAiTool: r.is_ai_tool,
    summary: r.summary ? (JSON.parse(r.summary) as Summary) : null,
    judgeEngine: r.judge_engine as Judgement["engine"],
    flags: r.flags ? r.flags.split(",") : [],
    source: r.source,
    shareCount: r.share_count,
    pending: isPending(r),
    favorite: r.favorite === 1,
    ...(r.trashed_at ? { trashedAt: r.trashed_at } : {}),
    ...(r.enriched_by ? { enrichedBy: r.enriched_by } : {}),
    ...(r.note ? { note: r.note } : {}),
    suggestions: parseSuggestions(r.suggestions),
    media: parseMedia(r.media),
    placed: r.user_placed === 1,
    health: (r.health as Health | null) ?? null,
    healthCheckedAt: r.health_checked_at ?? null,
    stars: r.stars ?? null,
    pushedAt: r.pushed_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function parseMedia(raw: string | null): MediaRef[] {
  if (!raw) return [];
  try {
    return normalizeMedia(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function parseSuggestions(raw: string | null): Suggestion[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as Suggestion[];
    return Array.isArray(v) ? v.filter((s) => s && typeof s.folder === "string").slice(0, 3) : [];
  } catch {
    return [];
  }
}

export interface NoteRow {
  id: number;
  title: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export function toNote(r: NoteRow): Note {
  return { id: r.id, title: r.title, body: r.body, createdAt: r.created_at, updatedAt: r.updated_at };
}
