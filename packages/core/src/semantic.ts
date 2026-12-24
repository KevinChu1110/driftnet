import { createHash } from "node:crypto";
import { createEmbedder, embedChoice, EmbedConfigError, type Embedder, type FetchLike } from "./llm/embed.ts";
import { categoryLabel, resolveLocale, type Locale } from "./i18n.ts";
import { DEFAULT_FLOOR, type Store } from "./store.ts";
import type { Item } from "./types.ts";

/** What gets embedded is small on purpose: a few hundred characters per item, so it is fast and cheap. */
export const EMBED_TEXT_MAX = 400;

/**
 * The text an item is embedded from. Only what already went to the summarizer (name, one-liner, tags,
 * highlights, title, the URL's host). The reader's own note is added ONLY for an endpoint on this
 * machine; chat text is never embedded, and nothing private goes to a cloud embedder.
 */
export function embedText(item: Item, opts: { includeNote: boolean; folder?: string }): string {
  const s = item.summary;
  let host = "";
  try {
    host = new URL(item.url).hostname.replace(/^www\./, "");
  } catch {
    /* not a URL */
  }
  const name = s?.name || item.title;
  // Contextual prefix: where the card sits and what it is in one sentence, so a short card is not judged on its words alone.
  // The one-liner moves into the prefix instead of being said twice.
  const lead = s?.oneLiner ?? "";
  const prefix = opts.folder !== undefined ? [opts.folder && lead ? `${opts.folder}: ${lead}` : opts.folder || lead] : [];
  const parts = [
    ...prefix,
    name,
    ...(opts.folder !== undefined ? [] : [s?.oneLiner]),
    s?.tags?.length ? s.tags.join(", ") : "",
    ...(s?.highlights ?? []).slice(0, 3),
    item.title !== name ? item.title : "",
    host,
    opts.includeNote ? (item.note ?? "").slice(0, 120) : "",
  ].filter((p): p is string => !!p?.trim());
  return parts.join(". ").replace(/\s+/g, " ").slice(0, EMBED_TEXT_MAX);
}

/**
 * DRIFTNET_EMBED_CONTEXT=on (or 1, true, yes) leads each card's embedded text with its folder and one-liner. Off by
 * default: it re-embeds every card once, sends folder names to a cloud embedder, and the similarity floor was only
 * measured on the plain text.
 */
export const contextualEmbedding = (env: NodeJS.ProcessEnv): boolean => /^(on|1|true|yes)$/i.test(env.DRIFTNET_EMBED_CONTEXT?.trim() ?? "");

const settingsOf = (env: NodeJS.ProcessEnv): string => JSON.stringify(Object.entries(env).sort());

const hashOf = (model: string, text: string) => createHash("sha256").update(`${model}\n${text}`).digest("hex").slice(0, 24);

export interface SemanticOptions {
  /** Longest a search waits for the query's embedding before falling back to keywords (default 1500 ms). */
  queryTimeoutMs?: number;
  /** Items per embedding request in the background queue (default 16). */
  batch?: number;
  /** Cache of recent query embeddings (default 200). */
  cacheSize?: number;
  /** After a failed call, no query embedding is attempted for this long (default 30 s) so search stays fast. */
  cooldownMs?: number;
  /** Uncached query embeddings allowed per minute, process-wide (default 30); beyond it search is keyword-only. */
  queriesPerMinute?: number;
  fetch?: FetchLike;
  log?: (line: string) => void;
}

/**
 * Optional semantic search: item vectors computed in the background, one query vector per search.
 * Every failure path degrades to plain keyword search; nothing here can block ingest or a reply.
 */
export class Semantic {
  private embedder: Embedder | undefined;
  private floorOverride: number | undefined;
  private readonly queue = new Set<number>();
  private running: Promise<void> | null = null;
  private retryAt = 0;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;
  private coolUntil = 0;
  private readonly cache = new Map<string, Float32Array>();
  private readonly opts: Required<Omit<SemanticOptions, "fetch" | "log">> & Pick<SemanticOptions, "fetch" | "log">;
  private generation = 0;
  private readonly inflight = new Map<string, Promise<{ vec: Float32Array; floor: number } | null>>();
  private tokens: number;
  private refilled = Date.now();
  /** Embed with the folder + one-liner prefix: set from DRIFTNET_EMBED_CONTEXT by configure() (off unless turned on); an embedder installed with use() alone stays plain. */
  private contextual = false;
  private locale: Locale = "en";

