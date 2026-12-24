import { BlockedUrl, extract, isSocial } from "./extractors/index.ts";
import { findGithubRepo, matchGithub } from "./extractors/github.ts";
import { safeFetch } from "./extractors/net.ts";
import { enrichFromVideo, substance, type VideoDeps } from "./extractors/video.ts";
import { normalizeMedia } from "./media.ts";
import { guard } from "./guard.ts";
import type { Judge } from "./judge/index.ts";
import { DATA_RESTORED, type RepoFacts, type Store } from "./store.ts";
import { enrichSchema, normalizeSummary, summaryDepth, type Summarizer } from "./summarize.ts";
import type { Digest, IngestResult, Item, Judgement, PageContent, ShareContext, Suggestion, Summary } from "./types.ts";
import { keywordSuggestions } from "./suggest.ts";
import { canonicalize, extractUrls, hostOf } from "./url.ts";
import { clipTokens, digestBudget } from "./digest.ts";

/** A positive whole number from a setting, else the default. */
function limitFrom(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : dflt;
}

/** A refresh of this item is already running. */
export class RefreshBusy extends Error {}
/** The same item was refreshed less than a minute ago. */
export class RefreshTooSoon extends Error {}
const REFRESH_COOLDOWN_MS = 60_000;

export interface PipelineOptions {
  store: Store;
  categories: Record<string, string>;
  judge?: Judge;
  summarizer?: Summarizer;
  /** Below this, a judge's answer is not trusted and the LLM classifies instead. */
  minConfidence?: number;
  /** Sources whose reputation falls below this (with ≥ 3 votes) are stored but not summarized. */
  minReputation?: number;
  /** Links on these domains (and their subdomains) are refused. */
  blockedDomains?: string[];
  /** Tests only: fake video tools, process runner and environment. */
  video?: VideoDeps;
}

/** The parts of a pipeline that settings can change while it runs. */
export type Engines = Pick<PipelineOptions, "judge" | "summarizer" | "minConfidence" | "blockedDomains">;

/**
 * Link in → item out, spending as little as possible:
 *   1. cache      — a link seen before (or being processed right now) costs nothing
 *   2. extract    — APIs, meta tags or the browser's view of the page; private
 *                   addresses refused; non-text responses never parsed
 *   3. outline    — headings and section openings within a token budget
 *   4. guard      — strip hidden text, flag prompt injection
 *   5. reputation — sources the community keeps voting down skip the paid steps
 *   6. judge      — Jev answers category/kind/worth for fractions of a cent
 *   7. summarize  — the only LLM call, only for items worth reading (or the agent queue)
 *   8. follow     — repos linked or named in the content are catalogued too
 */
export class Pipeline {
  /** Links being processed right now, so simultaneous shares pay once. */
  private readonly inflight = new Map<string, Promise<IngestResult>>();
  private readonly refreshing = new Set<number>();
  private readonly lastRefresh = new Map<number, number>();

  /** Called (never awaited) whenever an item is finished: summarised, or stored without a model. One place for webhooks and the like. */
  onItem?: (item: Item, event: "item.added" | "item.updated") => void;

  constructor(private readonly opts: PipelineOptions) {}

  /** A link or a refresh is being worked on: closing the store now would break it. */
  get busy(): boolean {
    return this.inflight.size > 0 || this.refreshing.size > 0;
  }

  private done(item: Item, event: "item.added" | "item.updated"): void {
    try {
      this.onItem?.(item, event);
    } catch (err) {
      console.warn(`[driftnet] item hook failed: ${(err as Error).message}`);
    }
  }

  /** Swap the judge, model and rules in place; work already running finishes with the old ones. */
  configure(engines: Engines): void {
    for (const key of ["judge", "summarizer", "minConfidence", "blockedDomains"] as const) {
      if (engines[key] === undefined) delete this.opts[key];
      else (this.opts as unknown as Record<string, unknown>)[key] = engines[key];
    }
  }

