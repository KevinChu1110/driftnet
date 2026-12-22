import { safeFetch, type Driftnet, type Item, type ReleaseEvent, type ReleaseWatch } from "@driftnet/core";
import { pushToAll } from "./push.ts";

const INTERVAL = 6 * 60 * 60_000;
const RETRY = 30 * 60_000;
const LEASE = 3 * 60_000;
const MAX_PAGES = 10;
const MAX_BYTES = 4_000_000;
let pausedUntil = 0;
class ReleaseHistoryLimit extends Error {}

/** Only explicit GitHub repository URLs can be followed. */
export function releaseRepo(item: Item): string | null {
  for (const raw of [item.summary?.primaryUrl, item.url]) {
    if (!raw) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.port || url.username || url.password) continue;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) continue;
    const owner = parts[0]!,
      repo = parts[1]!.replace(/\.git$/i, "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner) || !/^[a-z0-9_.-]{1,100}$/i.test(repo) || [".", ".."].includes(repo)) continue;
    if (["orgs", "topics", "collections", "sponsors", "features"].includes(owner.toLowerCase())) continue;
    return `${owner}/${repo}`;
  }
  return null;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Notify = (dn: Driftnet, watch: ReleaseWatch, events: ReleaseEvent[]) => Promise<void>;
interface Options {
  fetch?: Fetch;
  now?: () => number;
  notify?: Notify;
}

async function boundedJson(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("GitHub returned an empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("GitHub response was too large");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new Error("GitHub returned invalid JSON");
  }
}

function parseRelease(raw: unknown, repo: string): ReleaseEvent | null {
  if (!raw || typeof raw !== "object") throw new Error("GitHub returned an invalid release");
  const r = raw as Record<string, unknown>;
  if (r.draft === true || r.prerelease === true) return null;
  if (
    !Number.isSafeInteger(r.id) ||
    typeof r.tag_name !== "string" ||
    !r.tag_name ||
    r.tag_name.length > 255 ||
    typeof r.published_at !== "string" ||
    !Number.isFinite(Date.parse(r.published_at)) ||
    typeof r.html_url !== "string"
  ) {
    throw new Error("GitHub returned an invalid release");
  }
  let url: URL;
  try {
    url = new URL(r.html_url);
  } catch {
    throw new Error("GitHub returned an invalid release URL");
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || !url.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/`))
    throw new Error("GitHub returned an invalid release URL");
  return {
    releaseId: String(r.id),
    tag: r.tag_name,
    name: typeof r.name === "string" && r.name.trim() ? r.name.slice(0, 200) : r.tag_name,
    url: url.href,
    publishedAt: new Date(r.published_at).toISOString(),
    body: typeof r.body === "string" ? r.body.slice(0, 2000) : "",
  };
}

async function fetchReleases(repo: string, fetcher: Fetch, env: NodeJS.ProcessEnv, now: number): Promise<ReleaseEvent[]> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "driftnet-release-tracker" };
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const releases: ReleaseEvent[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetcher(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 429 || res.headers.get("x-ratelimit-remaining") === "0" || (res.status === 403 && res.headers.has("retry-after"))) {
      const retry = Number(res.headers.get("retry-after"));
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      pausedUntil = Math.max(pausedUntil, now + 1000, retry > 0 ? now + retry * 1000 : reset > 0 ? reset * 1000 : now + RETRY);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GitHub returned HTTP ${res.status}`);
    }
    const data = await boundedJson(res);
    if (!Array.isArray(data)) throw new Error("GitHub returned an invalid release list");
    for (const entry of data) {
      const release = parseRelease(entry, repo);
      if (release) releases.push(release);
    }
    if (data.length < 100) return releases;
    if (pausedUntil > now) throw new Error("GitHub rate limit reached before all releases could be checked");
  }
  throw new ReleaseHistoryLimit(`GitHub has ${MAX_PAGES * 100} or more releases; tracking paused to avoid missing updates`);
}

const notify: Notify = async (dn, watch, events) => {
  const item = dn.store.get(watch.itemId);
  if (!item) return;
  const results = await pushToAll(dn.store, {
    title: `GitHub release: ${item.summary?.name ?? item.title}`,
    body: events.length === 1 ? events[0]!.tag : `${events.length} new releases`,
    url: `/#item-${watch.itemId}`,
    tag: `release${watch.itemId}`,
  });
  for (const r of results) if (!r.ok && !r.gone) console.warn(`[driftnet] release notification: ${r.label}: ${r.error}`);
};

/** One bounded batch; the database lease prevents duplicate processing by concurrent schedulers. */
export async function releaseTick(dn: Driftnet, env: NodeJS.ProcessEnv, opts: Options = {}): Promise<number> {
  const clock = opts.now ?? Date.now;
  const fetcher = opts.fetch ?? safeFetch;
  const send = opts.notify ?? notify;
  let done = 0;
  for (let n = 0; n < 10 && clock() >= pausedUntil; n++) {
    const now = clock();
    const watch = dn.store.claimReleaseWatch(now, LEASE);
    if (!watch) break;
    try {
      const fetched = await fetchReleases(watch.repo, fetcher, env, now);
      const releases = [...new Map(fetched.map((r) => [r.releaseId, r])).values()];
      releases.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.releaseId.localeCompare(a.releaseId));
      const latest = releases[0];
      const previous = new Set(JSON.parse(watch.latestIds) as string[]);
      const events = watch.initialized
        ? releases.filter((r) => !watch.latestPublishedAt || r.publishedAt > watch.latestPublishedAt || (r.publishedAt === watch.latestPublishedAt && !previous.has(r.releaseId)))
        : [];
      const newestAt = latest && (!watch.latestPublishedAt || latest.publishedAt > watch.latestPublishedAt) ? latest.publishedAt : watch.latestPublishedAt;
      const latestIds = newestAt ? [...new Set([...(newestAt === watch.latestPublishedAt ? previous : []), ...releases.filter((r) => r.publishedAt === newestAt).map((r) => r.releaseId)])] : [];
      const accepted = dn.store.finishReleaseWatch(watch, {
        now: clock(),
        nextCheck: Math.max(clock() + INTERVAL, pausedUntil),
        latestId: latest?.publishedAt === newestAt ? latest.releaseId : watch.latestId,
        latestPublishedAt: newestAt,
        latestIds,
        events,
      });
      if (!accepted) return done;
      if (events.length) {
        try {
          await send(dn, watch, events);
        } catch (err) {
          console.warn("[driftnet] release notification failed:", err);
        }
      }
      done++;
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown error";
      const retry = err instanceof ReleaseHistoryLimit ? 24 * 60 * 60_000 : RETRY;
      dn.store.finishReleaseWatch(watch, { now: clock(), nextCheck: Math.max(clock() + retry, pausedUntil), error: message.slice(0, 300) });
      console.warn(`[driftnet] release tracking ${watch.repo}: ${message}`);
    }
  }
  return done;
}

export function startReleaseScheduler(dn: Driftnet, env: NodeJS.ProcessEnv, everyMs = 60_000): () => void {
  let busy = false;
  const step = () => {
    if (busy) return;
    busy = true;
    void releaseTick(dn, env)
      .catch((err) => console.warn("[driftnet] release tracking:", err))
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(step, everyMs);
  timer.unref();
  step();
  return () => clearInterval(timer);
}