  constructor(
    private readonly store: Store,
    opts: SemanticOptions = {},
  ) {
    this.opts = { queryTimeoutMs: 1500, batch: 16, cacheSize: 200, cooldownMs: 30_000, queriesPerMinute: 30, ...opts };
    this.tokens = this.opts.queriesPerMinute;
    store.onIndexed = (id) => this.enqueue(id);
  }

  /**
   * Search with the vectors another process makes (an agent's stdio server next to the running driftnet): only queries
   * are embedded here. Stored vectors are never dropped or replaced, and a card changed here is left for that process.
   */
  private queryOnly = false;
  /** Query-only: how to read the settings again, and the choice in use. */
  private reload: (() => NodeJS.ProcessEnv) | undefined;
  private choice: string | undefined;
  /** The settings configure() read last, to notice a change. There are keys in it: only ever compared, never logged or stored. */
  private settings = "";
  private configuredAt = 0;
  private following: Promise<void> | undefined;

  /** True once configure() has run (the server started it); reconfigure() then keeps it in step with the settings. */
  configured = false;

  get enabled(): boolean {
    return !!this.embedder;
  }
  get label(): string {
    return this.embedder?.label ?? "off";
  }
  /** Cosine similarity a vector-only hit needs to join a search (setting, else the model's default). */
  get floor(): number {
    return this.floorOverride ?? this.embedder?.floor ?? DEFAULT_FLOOR;
  }

  /** Cards like this one: vectors need to be this similar (0.15 stricter than a search hit). */
  related(id: number, limit = 5): { id: number; name: string }[] {
    return this.store.related(id, limit, this.floor + 0.15);
  }

  /** (Re)read settings; returns the startup line. Safe to call again when the settings page saves (the options are kept). */
  async configure(env: NodeJS.ProcessEnv, opts: { queryOnly?: boolean; reload?: () => NodeJS.ProcessEnv } = {}): Promise<string> {
    this.configured = true;
    if (opts.queryOnly !== undefined) this.queryOnly = opts.queryOnly;
    if (opts.reload) this.reload = opts.reload;
    this.settings = settingsOf(env);
    this.configuredAt = Date.now();
    const choice = embedChoice(env);
    // First, so agents stop using the old provider at once, not after a look for a local one.
    if (!this.queryOnly) this.store.setState("embed_choice", choice);
    let embedder: Embedder | undefined;
    let problem = "";
    try {
      embedder = await createEmbedder(env, this.opts.fetch ? { fetch: this.opts.fetch } : {});
    } catch (e) {
      if (!(e instanceof EmbedConfigError)) throw e;
      problem = e.message;
    }
    const f = Number(env.DRIFTNET_EMBED_FLOOR);
    this.floorOverride = env.DRIFTNET_EMBED_FLOOR && f > 0 && f < 1 ? f : undefined;
    // Saving an unrelated setting must not throw away the cache or restart the backfill.
    // A changed key or endpoint counts too (the fingerprint hashes them); label and model alone would miss it.
    this.contextual = contextualEmbedding(env);
    this.locale = resolveLocale(env);
    if (embedder?.label !== this.embedder?.label || embedder?.model !== this.embedder?.model || embedder?.fingerprint !== this.embedder?.fingerprint) this.use(embedder);
    this.choice = choice; // only now: until here the old embedder was still the one in use
    this.syncRecipe();
    if (embedder && this.queryOnly) {
      const n = this.store.vectors.count();
      return `semantic search: ${n ? `on (${embedder.label}); ${n} items embedded` : `keywords only for now (nothing embedded with ${embedder.label} yet; a running driftnet does that)`}`;
    }
    return embedder
      ? `semantic search: on (${embedder.label}${embedder.local ? ", local" : ""}); ${this.store.vectors.count()} items embedded, the rest in the background`
      : `semantic search: off${problem ? ` (${problem})` : (env.DRIFTNET_EMBED ?? "auto").toLowerCase() === "off" ? "" : " (no local embedding model found); see https://github.com/KevinChu1110/driftnet/blob/main/docs/how-it-works.md#search-by-meaning"}`;
  }