  private refused(url: string): boolean {
    const host = URL.canParse(url) ? new URL(url).hostname.toLowerCase() : "";
    return (this.opts.blockedDomains ?? []).some((d) => host === d || host.endsWith(`.${d}`));
  }

  /** When each chat's links were read in the last hour, for the quota below. */
  private readonly recent = new Map<string, number[]>();

  /**
   * Ingest the links in a chat message. The rest of the message becomes the note.
   * Every link may cost a model call, and anyone in the chat can paste links, so a message is read up to
   * DRIFTNET_LINKS_PER_MESSAGE links (10) and a chat up to DRIFTNET_LINKS_PER_HOUR (60); the rest is logged and left.
   */
  async ingestMessage(text: string, ctx: Omit<ShareContext, "note">): Promise<IngestResult[]> {
    let urls = extractUrls(text);
    const who = `${ctx.platform}:${ctx.chatId}`;
    const perMessage = limitFrom(process.env.DRIFTNET_LINKS_PER_MESSAGE, 10);
    if (urls.length > perMessage) {
      console.warn(`[driftnet] ${who}: ${urls.length} links in one message, reading the first ${perMessage}`);
      urls = urls.slice(0, perMessage);
    }
    const room = this.quota(who, urls.length, limitFrom(process.env.DRIFTNET_LINKS_PER_HOUR, 60));
    if (room < urls.length) {
      console.warn(`[driftnet] ${who}: over the hourly link quota, ${urls.length - room} link(s) left unread`);
      urls = urls.slice(0, room);
    }
    const note =
      urls
        .reduce((t, u) => t.replace(u, ""), text)
        .replace(/https?:\/\/\S+/g, "")
        .trim() || undefined;
    // A few links at a time: five links in one message shouldn't take five times
    // as long (LINE reply tokens expire), nor hit every API at once. Order is kept.
    const results: (IngestResult | null)[] = new Array(urls.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < urls.length) {
        const i = next++;
        try {
          results[i] = await this.ingest(urls[i]!, { ...ctx, ...(note ? { note } : {}) });
        } catch (err) {
          if (!(err instanceof BlockedUrl)) throw err;
          console.warn(`[driftnet] refused ${urls[i]}: ${err.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, urls.length) }, worker));
    return results.filter((r): r is IngestResult => r !== null);
  }

  /** How many of `n` links this chat may still read this hour; those are counted as read. */
  private quota(who: string, n: number, limit: number): number {
    const now = Date.now();
    const times = (this.recent.get(who) ?? []).filter((t) => now - t < 3600_000);
    const room = Math.max(0, Math.min(n, limit - times.length));
    for (let i = 0; i < room; i++) times.push(now);
    if (times.length) this.recent.set(who, times);
    else this.recent.delete(who);
    // Chats that went quiet an hour ago are forgotten, so the map cannot grow without bound.
    if (this.recent.size > 1000) for (const [k, v] of this.recent) if (now - (v[v.length - 1] ?? 0) >= 3600_000) this.recent.delete(k);
    return room;
  }

  async ingest(url: string, ctx: ShareContext, depth = 0, page?: PageContent): Promise<IngestResult> {
    const { store } = this.opts;
    if (store.replaced) throw new Error(DATA_RESTORED);
    const result = await this.ingestShared(url, ctx, depth, page);
    // Again: reading the page took a while.
    if (store.replaced) throw new Error(DATA_RESTORED);
    return result;
  }

  private async ingestShared(url: string, ctx: ShareContext, depth: number, page?: PageContent): Promise<IngestResult> {
    if (this.refused(url)) throw new BlockedUrl(`${new URL(url).hostname} is blocked in your settings`);
    const running = this.inflight.get(url);
    if (running && !page) {
      // Same link shared while it is being processed: wait, then count this share.
      const first = await running.catch(() => null);
      if (first) {
        this.opts.store.recordShare(first.item.id, ctx, url);
        return { item: this.opts.store.get(first.item.id)!, cached: true };
      }
    }
    const work = this.ingestOnce(url, ctx, depth, page);
    this.inflight.set(url, work);
    try {
      return await work;
    } finally {
      if (this.inflight.get(url) === work) this.inflight.delete(url);
    }
  }

  private async ingestOnce(url: string, ctx: ShareContext, depth: number, page?: PageContent): Promise<IngestResult> {
    const { store } = this.opts;

    const hit = store.findByUrl(url);
    // Stored without a summary but a model is configured now: try again (the refresh cooldown applies),
    // unless the item was blocked on purpose or the judge found it not worth reading.
    if (hit && !hit.summary && !page?.text && this.opts.summarizer && hit.worth !== "skip" && !hit.flags.some((f) => f === "injection" || f === "low-reputation")) {
      store.recordShare(hit.id, ctx, url);
      try {
        await this.refresh(hit.id);
      } catch (err) {
        if (!(err instanceof RefreshTooSoon || err instanceof RefreshBusy)) console.warn(`[driftnet] re-analysis of #${hit.id} failed: ${(err as Error).message}`);
      }
      return { item: store.get(hit.id)!, cached: true };
    }
    // Page content from a logged-in browser can rescue an item that was stored
    // without a summary (login wall); otherwise a repeat link costs nothing.
    if (hit && (!page?.text || hit.summary)) {
      store.recordShare(hit.id, ctx, url);
      // The browser may see what the first pass could not, e.g. a repo linked
      // in the comments: catalogue that alongside.
      const related = depth === 0 ? await this.newReposFrom(page, hit.url, ctx) : [];
      for (const r of related) store.linkFound(hit.id, r.item.id);
      return { item: store.get(hit.id)!, cached: true, ...(related.length ? { related } : {}) };
    }

    let digest = withPage(await extract(url), page);
    digest = await this.followToTool(digest);

    // A post that points at a repo we already have: just link them up.
    const known = digest.url !== url ? ((!hit ? store.findByUrl(url) : null) ?? store.findByUrl(digest.url)) : null;
    if (known) {
      store.addAlias(known.id, url);
      store.recordShare(known.id, ctx, url);
      return { item: store.get(known.id)!, cached: true };
    }

    // Repos found along the way (depth > 0) carry the same context, but the title is this link's alone.
    const a = await this.analyze(digest, ctx.note, { url, title: (depth === 0 ? ctx.title : undefined) ?? hit?.title });
    digest = a.digest;
    // Another post may have finished analysing the same repo while this one awaited the model.
    const concurrent = digest.url !== url ? (store.findByUrl(url) ?? store.findByUrl(digest.url)) : null;
    if (concurrent && (!hit || concurrent.id !== hit.id)) {
      store.addAlias(concurrent.id, url);
      store.recordShare(concurrent.id, ctx, url);
      return { item: store.get(concurrent.id)!, cached: true };
    }
    const { summary } = a;
    const item = store.upsert({
      url: digest.url,
      aliases: [url],
      title: summary?.name ?? digest.title,
      judgement: a.judgement,
      summary,
      flags: a.flags,
      source: a.source,
      suggestions: a.suggestions,
      media: normalizeMedia(digest.media),
      repo: repoFacts(digest),
      httpOnly: digest.httpOnly,
    });
    store.recordShare(item.id, ctx, url);
    // Stored without a model counts too (an agent's later summary is announced as item.updated by enrich()).
    this.done(store.get(item.id)!, hit ? "item.updated" : "item.added");
    const related = await this.resolveMentions(summary?.mentions ?? [], digest, ctx, depth);
    for (const r of related) store.linkFound(item.id, r.item.id);
    const unread = (digest.title === digest.url && !digest.text) || a.flags.includes("needs-page");
    const missing = unread ? "page" : this.opts.summarizer && item.pending ? "summary" : undefined;
    return { item: store.get(item.id)!, cached: false, ...(missing ? { missing } : {}), ...(related.length ? { related } : {}) };
  }

  /** Guard → reputation → judge → summarise: everything between "page fetched" and "ready to store". */
  private async analyze(digest: Digest, note: string | undefined, asked: { url: string; title: string | undefined }) {
    const { store } = this.opts;
    // Reels and shorts that say nothing in text: captions, on-screen text, speech (local tools, optional).
    // Done before the guard, so what the video says is checked like page text.
    // What the model can be shown decides whether watch/vision can run at all (text-only models: they never do).
    const video = await enrichFromVideo(digest, { ...this.opts.video, media: this.opts.summarizer?.media ?? {} });
    digest = video.digest;
    // A page that only knew its own address goes by the title the link came with, or already has.
    if (asked.title && ["", asked.url, digest.url, hostOf(asked.url), hostOf(digest.url)].includes(digest.title)) digest = { ...digest, title: asked.title };
    const cleaned = guard(digest.text);
    const cleanedNote = note ? guard(note) : { text: undefined, flags: [] };
    // Title, meta values and picture captions reach the judge and the model too.
    const cleanedTitle = guard(digest.title);
    const meta: Digest["meta"] = {};
    const extra: string[] = [...cleanedTitle.flags];
    for (const [k, v] of Object.entries(digest.meta)) {
      if (typeof v !== "string") {
        meta[k] = v;
        continue;
      }
      const g = guard(v);
      meta[k] = g.text;
      extra.push(...g.flags);
    }
    const media = digest.media?.map((m) => {
      const g = guard(m.alt);
      extra.push(...g.flags);
      return { ...m, alt: g.text };
    });
    digest = { ...digest, text: cleaned.text, title: cleanedTitle.text, meta, ...(media ? { media } : {}) };
    const flags = [...new Set([...cleaned.flags, ...cleanedNote.flags, ...extra, ...video.flags])];
    const source = sourceOf(digest);

    const rep = store.reputation(source);
    const distrusted = rep.up + rep.down >= 3 && rep.score < (this.opts.minReputation ?? 0.25);
    if (distrusted) flags.push("low-reputation");

    let judgement: Judgement | null = null;
    // Distrusted or injected items are never summarised: don't pay to judge them either.
    const blocked = distrusted || flags.includes("injection");
    const judged = blocked ? null : await this.opts.judge?.judge(digest, cleanedNote.text, this.opts.categories);
    if (judged?.flags) flags.push(...judged.flags.filter((f) => !flags.includes(f)));
    // Low confidence → let the LLM classify instead, unless there is no LLM to ask.
    const trusted = judged && (judged.judgement.confidence >= (this.opts.minConfidence ?? 0.4) || !this.opts.summarizer);
    if (judged && trusted) {
      judgement = judged.judgement;
    }

    let summary = null;
    let modelPicks: Suggestion[] = [];
    // Only "worth" gates the model. Not-quite-AI tools (a web library, a design
    // trick) are what people share too, so isAiTool is informational.
    const worthReading = judgement ? judgement.worth !== "skip" : true;
    // A video nobody could read at all (no captions, OCR, speech, watch or frames) is not worth a model call that
    // could only guess from a title: it stays pending, flagged "needs-transcript", for an agent with video tools.
    // The same for a social post the anonymous fetch could not see (a login wall, or the empty shell Facebook serves
    // a busy address) with no browser capture, video text or chat note to go on: a model could only answer "skip".
    // It stays pending, flagged "needs-page", for the extension or an agent with a browser; a later share retries.
    const needsPage = !video.needsTranscript && !video.flags.length && isSocial(digest.url) && !substance(digest.text) && !cleanedNote.text?.trim();
    if (needsPage) flags.push("needs-page");
    if (this.opts.summarizer && worthReading && !distrusted && !flags.includes("injection") && !video.needsTranscript && !needsPage) {
      const r = await this.opts.summarizer.summarize(digest, cleanedNote.text, judgement ? undefined : this.opts.categories, video.attachments);
      summary = r.summary ? (r.extractive ? r.summary : await this.verifyPrimaryUrl(r.summary, digest, r.repoGuess)) : null;
      // A page the input guard let through can still talk the model into writing instructions into its summary,
      // and that summary is what agents are later handed as trusted-looking text: guard the output too.
      if (summary && guard(summaryText(summary)).flags.includes("injection")) {
        flags.push("injection");
        summary = null;
      }
      // Only a classification the model itself made brings its runners-up along.
      if (!judgement && r.suggestions) modelPicks = r.suggestions.filter((x) => x.folder in this.opts.categories);
      judgement ??= r.judgement ?? null;
    }

    judgement ??= heuristicJudgement(digest, distrusted || flags.includes("injection"));

    // The Inbox's chips: the model's top folders, or keyword overlap when there is no model answer.
    const suggestions = modelPicks.length
      ? modelPicks
      : keywordSuggestions(this.opts.categories, {
          name: summary?.name ?? digest.title,
          tags: summary?.tags ?? [],
          current: judgement.category,
        });
    return { digest, judgement, summary, flags, source, suggestions };
  }

  /**
   * Fetch an item's page again and redo the analysis. The reader's own data
   * (shares, note, favorite, trash, a folder they chose) is untouched.
   */
  async refresh(id: number): Promise<Item | null> {
    const { store } = this.opts;
    const old = store.get(id);
    if (!old) return null;
    if (this.refreshing.has(id)) throw new RefreshBusy(`Item ${id} is already being refreshed.`);
    if (Date.now() - (this.lastRefresh.get(id) ?? 0) < REFRESH_COOLDOWN_MS) throw new RefreshTooSoon(`Item ${id} was refreshed a moment ago; try again in a minute.`);
    this.refreshing.add(id);
    try {
      if (this.refused(old.url)) throw new BlockedUrl(`${hostOf(old.url)} is blocked in your settings`);
      const digest = await this.followToTool(await extract(httpsForm(old.url)));
      // A page that is down or walled now must not wipe a good summary.
      if (!digest.text.trim() && old.summary) throw new Error("The page returned no content; kept the existing summary.");
      const a = await this.analyze(digest, store.notes(id, 1)[0], { url: old.url, title: old.summary ? undefined : old.title });
      const item = store.refreshItem(id, {
        title: a.summary?.name ?? a.digest.title,
        judgement: a.judgement,
        summary: a.summary,
        flags: a.flags,
        source: a.source,
        suggestions: a.suggestions,
        media: normalizeMedia(a.digest.media),
        repo: repoFacts(a.digest),
        httpOnly: a.digest.httpOnly,
      });
      // The cooldown starts once a refresh worked: a failed one (page down, model error) can be retried at once.
      this.lastRefresh.set(id, Date.now());
      if (item) this.done(item, "item.updated");
      return item;
    } finally {
      this.refreshing.delete(id);
    }
  }

  /**
   * Re-extract only the pictures of an item: no summary, no judge, no model call.
   * Keeps the old pictures when the page now offers none.
   */
  async refreshMedia(id: number): Promise<Item | null> {
    const { store } = this.opts;
    const old = store.get(id);
    if (!old) return null;
    if (this.refused(old.url)) throw new BlockedUrl(`${hostOf(old.url)} is blocked in your settings`);
    const digest = await this.followToTool(await extract(httpsForm(old.url)));
    return store.setMedia(id, normalizeMedia(digest.media));
  }

  /**
   * Models invent plausible links ("github.com/<some-org>/<tool>") when a post
   * names a tool without linking it. Keep the model's link only if it appears in
   * what we actually fetched; otherwise ask GitHub for an exact-name match.
   */
  private async verifyPrimaryUrl(summary: Summary, digest: Digest, repoGuess?: string): Promise<Summary> {
    const seen = new Set([digest.url, ...digest.outlinks, ...extractUrls(digest.text)].map((u) => canonicalize(u)).filter(Boolean));
    const claimed = summary.primaryUrl ? canonicalize(summary.primaryUrl) : null;
    const { primaryUrl: _dropped, ...rest } = summary;
    if (claimed && seen.has(claimed)) return { ...rest, primaryUrl: digest.httpOnly && claimed === digest.url ? claimed.replace(/^https:/, "http:") : claimed };
    if (digest.kind === "post" || digest.kind === "video") {
      // The name as written (may be translated in the post), then the model's guess
      // of the repo name; either only counts if GitHub has an exact match.
      for (const name of [summary.name, repoGuess]) {
        if (!name) continue;
        const repo = await findGithubRepo(name).catch(() => null);
        if (repo) return { ...rest, primaryUrl: repo };
      }
    }
    return rest;
  }

  private async newReposFrom(page: PageContent | undefined, from: string, ctx: ShareContext): Promise<IngestResult[]> {
    const repos = [...new Set((page?.links ?? []).map((l) => canonicalize(l)).filter((l): l is string => !!l && !!matchGithub(l)))]
      .filter((repo) => repo !== from && !this.refused(repo) && !this.opts.store.findByUrl(repo))
      .slice(0, 3);
    const out: IngestResult[] = [];
    for (const repo of repos) {
      try {
        out.push(await this.ingest(repo, { ...ctx, note: `Linked from ${from}` }, 1));
      } catch (err) {
        console.warn(`[driftnet] linked repo ${repo} skipped: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /**
   * An agent's summary for a pending item. Everything it sends is untrusted:
   * hidden text and prompt injection are rejected, and a primary link must
   * actually resolve (a GitHub repo must exist) so invented URLs never land.
   */
  async enrich(id: number, input: unknown, agent: string): Promise<{ ok: true; result: IngestResult } | { ok: false; error: string }> {
    const item = this.opts.store.get(id);
    if (!item) return { ok: false, error: `No item ${id}.` };
    const taken = { ok: false as const, error: `Item ${id} is not pending (already summarised, skipped or blocked).` };
    if (!item.pending) return taken;

    const parsed = enrichSchema(Object.keys(this.opts.categories)).safeParse(input);
    if (!parsed.success) return { ok: false, error: `Invalid summary: ${parsed.error.message.slice(0, 300)}` };
    const { category, worth, ...fields } = parsed.data;

    const text = JSON.stringify(fields);
    const g = guard(text);
    if (g.flags.length) return { ok: false, error: `Rejected: ${g.flags.join(", ")} in the summary.` };

    const summary = normalizeSummary(fields, summaryDepth(this.opts.video?.env));
    if (summary.primaryUrl && !(await urlExists(summary.primaryUrl))) delete summary.primaryUrl;

    // Another agent may have been faster while the link was checked.
    const saved = this.opts.store.enrichPending(id, summary, agent, { ...(category ? { category } : {}), ...(worth ? { worth } : {}) });
    if (!saved) return taken;
    this.done(saved, "item.updated");
    const digest: Digest = { url: saved.url, kind: saved.kind, title: saved.title, text: "", outlinks: [], meta: {} };
    const related = await this.resolveMentions(summary.mentions ?? [], digest, { platform: "agent", chatId: agent }, 0);
    for (const r of related) this.opts.store.linkFound(id, r.item.id);
    return { ok: true, result: { item: saved, cached: false, ...(related.length ? { related } : {}) } };
  }

  /** Named open-source projects without a link → look them up on GitHub and catalogue them too. */
  private async resolveMentions(mentions: { name: string; openSource: boolean }[], digest: Digest, ctx: ShareContext, depth: number): Promise<IngestResult[]> {
    if (depth > 0) return [];
    const out: IngestResult[] = [];
    for (const m of mentions.filter((m) => m.openSource).slice(0, 4)) {
      const repo = await findGithubRepo(m.name).catch(() => null);
      if (!repo || repo === digest.url) continue;
      if (this.refused(repo)) continue;
      try {
        out.push(await this.ingest(repo, { ...ctx, note: `Mentioned in ${digest.url}` }, depth + 1));
      } catch (err) {
        console.warn(`[driftnet] mentioned repo ${repo} skipped: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /**
   * Social posts and videos are usually *about* a tool. If the content links to a
   * GitHub repo, catalogue the repo instead and keep the post text as context.
   */
  private async followToTool(digest: Digest): Promise<Digest> {
    if (digest.kind !== "post" && digest.kind !== "video" && !isSocial(digest.url)) return digest;
    const repo = digest.outlinks.find((u) => matchGithub(u));
    if (!repo) return digest;
    const target = await extract(repo);
    if (target.kind !== "repo") return digest;
    return {
      ...target,
      text: `${target.text}\n\nShared via ${digest.url}:\n${digest.text.slice(0, 500)}`,
      meta: { ...target.meta, via: hostOf(digest.url) },
    };
  }
}

/** A card's address as it is fetched and compared: https first, even if only http answered last time. */
const httpsForm = (url: string) => url.replace(/^http:/, "https:");

/** Prefer what the browser saw when it says more than the anonymous fetch did. */
function withPage(digest: Digest, page: PageContent | undefined): Digest {
  if (!page) return digest;
  const text = (page.text ?? "").trim();
  const links = (page.links ?? []).map((l) => canonicalize(l)).filter((l): l is string => Boolean(l) && hostOf(l!) !== hostOf(digest.url));
  return {
    ...digest,
    title: digest.title === digest.url || !digest.title ? page.title?.trim() || digest.title : digest.title,
    text: text.length > digest.text.length ? clipTokens(text, digestBudget()) : digest.text,
    outlinks: [...new Set([...digest.outlinks, ...links])].slice(0, 20),
  };
}

/** A GitHub repo must exist; any other link must answer. Agents can invent both. */
async function urlExists(url: string): Promise<boolean> {
  try {
    const gh = matchGithub(canonicalize(url) ?? url);
    if (gh) {
      const res = await safeFetch(`https://api.github.com/repos/${gh.owner}/${gh.repo}`, {
        method: "HEAD",
        headers: process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {},
        signal: AbortSignal.timeout(8000),
      });
      return res.status === 200;
    }
    // Agents choose this URL: it gets the same SSRF guard as any shared link.
    const res = await safeFetch(url, { method: "HEAD", signal: AbortSignal.timeout(8000) });
    return res.status < 400 || res.status === 405;
  } catch {
    return false;
  }
}

function sourceOf(digest: Digest): string {
  const gh = matchGithub(digest.url);
  if (gh) return `github:${gh.owner.toLowerCase()}`;
  if (digest.meta.channel) return `youtube:${digest.meta.channel}`;
  return hostOf(digest.url);
}

/** Last resort when no judge and no LLM are configured (or the item was blocked). */
function heuristicJudgement(digest: Digest, blocked: boolean): Judgement {
  return {
    isAiTool: 0.5,
    category: "other",
    kind: digest.kind,
    worth: blocked ? "skip" : "normal",
    engine: "heuristic",
    confidence: 0,
  };
}

/** Stars, last push and archived state a repo extractor put in meta; undefined for anything else. */
function repoFacts(digest: Digest): RepoFacts | undefined {
  if (digest.kind !== "repo") return undefined;
  const { stars, pushedAt, archived } = digest.meta;
  const facts: RepoFacts = {
    ...(typeof stars === "number" ? { stars } : {}),
    ...(typeof pushedAt === "string" && pushedAt ? { pushedAt } : {}),
    ...(archived === "yes" ? { archived: true } : {}),
  };
  return Object.keys(facts).length ? facts : undefined;
}

/** Every text field of a summary, for one guard pass over what the model wrote. */
export function summaryText(s: Summary): string {
  return [s.name, s.oneLiner, ...s.highlights, ...s.useCases, ...s.tags, s.demo, s.why, s.tryIt, s.primaryUrl, ...(s.mentions ?? []).map((m) => m.name)]
    .filter((x): x is string => typeof x === "string" && !!x)
    .join("\n");
}