  /** Install an embedder (tests, plugins). Vectors of another model are dropped, then the backfill starts. */
  use(embedder: Embedder | undefined): void {
    this.embedder = embedder;
    this.generation++;
    this.cache.clear();
    this.queue.clear();
    this.coolUntil = 0;
    this.failures = 0;
    this.retryAt = 0;
    if (this.queryOnly) return this.store.vectors.readModel(embedder?.model ?? null);
    this.store.vectors.setModel(embedder?.model ?? null);
    if (!embedder) return;
    this.store.setState("embed_model", embedder.model);
    for (const id of this.store.vectors.missing(1_000_000)) this.queue.add(id);
    this.kick();
  }

  /**
   * The text recipe (plain or with the folder prefix) is remembered next to the vectors. When it differs from what the
   * stored vectors were made with, every embedded card is queued: the text hash then skips none of them, and each old
   * vector stays in use until its replacement arrives, so search never goes empty. Vectors from before the prefix existed
   * count as "plain".
   */
  private syncRecipe(): void {
    if (!this.embedder || this.queryOnly) return;
    const recipe = this.contextual ? "context1" : "plain";
    if ((this.store.getState("embed_recipe") ?? "plain") === recipe) return;
    this.store.vectors.markStale(); // in the file, so a restart halfway still finishes the rest
    this.store.setState("embed_recipe", recipe);
    for (const id of this.store.vectors.embeddedIds()) this.queue.add(id);
    this.kick();
  }

  /** "Parent › Child" for every folder, by id: the label the reader sees (a built-in shelf in the summary language). */
  private folderPaths(): Map<string, string> {
    const folders = this.store.folders();
    const byId = new Map(folders.map((f) => [f.id, f]));
    const paths = new Map<string, string>();
    for (const f of folders) {
      const names: string[] = [];
      const seen = new Set<string>();
      for (let cur = byId.get(f.id); cur && !seen.has(cur.id); cur = cur.parent ? byId.get(cur.parent) : undefined) {
        seen.add(cur.id);
        names.unshift(cur.name ?? categoryLabel(cur.id, this.locale));
      }
      paths.set(f.id, names.join(" › "));
    }
    return paths;
  }

  /** Note that one item changed and, where vectors are made, queue it. The text hash decides whether it is really embedded. */
  enqueue(id: number): void {
    this.store.vectors.markStale(id);
    if (!this.embedder || this.queryOnly) return;
    this.queue.add(id);
    this.kick();
  }

  /**
   * Queue what other processes saved or changed since (they only write the card); the server calls this now and then.
   * Not when another server on this file has moved it to a different model: the two would redo each other's vectors for ever.
   */
  sweep(): void {
    if (!this.embedder || this.queryOnly || this.store.getState("embed_model") !== this.embedder.model) return;
    for (const id of this.store.vectors.missing(1_000_000)) this.queue.add(id);
    this.kick();
  }

  /** Resolves when the queue is empty (or stalled by an error). For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private kick(): void {
    if (this.running || !this.queue.size || !this.embedder || Date.now() < this.retryAt) return;
    // setImmediate: never on the caller's stack, so ingest returns first.
    this.running = new Promise<void>((resolve) =>
      setImmediate(() => {
        void this.drain()
          // The database could not be read or written: what is left is still marked in the file, for the next sweep.
          .catch((e: unknown) => this.opts.log?.(`semantic: ${e instanceof Error ? e.message : "error"}`))
          .finally(() => {
            this.running = null;
            resolve();
            this.kick();
          });
      }),
    );
  }

  private async drain(): Promise<void> {
    const gen = this.generation;
    const contextual = this.contextual;
    let paths: Map<string, string> | undefined;
    const textOf = (item: Item, local: boolean) => embedText(item, { includeNote: local, ...(paths ? { folder: paths.get(item.category) ?? "" } : {}) });
    // After every write, never before: another process may change or purge the card at any moment.
    const recheck = (id: number, text: string, local: boolean) => {
      const now = this.store.get(id);
      if (!now) this.store.vectors.remove(id);
      else if (textOf(now, local) !== text) this.enqueue(id);
    };
    while (this.queue.size && this.embedder && gen === this.generation) {
      const embedder = this.embedder;
      paths = contextual ? this.folderPaths() : undefined; // per batch: a folder may be new
      const ids = [...this.queue].slice(0, this.opts.batch);
      const work: { id: number; text: string; hash: string }[] = [];
      for (const id of ids) {
        this.queue.delete(id);
        const item = this.store.get(id);
        if (!item) continue;
        const text = textOf(item, embedder.local);
        const hash = hashOf(embedder.model, text);
        if (this.store.vectors.freshen(id, embedder.model, hash)) {
          recheck(id, text, embedder.local);
          continue; // text unchanged: nothing to compute
        }
        work.push({ id, text, hash });
      }
      if (!work.length) continue;
      try {
        const vecs = await embedder.embed(
          work.map((w) => w.text),
          "document",
        );
        if (gen !== this.generation) return;
        this.store.transaction(() =>
          work.forEach((w, i) => {
            this.store.vectors.put(w.id, embedder.model, w.hash, vecs[i]!);
            recheck(w.id, w.text, embedder.local);
          }),
        );
        this.failures = 0;
      } catch (e) {
        if (gen !== this.generation) return;
        for (const w of work) this.queue.add(w.id);
        this.failures++;
        const wait = Math.min(600_000, 15_000 * 2 ** Math.min(this.failures, 6));
        this.retryAt = Date.now() + wait;
        this.opts.log?.(`semantic: embedding failed (${e instanceof Error ? e.message : "error"}); retrying in ${Math.round(wait / 1000)}s`);
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.kick(), wait);
        this.timer.unref();
        return;
      }
    }
  }

  /**
   * Query-only: is this process still on the server's settings? They are read again for each query, so a new key,
   * floor or provider reaches it too. Turned off or pointed elsewhere on the settings page, a query must not go to the
   * old provider: if the choice still differs (this process was started with settings of its own), search stays on keywords.
   */
  private async follow(): Promise<boolean> {
    // One look at a time: searches that arrive together share it.
    if (this.reload) await (this.following ??= this.reread(this.reload).finally(() => (this.following = undefined)));
    const theirs = this.store.getState("embed_choice");
    return theirs === undefined || theirs === this.choice;
  }

  private async reread(reload: () => NodeJS.ProcessEnv): Promise<void> {
    try {
      const env = reload();
      const changed = settingsOf(env) !== this.settings;
      // The same settings can find a local model that was not there before: the server did.
      const look = !this.embedder && this.store.getState("embed_model") !== undefined && Date.now() - this.configuredAt >= this.opts.cooldownMs;
      if (!changed && !look) return;
      const line = await this.configure(env);
      if (changed || this.embedder) this.opts.log?.(line);
    } catch (e) {
      this.opts.log?.(`semantic: ${e instanceof Error ? e.message : "error"}`);
    }
  }

  /**
   * The query's vector, or null when search should stay keyword-only: embeddings off, nothing embedded
   * yet, a very short query, a recent failure (cooldown), or the provider taking longer than the budget.
   * Repeated queries come from a small LRU and cost no call.
   */
  async queryVec(q: string): Promise<{ vec: Float32Array; floor: number } | null> {
    if (this.queryOnly && !(await this.follow())) return null;
    const embedder = this.embedder;
    const text = q.trim().slice(0, 200);
    if (!embedder || [...text].length < 2 || this.store.vectors.count() === 0) return null;
    const key = `${embedder.model}\n${text.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return { vec: hit, floor: this.floor };
    }
    if (Date.now() < this.coolUntil) return null;
    // One request per distinct query at a time: concurrent identical searches share it.
    const running = this.inflight.get(key);
    if (running) return running;
    if (!this.takeToken()) return null; // over the budget: keyword-only, no provider call
    const p = this.fetchQuery(embedder, key, text);
    this.inflight.set(key, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(key);
    }
  }

  /** Token bucket (queriesPerMinute, refilled continuously) so a loop of searches cannot run up the embedding bill. */
  private takeToken(): boolean {
    const cap = this.opts.queriesPerMinute,
      now = Date.now();
    this.tokens = Math.min(cap, this.tokens + ((now - this.refilled) / 60_000) * cap);
    this.refilled = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private async fetchQuery(embedder: Embedder, key: string, text: string): Promise<{ vec: Float32Array; floor: number } | null> {
    const budget = this.opts.queryTimeoutMs;
    let timer: NodeJS.Timeout | undefined;
    try {
      const vec = await Promise.race([
        embedder.embed([text], "query", budget).then((v) => v[0]!),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), budget);
        }),
      ]);
      if (embedder !== this.embedder) return null;
      this.cache.set(key, vec);
      if (this.cache.size > this.opts.cacheSize) this.cache.delete(this.cache.keys().next().value!);
      return { vec, floor: this.floor };
    } catch {
      if (embedder === this.embedder) this.coolUntil = Date.now() + this.opts.cooldownMs;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
