import { spawn as nodeSpawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { estimateTokens } from "../digest.ts";
import type { Attachment, MediaSupport } from "../llm/types.ts";
import { stripTags } from "../html.ts";
import type { Digest } from "../types.ts";
import { withoutCounts } from "./http.ts";
import { isPublicAddress } from "./net.ts";

/**
 * Video understanding for links whose page says almost nothing: reels, shorts and
 * TikToks usually name the tool only out loud or on screen. Everything runs on
 * local, optional tools (yt-dlp, ffmpeg, tesseract, whisper), cheapest first:
 *
 *   1. captions    yt-dlp, no download: subtitles, auto-captions, title, description
 *   2. on-screen   low-quality download (<= 60 MB, first 3 min), a frame every 2 s, OCR
 *   3. speech      only if still thin: 16 kHz audio -> whisper
 *   4. watch/vision  only if STILL thin and the reader turned it on: the video (DRIFTNET_VIDEO=watch) or up to 8
 *                  distinct frames (DRIFTNET_VIDEO_FRAMES=vision) go to the reader's own model inside the one
 *                  summary request; nothing is sent anywhere else, and nothing here makes a model call.
 *   5. queue       nothing usable at all: the item gets a "needs-transcript" hint for an agent with video tools
 *
 * Shared links are untrusted, so the tools run like the CLI model providers do:
 * no shell (argument arrays), a private temp directory that is always deleted,
 * driftnet's secrets removed from the child environment, a hard timeout per step
 * that kills the whole process group, one video job at a time process-wide, and
 * private/local hosts refused before a URL reaches yt-dlp.
 */

/**
 * off: never; captions: only what yt-dlp reports (no download, no OCR, no speech model: light on a battery);
 * auto: every local tool installed; watch: auto, then a video-capable model watches what is still thin (opt-in, sends the video or its URL to the configured Gemini/Vertex model).
 */
export type VideoMode = "off" | "captions" | "auto" | "watch";

export const videoMode = (env: NodeJS.ProcessEnv = process.env): VideoMode => {
  const v = env.DRIFTNET_VIDEO?.trim().toLowerCase();
  return v === "off" || v === "captions" || v === "watch" ? v : "auto";
};

/** DRIFTNET_VIDEO_FRAMES=vision: attach up to 8 frames to the summary request (opt-in; the model must accept images). */
export const framesMode = (env: NodeJS.ProcessEnv = process.env): "off" | "vision" => (env.DRIFTNET_VIDEO_FRAMES?.trim().toLowerCase() === "vision" ? "vision" : "off");

// --- limits ------------------------------------------------------------------------------------

/** Page text below this many tokens (hashtags, mentions and links not counted) is "thin". */
export const THIN_TOKENS = 40;
/** Once page + video text reaches this, later (costlier) steps are skipped. */
export const ENOUGH_TOKENS = 120;
/** Characters of video text appended to the page text, labels included. */
export const SECTIONS_CAP = 6000;
export const MAX_BYTES = 60 * 1024 * 1024;
export const MAX_SECONDS = 180;
export const MAX_FRAMES = 40;
export const FRAME_EVERY_SECONDS = 2;
/** Frames shown to a vision model, per item. */
export const MAX_VISION_FRAMES = 8;
export const VISION_WIDTH = 768;
/** A frame this far (mean absolute difference, 0-255, on an 8x8 gray thumbnail) from every kept one counts as new. */
export const FRAME_DIFF = 10;
/** Frames darker than this on average (fades, black intros) are never sent. */
export const FRAME_MIN_BRIGHTNESS = 6;
const MAX_FRAME_BYTES = 300_000;
/** Gemini takes at most 20 MB per request, base64 included (x1.33): a clip beyond this is not inlined. */
export const MAX_INLINE_VIDEO_BYTES = 14 * 1024 * 1024;
export const TIMEOUTS = { captions: 60_000, download: 90_000, frames: 30_000, ocr: 90_000, audio: 30_000, speech: 180_000 } as const;

// --- which items -------------------------------------------------------------------------------

const hostIs = (host: string, ...domains: string[]) => domains.some((d) => host === d || host.endsWith(`.${d}`));

/** Known video hosts and the link shapes on them that can be a video. Ordinary articles never match. */
export function isVideoUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const host = u.hostname.toLowerCase();
  const path = u.pathname;
  if (hostIs(host, "youtube.com")) return /^\/(shorts\/[\w-]+|watch|live\/[\w-]+)/.test(path);
  if (host === "youtu.be") return path.length > 1;
  if (hostIs(host, "instagram.com")) return /^\/(?:[\w.]+\/)?(reels?|p|tv)\/[\w-]+/.test(path);
  // share/<id> is any post, video or not: behind a login wall its real address is never seen, so yt-dlp gets to look (a photo costs one quick "unsupported").
  if (hostIs(host, "facebook.com")) return /^\/(reels?\/|watch|share\/(v|r)\/|share\/[\w-]+\/?$|.+\/videos\/|video\.php|videos\/)/.test(path);
  if (host === "fb.watch") return true;
  if (hostIs(host, "threads.net", "threads.com")) return /\/post\//.test(path);
  if (hostIs(host, "tiktok.com")) return /^\/(@[^/]+\/video\/|t\/|v\/|embed\/)/.test(path) || host.startsWith("vm.") || host.startsWith("vt.");
  if (hostIs(host, "x.com", "twitter.com")) return /^\/[^/]+\/status\/\d+/.test(path);
  if (hostIs(host, "douyin.com")) return /^\/(video\/|note\/)/.test(path) || host.startsWith("v.");
  if (hostIs(host, "iesdouyin.com")) return /\/video\//.test(path);
  if (hostIs(host, "xiaohongshu.com")) return /^\/(explore\/|discovery\/item\/|user\/profile\/[^/]+\/)/.test(path);
  if (host === "xhslink.com" || host.endsWith(".xhslink.com")) return true;
  return false;
}

/** Hashtags, mentions and links carry no meaning for "is there anything to summarise?". */
export function substance(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[#@][\p{L}\p{N}_]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const isThin = (text: string): boolean => estimateTokens(substance(text)) < THIN_TOKENS;

/**
 * The decision, without any I/O: should this digest be read from its video? A thin page always; a YouTube
 * page always too, because its description rarely says what the video says (its captions are one metadata
 * request away, and a page that is not thin stops after them: no download, no OCR, no speech).
 */
export function wantsVideo(digest: Pick<Digest, "kind" | "url" | "text">, env: NodeJS.ProcessEnv = process.env): boolean {
  if (videoMode(env) === "off") return false;
  if (digest.kind !== "video" && digest.kind !== "post") return false;
  return isVideoUrl(digest.url) && (isThin(digest.text) || youtubeWatchUrl(digest.url) !== undefined);
}

// --- tools -------------------------------------------------------------------------------------

export interface VideoTools {
  ytdlp?: string;
  /** A JavaScript runtime yt-dlp can use to solve YouTube's player challenges (deno is on by default; node and bun must be named). */
  jsRuntime?: JsRuntime;
  ffmpeg?: string;
  tesseract?: string;
  whisper?: { bin: string; kind: "openai" | "cpp" };
}

export interface JsRuntime {
  name: "deno" | "node" | "bun";
  /** The `--js-runtimes` argument, or undefined when yt-dlp already enables this runtime by itself (deno). */
  flag?: string;
}

/**
 * deno first (yt-dlp turns it on by itself), then node, then bun. `--js-runtimes RUNTIME[:PATH]` is how the others are
 * enabled. DRIFTNET_YTDLP_JS_RUNTIME=off|deno|node|bun|<name>:<path> overrides; node falls back to the running
 * process's own binary, which exists whenever driftnet does.
 */
export function detectJsRuntime(env: NodeJS.ProcessEnv = process.env, execPath: string | null = process.execPath): JsRuntime | undefined {
  const o = env.DRIFTNET_YTDLP_JS_RUNTIME?.trim();
  if (o?.toLowerCase() === "off") return undefined;
  if (o) {
    const name = /^(deno|node|bun)\b/i.exec(o)?.[1]?.toLowerCase() as JsRuntime["name"] | undefined;
    return name ? { name, ...(name === "deno" && !o.includes(":") ? {} : { flag: o }) } : undefined;
  }
  if (onPath("deno", env)) return { name: "deno" };
  if (onPath("node", env)) return { name: "node", flag: "node" };
  if (onPath("bun", env)) return { name: "bun", flag: "bun" };
  return execPath && /(^|[\\/])node(\.exe)?$/i.test(execPath) ? { name: "node", flag: `node:${execPath}` } : undefined;
}

/** A readable reason when yt-dlp's last line is about the missing JS runtime or a failed challenge; the original line otherwise. */
export function ytdlpReason(line: string, runtime: JsRuntime | undefined): string {
  if (/JavaScript runtime|js[- ]runtime|n challenge|nsig|signature solving/i.test(line)) {
    return runtime
      ? `yt-dlp could not solve YouTube's player challenge with ${runtime.name} (update yt-dlp, or set DRIFTNET_YTDLP_JS_RUNTIME): ${line}`
      : `yt-dlp needs a JavaScript runtime (deno, node or bun) to read YouTube; none found: ${line}`;
  }
  return line;
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      accessSync(full, constants.X_OK);
      if (statSync(full).isFile()) return full;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** Tools found on PATH, or named by DRIFTNET_YTDLP / _FFMPEG / _TESSERACT / _WHISPER. Nothing runs here. */
export function videoTools(env: NodeJS.ProcessEnv = process.env): VideoTools {
  if (videoMode(env) === "off") return {};
  const pick = (override: string | undefined, ...names: string[]): string | undefined => {
    const o = override?.trim();
    if (o) return o;
    for (const n of names) {
      const found = onPath(n, env);
      if (found) return found;
    }
    return undefined;
  };
  const whisperOverride = env.DRIFTNET_WHISPER?.trim();
  const whisperBin = pick(whisperOverride, "whisper", "whisper-cli");
  const tools: VideoTools = {};
  const ytdlp = pick(env.DRIFTNET_YTDLP, "yt-dlp");
  const ffmpeg = pick(env.DRIFTNET_FFMPEG, "ffmpeg");
  const tesseract = pick(env.DRIFTNET_TESSERACT, "tesseract");
  if (ytdlp) {
    tools.ytdlp = ytdlp;
    const jsRuntime = detectJsRuntime(env);
    if (jsRuntime) tools.jsRuntime = jsRuntime;
  }
  if (ffmpeg) tools.ffmpeg = ffmpeg;
  if (tesseract) tools.tesseract = tesseract;
  if (whisperBin) tools.whisper = { bin: whisperBin, kind: /whisper-cli|whisper-cpp/.test(whisperBin) ? "cpp" : "openai" };
  return tools;
}

/** "yt-dlp, ffmpeg, tesseract" (or "none"), for a startup line. */
export function describeVideoTools(tools: VideoTools): string {
  const names = [tools.ytdlp && `yt-dlp${tools.jsRuntime ? ` (js: ${tools.jsRuntime.name})` : ""}`, tools.ffmpeg && "ffmpeg", tools.tesseract && "tesseract", tools.whisper && "whisper"].filter(
    Boolean,
  );
  return names.length ? names.join(", ") : "none";
}

// --- running processes -------------------------------------------------------------------------

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}
/** Injectable so tests never start a real process. Must resolve (not reject) on timeout, with `timedOut`. */
export type SpawnFn = (bin: string, args: string[], opts: RunOptions) => Promise<RunResult>;

/** No shell, own process group: a timeout kills yt-dlp's ffmpeg and whisper's workers too. */
export const defaultSpawn: SpawnFn = (bin, args, opts) =>
  new Promise((resolve) => {
    const child = nodeSpawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.stdout.on("data", (d) => {
      if (stdout.length < 2_000_000) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 100_000) stderr += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      child.kill("SIGKILL");
      // 'close' may never come if a grandchild keeps the pipes open.
      setTimeout(() => finish(null), 500).unref();
    }, opts.timeoutMs);
    child.on("error", (err) => {
      stderr += (err as NodeJS.ErrnoException).code === "ENOENT" ? `${bin} not found` : String(err);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });

function killTree(pid: number | undefined): void {
  if (!pid || process.platform === "win32") return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** driftnet's secrets and vendor API keys never reach a tool that handles a stranger's link. */
export function scrubbedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const drop = /^(DRIFTNET_|TYPESAFE_|TELEGRAM_|DISCORD_|LINE_|SLACK_|GITHUB_TOKEN$|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_API_KEY$)/;
  return Object.fromEntries(Object.entries(env).filter(([k]) => !drop.test(k)));
}

// --- text helpers ------------------------------------------------------------------------------

/** WebVTT / SRT -> plain lines. Auto-captions repeat each line as they scroll; consecutive repeats are dropped. */
export function parseSubtitles(raw: string): string {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = stripTags(line, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&") // last, or "&amp;lt;" is decoded twice
      .trim();
    if (!t || /^WEBVTT/.test(t) || /^(?:(?:Kind|Language):|(?:NOTE|STYLE)$|NOTE\s)/.test(t) || /--!?>/.test(t) || /^\d+$/.test(t)) continue;
    if (out[out.length - 1] === t || out.slice(-3).includes(t)) continue;
    out.push(t);
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** OCR output from many near-identical frames -> each distinct line once, junk removed. */
export function dedupeLines(chunks: string[]): string[] {
  const kept: { text: string; key: string }[] = [];
  for (const chunk of chunks) {
    for (const raw of chunk.split(/\r?\n/)) {
      const text = raw.replace(/\s+/g, " ").trim();
      const key = norm(text);
      const cjk = (text.match(/[㐀-鿿぀-ヿ]/g) ?? []).length;
      if (key.length < 3 && cjk < 2) continue;
      // Mostly symbols: OCR noise from a texture, not text.
      const wordish = (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
      if (wordish / text.length < 0.5) continue;
      // The same line, or one that is a (partial) read of a longer line we have, or the reverse.
      const dup = kept.findIndex((k) => k.key === key || (key.length >= 6 && k.key.includes(key)) || (k.key.length >= 6 && key.includes(k.key)));
      if (dup >= 0) {
        if (key.length > kept[dup]!.key.length) kept[dup] = { text, key };
        continue;
      }
      kept.push({ text, key });
    }
  }
  return kept.map((k) => k.text);
}

export interface Section {
  label: string;
  text: string;
}

/** Labelled sections, each cut to what is left of the cap; the whole stays within `cap` characters. */
export function composeSections(sections: Section[], cap = SECTIONS_CAP): string {
  const parts: string[] = [];
  let used = 0;
  for (const s of sections) {
    const text = s.text.trim();
    if (!text) continue;
    const head = `[${s.label}]\n`;
    const sep = parts.length ? 2 : 0;
    const room = cap - used - sep - head.length;
    if (room < 20) break;
    const body = text.length > room ? text.slice(0, room - 1).trimEnd() + "…" : text;
    parts.push(head + body);
    used += sep + head.length + body.length;
  }
  return parts.join("\n\n");
}

// --- one process at a time ---------------------------------------------------------------------

class Gate {
  private active = false;
  private readonly waiting: (() => void)[] = [];
  async run<R>(fn: () => Promise<R>): Promise<R> {
    if (this.active) await new Promise<void>((r) => this.waiting.push(r));
    this.active = true;
    try {
      return await fn();
    } finally {
      this.active = false;
      this.waiting.shift()?.();
    }
  }
}
/** At most one video job in the whole process: a burst of reels queues instead of taking the machine down. */
const gate = new Gate();

// --- the job -----------------------------------------------------------------------------------

export interface VideoDeps {
  tools?: VideoTools;
  spawn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
  /** Where the private temp dir is created. */
  tmpRoot?: string;
  /** Host name -> addresses. Tests answer from a fake. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** What the configured summary model accepts (Summarizer.media). Absent = text only: watch and vision never run. */
  media?: MediaSupport;
}

export class VideoRefused extends Error {}

/** Refuse private/local targets before a URL is handed to yt-dlp (which does its own networking). */
export async function assertPublicVideoUrl(url: string, deps: Pick<VideoDeps, "env" | "resolveHost"> = {}): Promise<void> {
  const env = deps.env ?? process.env;
  if (!URL.canParse(url)) throw new VideoRefused("not a URL");
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new VideoRefused(`${u.protocol} links are not read`);
  if (env.DRIFTNET_ALLOW_PRIVATE_URLS === "1") return;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new VideoRefused(`${host} is a private or local address`);
    return;
  }
  const resolveHost = deps.resolveHost ?? (async (h: string) => (await lookup(h, { all: true, verbatim: true })).map((a) => a.address));
  const addresses = await resolveHost(host).catch(() => [] as string[]);
  if (!addresses.length) throw new VideoRefused(`${host} did not resolve`);
  if (!addresses.every(isPublicAddress)) throw new VideoRefused(`${host} resolves to a private or local address`);
}

export interface VideoReading {
  sections: Section[];
  /** Which steps produced something: "captions", "ocr", "speech", "watch", "vision". */
  steps: string[];
  title?: string;
  /** Frames or the video itself, for the one summary request. */
  attachments: Attachment[];
  /** yt-dlp was started for this link (so an empty result means "could not read it", not "no tools"). */
  ran: boolean;
  /** Why a step found nothing, when a tool said so (yt-dlp's last line: a 429, a login wall), for the log. */
  reason?: string;
}

/** https://www.youtube.com/watch?v=ID for any YouTube link shape (watch, shorts, live, youtu.be), else undefined. */
export function youtubeWatchUrl(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  let id: string | null | undefined;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (hostIs(host, "youtube.com")) {
    id = /^\/(?:shorts|live)\/([^/]+)/.exec(u.pathname)?.[1] ?? (u.pathname === "/watch" ? u.searchParams.get("v") : undefined);
  }
  return id && /^[\w-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : undefined;
}

/**
 * Which of the 8x8 gray thumbnails (64 bytes each, in order) are worth showing a model: not near-black, and not
 * within FRAME_DIFF of one already kept; at most `max`, spread evenly over what is left.
 */
export function pickDistinctFrames(thumbs: Uint8Array, max = MAX_VISION_FRAMES): number[] {
  const SIZE = 64;
  const n = Math.floor(thumbs.length / SIZE);
  const tile = (i: number) => thumbs.subarray(i * SIZE, (i + 1) * SIZE);
  const kept: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = tile(i);
    if (t.reduce((a, b) => a + b, 0) / SIZE < FRAME_MIN_BRIGHTNESS) continue;
    const distinct = kept.every((k) => {
      const o = tile(k);
      let d = 0;
      for (let j = 0; j < SIZE; j++) d += Math.abs(t[j]! - o[j]!);
      return d / SIZE >= FRAME_DIFF;
    });
    if (distinct) kept.push(i);
  }
  return kept.length <= max ? kept : Array.from({ length: max }, (_, k) => kept[Math.floor((k * kept.length) / max)]!);
}

/** Subtitle languages worth reading when the video's own language has none, in order. */
const SUB_PREFERRED = ["en", "zh-Hant", "zh-TW", "zh-Hans", "zh-CN", "zh", "ja", "ko", "es", "fr", "de", "pt", "id", "th", "vi"];

/** What yt-dlp's info.json says about a video; everything is optional and untrusted. */
export interface VideoInfo {
  title?: unknown;
  description?: unknown;
  duration?: unknown;
  language?: unknown;
  subtitles?: unknown;
  automatic_captions?: unknown;
}

/**
 * The one subtitle track to fetch: a track written by a person, in the video's own language or the first preferred
 * one; else the untranslated auto-caption ("xx-orig"), else an auto-caption in a preferred language. One track,
 * because YouTube lists 150+ machine translations and answers 429 when several are asked for at once.
 */
export function pickSubtitleTrack(info: VideoInfo): { lang: string; auto: boolean } | undefined {
  const keys = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v as object) : []);
  const own = typeof info.language === "string" && info.language.trim() ? info.language.trim() : undefined;
  const wanted = [...new Set([...(own ? [own] : []), ...SUB_PREFERRED])];
  const find = (have: string[], want: string) => have.find((k) => k.toLowerCase() === want.toLowerCase() || k.toLowerCase().startsWith(`${want.toLowerCase()}-`));
  const human = keys(info.subtitles).filter((k) => !/-orig$/.test(k));
  for (const w of wanted) {
    const k = find(human, w);
    if (k) return { lang: k, auto: false };
  }
  const auto = keys(info.automatic_captions);
  const orig = auto.find((k) => /-orig$/.test(k));
  if (orig) return { lang: orig, auto: true };
  for (const w of wanted) {
    const k = auto.find((x) => x.toLowerCase() === w.toLowerCase());
    if (k) return { lang: k, auto: true };
  }
  return undefined;
}

/** "119K views · 2.4K reactions | caption…" (how Facebook titles a reel) → the caption's first line, at most 120 characters. */
export function videoTitle(raw: string): string {
  // The counts and the caption share the first line; a caption that starts on the next one is still the title.
  const nl = raw.indexOf("\n");
  const bar = raw.indexOf("|");
  const line = (nl >= 0 && bar > nl ? raw : withoutCounts(raw)).split("\n")[0]!.trim();
  return line.length > 120 ? line.slice(0, 117) + "…" : line;
}

const lastLine = (s: string) =>
  s
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
    ?.slice(0, 200) ?? "";
const HAS_CJK = /[぀-ヿ㐀-鿿가-힯]/;

const FILTER_SCALE = `fps=1/${FRAME_EVERY_SECONDS},scale='min(960,iw)':-2`;
const VISION_SCALE = `fps=1/${FRAME_EVERY_SECONDS},scale='min(${VISION_WIDTH},iw)':-2`;
const THUMB_SCALE = `fps=1/${FRAME_EVERY_SECONDS},scale=8:8:flags=area,format=gray`;
const INLINE_MIME: Record<string, string> = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };

/** Runs the steps for one video inside `dir`. Exposed for tests; use `enrichFromVideo` in the pipeline. */
export async function readVideo(url: string, page: string, dir: string, deps: Required<Pick<VideoDeps, "spawn" | "tools" | "env">> & Pick<VideoDeps, "media">): Promise<VideoReading> {
  const { spawn, tools } = deps;
  const env = scrubbedEnv(deps.env);
  const reading: VideoReading = { sections: [], steps: [], attachments: [], ran: false };
  const ytdlp = tools.ytdlp;
  if (!ytdlp) return reading;
  reading.ran = true;
  const media = deps.media ?? {};
  const ytUrl = videoMode(deps.env) === "watch" && media.videoUrl ? youtubeWatchUrl(url) : undefined;
  const wantWatch = videoMode(deps.env) === "watch" && (!!ytUrl || !!media.videoInline);
  const wantVision = framesMode(deps.env) === "vision" && !!media.images && !!tools.ffmpeg;
  const ffArgs = tools.ffmpeg ? ["--ffmpeg-location", tools.ffmpeg] : [];
  const have = () => estimateTokens(substance(page)) + reading.sections.reduce((n, s) => n + estimateTokens(s.text), 0);
  // No --no-warnings: with --ignore-errors a refused subtitle or a login wall is reported as a warning, and that line is the reason we log.
  // DRIFTNET_YTDLP_COOKIES: a cookies.txt exported from a logged-in browser, for sites that show anonymous visitors nothing.
  const cookies = deps.env.DRIFTNET_YTDLP_COOKIES?.trim();
  // DRIFTNET_YTDLP_IMPERSONATE: a browser for yt-dlp to look like (chrome, safari, firefox…); needs curl_cffi next to yt-dlp.
  const impersonate = deps.env.DRIFTNET_YTDLP_IMPERSONATE?.trim();
  const base = [
    "--ignore-config",
    "--no-playlist",
    "--no-progress",
    "--socket-timeout",
    "15",
    "--retries",
    "1",
    ...(cookies ? ["--cookies", cookies] : []),
    ...(impersonate ? ["--impersonate", impersonate] : []),
    ...(tools.jsRuntime?.flag ? ["--js-runtimes", tools.jsRuntime.flag] : []),
  ];
  const out = ["-o", join(dir, "meta.%(ext)s"), "--", url];

  // 1. title, description, duration and the list of subtitle tracks: no download, one request.
  const meta = await spawn(ytdlp, [...base, "--ignore-errors", "--skip-download", "--write-info-json", ...out], { cwd: dir, env, timeoutMs: TIMEOUTS.captions });
  const infoPath = join(dir, "meta.info.json");
  let info: VideoInfo | undefined;
  try {
    info = JSON.parse(readFileSync(infoPath, "utf8"));
  } catch {
    // no info: yt-dlp could not read this link
  }
  if (!info && !meta.timedOut && meta.code !== 0) {
    reading.reason = ytdlpReason(lastLine(meta.stderr), tools.jsRuntime) || `yt-dlp exited ${meta.code}`;
    // Not a video at all (a photo post behind a share link): nothing for a transcript to be of.
    if (/Unsupported URL|There is no video|is not a video/i.test(meta.stderr)) reading.ran = false;
    return reading;
  }
  const title = typeof info?.title === "string" ? videoTitle(info.title) : "";
  const description = typeof info?.description === "string" ? info.description.trim() : "";
  const duration = typeof info?.duration === "number" && info.duration > 0 ? info.duration : undefined;
  if (title) reading.title = title;
  const pageKey = norm(page);
  if (description && estimateTokens(substance(description)) >= 5 && !(pageKey && pageKey.includes(norm(description).slice(0, 40)))) {
    reading.sections.push({ label: "description", text: description });
  }
  // 1b. one subtitle track, chosen from that list; --load-info-json spares the page a second read.
  const track = info ? pickSubtitleTrack(info) : undefined;
  if (track) {
    const subs = await spawn(
      ytdlp,
      [
        ...base,
        "--ignore-errors",
        "--skip-download",
        "--load-info-json",
        infoPath,
        track.auto ? "--write-auto-subs" : "--write-subs",
        "--sub-langs",
        track.lang,
        "--sub-format",
        "vtt/srt/best",
        ...out,
      ],
      { cwd: dir, env, timeoutMs: TIMEOUTS.captions },
    );
    const subFile = readdirSync(dir).find((f) => /^meta\..+\.(vtt|srt)$/.test(f));
    const captions = subFile ? parseSubtitles(readFileSync(join(dir, subFile), "utf8")) : "";
    if (captions) {
      reading.sections.push({ label: "captions", text: captions.slice(0, 4000) });
      reading.steps.push("captions");
    } else {
      reading.reason = lastLine(subs.stderr) || `no ${track.lang} subtitles came back`;
    }
  }
  // A page that is not thin (a YouTube description) only wanted its captions checked.
  if (have() >= ENOUGH_TOKENS || videoMode(deps.env) === "captions" || !isThin(page)) return reading;
  const cjk = HAS_CJK.test(page) || HAS_CJK.test(title) || HAS_CJK.test(description);
  const localTools = !!tools.tesseract || !!tools.whisper;
  const inlineWatch = wantWatch && !ytUrl;
  // A downloaded file is only needed by OCR, speech, frames, or an inline (non-YouTube) watch.
  if (!tools.ffmpeg || !(localTools || wantVision || inlineWatch)) return withWatch(reading, ytUrl, undefined, wantWatch, wantVision, have);

  // 2. the video itself, lowest quality that is still legible (>= 360p when offered), capped in size and length.
  // The length cap makes yt-dlp stream through ffmpeg, which is slow; a clip known to be short is fetched whole.
  const sections = duration !== undefined && duration <= MAX_SECONDS ? [] : ["--download-sections", `*0-${MAX_SECONDS}`];
  const dl = await spawn(ytdlp, [...base, ...ffArgs, "-f", "worst[height>=360]/worst", "--max-filesize", String(MAX_BYTES), ...sections, "-o", join(dir, "video.%(ext)s"), "--", url], {
    cwd: dir,
    env,
    timeoutMs: TIMEOUTS.download,
  });
  const found = readdirSync(dir)
    .map((f) => join(dir, f))
    .find((f) => /\/video\.[^/]+$/.test(f) && !/\.(part|ytdl|json)$/.test(f));
  const video = found && statSync(found).size <= MAX_BYTES ? found : undefined;
  if (!video) {
    reading.reason ??= dl.timedOut ? `download took longer than ${TIMEOUTS.download / 1000} s` : lastLine(dl.stderr) || "no video file came back";
    return withWatch(reading, ytUrl, undefined, wantWatch, wantVision, have);
  }

  if (tools.tesseract) {
    const ocr = await onScreenText(video, dir, deps, env, () => have(), cjk);
    if (ocr) {
      reading.sections.push({ label: "on-screen text", text: ocr });
      reading.steps.push("ocr");
    }
  }
  // 3. speech, only when everything cheaper left the item thin.
  if (have() < ENOUGH_TOKENS && tools.whisper) {
    const speech = await transcribe(video, dir, deps, env);
    if (speech) {
      reading.sections.push({ label: "speech", text: speech });
      reading.steps.push("speech");
    }
  }
  return withWatch(reading, ytUrl, video, wantWatch, wantVision, have, async () => visionFrames(video, dir, deps, env));
}

/** 4. Still thin after every local step: let the model see it. Watch beats frames; frames are the fallback. Never reached when `have()` is enough. */
async function withWatch(
  reading: VideoReading,
  ytUrl: string | undefined,
  video: string | undefined,
  wantWatch: boolean,
  wantVision: boolean,
  have: () => number,
  frames?: () => Promise<Attachment[]>,
): Promise<VideoReading> {
  if (have() >= ENOUGH_TOKENS) return reading;
  if (wantWatch) {
    if (ytUrl) {
      reading.attachments.push({ type: "video_url", mime: "video/mp4", url: ytUrl });
    } else if (video) {
      const mime = INLINE_MIME[video.split(".").pop()!.toLowerCase()];
      if (mime && statSync(video).size <= MAX_INLINE_VIDEO_BYTES) {
        reading.attachments.push({ type: "video_inline", mime, data: readFileSync(video).toString("base64") });
      }
    }
    if (reading.attachments.length) {
      reading.steps.push("watch");
      return reading;
    }
  }
  if (wantVision && frames) {
    const shots = await frames();
    if (shots.length) {
      reading.attachments.push(...shots);
      reading.steps.push("vision");
    }
  }
  return reading;
}

/** One ffmpeg run: JPEG candidates (<= 768 px wide) plus 8x8 gray thumbnails; distinct, non-black ones, at most 8. */
async function visionFrames(video: string, dir: string, ctx: Ctx, env: NodeJS.ProcessEnv): Promise<Attachment[]> {
  const out = join(dir, "vframes");
  mkdirSync(out);
  const thumbs = join(dir, "thumbs.raw");
  await ctx.spawn(
    ctx.tools.ffmpeg!,
    [
      "-nostdin",
      "-v",
      "error",
      "-t",
      String(MAX_SECONDS),
      "-i",
      video,
      "-vf",
      VISION_SCALE,
      "-q:v",
      "6",
      "-frames:v",
      String(MAX_FRAMES),
      join(out, "v%03d.jpg"),
      "-vf",
      THUMB_SCALE,
      "-frames:v",
      String(MAX_FRAMES),
      "-f",
      "rawvideo",
      thumbs,
    ],
    { cwd: dir, env, timeoutMs: TIMEOUTS.frames },
  );
  const files = readdirSync(out)
    .filter((f) => f.endsWith(".jpg"))
    .sort()
    .slice(0, MAX_FRAMES);
  let picks: number[];
  try {
    picks = pickDistinctFrames(readFileSync(thumbs)).filter((i) => i < files.length);
  } catch {
    // No thumbnails: spread evenly instead of sending nothing.
    picks = files.length <= MAX_VISION_FRAMES ? files.map((_, i) => i) : Array.from({ length: MAX_VISION_FRAMES }, (_, k) => Math.floor((k * files.length) / MAX_VISION_FRAMES));
  }
  const shots: Attachment[] = [];
  for (const i of picks.slice(0, MAX_VISION_FRAMES)) {
    const path = join(out, files[i]!);
    if (statSync(path).size > MAX_FRAME_BYTES) continue;
    shots.push({ type: "image", mime: "image/jpeg", data: readFileSync(path).toString("base64") });
  }
  return shots;
}

let langCache = new Map<string, string>();
/** eng + chi_tra + chi_sim, whichever tesseract has installed. */
async function ocrLanguages(bin: string, spawn: SpawnFn, cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const cached = langCache.get(bin);
  if (cached !== undefined) return cached || undefined;
  const r = await spawn(bin, ["--list-langs"], { cwd, env, timeoutMs: 10_000 });
  const installed = new Set(r.stdout.split(/\r?\n/).map((l) => l.trim()));
  const langs = ["eng", "chi_tra", "chi_sim"].filter((l) => installed.has(l)).join("+");
  langCache.set(bin, langs);
  return langs || undefined;
}
/** Tests only. */
export const resetVideoCaches = (): void => {
  langCache = new Map();
  ytdlpChecked = new Map();
  staleYtdlp = undefined;
};

// --- yt-dlp age ---------------------------------------------------------------------------------

/** Days since a yt-dlp release (versions are dates, YYYY.MM.DD); undefined for anything else. */
export function ytdlpAgeDays(version: string, now = Date.now()): number | undefined {
  const m = /^(\d{4})\.(\d{1,2})\.(\d{1,2})/.exec(version.trim());
  if (!m) return undefined;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? undefined : Math.floor((now - t) / 86_400_000);
}
/** Sites change their pages every few weeks; a yt-dlp older than this mostly fails on them. */
export const YTDLP_STALE_DAYS = 120;
let ytdlpChecked = new Map<string, Promise<string | undefined>>();
let staleYtdlp: string | undefined;

/**
 * `yt-dlp --version`, once per binary. An old one is logged at the first video, and
 * named again every time a video cannot be read: that is usually why.
 */
export function checkYtdlp(bin: string, spawn: SpawnFn = defaultSpawn, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  let p = ytdlpChecked.get(bin);
  if (!p) {
    p = spawn(bin, ["--version"], { cwd: tmpdir(), env: scrubbedEnv(env), timeoutMs: 10_000 }).then(
      (r) => {
        const version = r.code === 0 ? (r.stdout.trim().split("\n")[0] ?? "") : "";
        const days = ytdlpAgeDays(version);
        if (days !== undefined && days > YTDLP_STALE_DAYS) {
          staleYtdlp = `yt-dlp ${version} is ${Math.round(days / 30)} months old; sites change often, so update it (brew upgrade yt-dlp / pip install -U yt-dlp)`;
          console.warn(`[driftnet] ${staleYtdlp}`);
        }
        return version || undefined;
      },
      () => undefined,
    );
    ytdlpChecked.set(bin, p);
  }
  return p;
}
/** The stale-version line, when there is one, to append to a "could not read" warning. */
export const ytdlpAdvice = (): string | undefined => staleYtdlp;

type Ctx = Required<Pick<VideoDeps, "spawn" | "tools" | "env">>;

/**
 * ~1 frame every 2 s (max 40, scaled down) -> tesseract, repeated lines dropped. A Chinese or Japanese clip read
 * with an English-only tesseract comes back as pages of noise that count as "enough text" and keep speech from
 * running, so when the source is CJK and no CJK language is installed, OCR is skipped.
 */
async function onScreenText(video: string, dir: string, ctx: Ctx, env: NodeJS.ProcessEnv, have: () => number, cjk: boolean): Promise<string> {
  const { spawn, tools } = ctx;
  const langs = await ocrLanguages(tools.tesseract!, spawn, dir, env);
  if (cjk && !langs?.includes("chi_")) {
    console.warn("[driftnet] video: on-screen text skipped, tesseract has no chi_tra/chi_sim for a Chinese clip");
    return "";
  }
  const framesDir = join(dir, "frames");
  mkdirSync(framesDir);
  await spawn(tools.ffmpeg!, ["-nostdin", "-v", "error", "-t", String(MAX_SECONDS), "-i", video, "-vf", FILTER_SCALE, "-frames:v", String(MAX_FRAMES), join(framesDir, "f%03d.png")], {
    cwd: dir,
    env,
    timeoutMs: TIMEOUTS.frames,
  });
  const frames = readdirSync(framesDir)
    .filter((f) => f.endsWith(".png"))
    .sort()
    .slice(0, MAX_FRAMES);
  if (!frames.length) return "";
  const deadline = Date.now() + TIMEOUTS.ocr;
  const chunks: string[] = [];
  for (const f of frames) {
    const left = deadline - Date.now();
    if (left < 1000) break;
    const r = await spawn(tools.tesseract!, [join(framesDir, f), "stdout", "--psm", "11", ...(langs ? ["-l", langs] : [])], { cwd: dir, env, timeoutMs: left });
    if (r.timedOut) break;
    if (r.code === 0 && r.stdout.trim()) chunks.push(r.stdout);
    // Enough text already: the remaining frames would only repeat it.
    if (have() + estimateTokens(dedupeLines(chunks).join("\n")) >= ENOUGH_TOKENS) break;
  }
  return dedupeLines(chunks).join("\n");
}

/** First 3 minutes -> 16 kHz mono wav -> whisper (openai-whisper CLI, or whisper.cpp with DRIFTNET_WHISPER_MODEL), language auto. */
async function transcribe(video: string, dir: string, ctx: Ctx, env: NodeJS.ProcessEnv): Promise<string> {
  const { spawn, tools } = ctx;
  const wav = join(dir, "audio.wav");
  const ff = await spawn(tools.ffmpeg!, ["-nostdin", "-v", "error", "-t", String(MAX_SECONDS), "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", wav], {
    cwd: dir,
    env,
    timeoutMs: TIMEOUTS.audio,
  });
  if (ff.code !== 0) return "";
  const w = tools.whisper!;
  // openai-whisper decodes through the ffmpeg on its PATH.
  const wenv = { ...env, PATH: [dirname(tools.ffmpeg!), env.PATH].filter((p) => p && p !== ".").join(delimiter) };
  const model = ctx.env.DRIFTNET_WHISPER_MODEL?.trim();
  if (w.kind === "cpp") {
    if (!model) return "";
    const r = await spawn(w.bin, ["-m", model, "-f", wav, "-l", "auto", "-nt", "-np"], { cwd: dir, env: wenv, timeoutMs: TIMEOUTS.speech });
    return r.code === 0 ? r.stdout.replace(/\s+/g, " ").trim() : "";
  }
  const r = await spawn(w.bin, [wav, "--model", model || "base", "--output_format", "txt", "--output_dir", dir, "--fp16", "False", "--verbose", "False"], {
    cwd: dir,
    env: wenv,
    timeoutMs: TIMEOUTS.speech,
  });
  if (r.code !== 0) {
    // A broken install (missing library, no model) should be visible, not silently "no speech".
    if (!r.timedOut) console.warn(`[driftnet] whisper exited ${r.code}: ${r.stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
    return "";
  }
  try {
    return readFileSync(join(dir, "audio.txt"), "utf8").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

export interface VideoEnrichment {
  digest: Digest;
  /** Item flags to add: "video-read" plus one per step that produced something ("video-captions", "video-ocr", "video-speech", "video-watch", "video-vision"), or "needs-transcript". */
  flags: string[];
  /** Frames or the video, to attach to the one summary request. */
  attachments: Attachment[];
  /** Every step ran and found nothing: leave the item for an agent with video tools (flag "needs-transcript"). */
  needsTranscript: boolean;
}

/**
 * Adds "[captions]", "[on-screen text]" and "[speech]" sections to a thin video digest.
 * Never throws: a missing tool, a refused host or a failing step leaves the digest as it was.
 * The result still goes through the pollution guard like any page text.
 */
export async function enrichFromVideo(digest: Digest, deps: VideoDeps = {}): Promise<VideoEnrichment> {
  const env = deps.env ?? process.env;
  const none: VideoEnrichment = { digest, flags: [], attachments: [], needsTranscript: false };
  if (!wantsVideo(digest, env)) return none;
  const tools = deps.tools ?? videoTools(env);
  if (!tools.ytdlp) return none;
  try {
    await assertPublicVideoUrl(digest.url, { env, ...(deps.resolveHost ? { resolveHost: deps.resolveHost } : {}) });
  } catch (err) {
    console.warn(`[driftnet] video skipped for ${digest.url}: ${(err as Error).message}`);
    return none;
  }
  const spawn = deps.spawn ?? defaultSpawn;
  // The real binary only (tests inject a spawn): is it recent enough to still know the sites?
  if (!deps.spawn) void checkYtdlp(tools.ytdlp, defaultSpawn, env);
  const stale = () => (ytdlpAdvice() ? ` — ${ytdlpAdvice()}` : "");
  return gate.run(async () => {
    const dir = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), "driftnet-video-"));
    try {
      const reading = await readVideo(digest.url, digest.text, dir, { spawn, tools, env, ...(deps.media ? { media: deps.media } : {}) });
      const extra = composeSections(reading.sections);
      if (!extra && !reading.attachments.length) {
        if (reading.ran) console.warn(`[driftnet] video: nothing to read in ${digest.url}${reading.reason ? ` (${reading.reason})` : ""}${stale()}`);
        return reading.ran ? { ...none, flags: ["needs-transcript"], needsTranscript: true } : none;
      }
      const text = !extra ? digest.text : digest.text.trim() ? `${digest.text.trim()}\n\n${extra}` : extra;
      // A page that only knew its own address gets the video's title.
      const untitled = !digest.title || digest.title === digest.url || (URL.canParse(digest.url) && digest.title === new URL(digest.url).hostname);
      return {
        digest: { ...digest, text, title: untitled && reading.title ? reading.title : digest.title },
        flags: reading.steps.length ? ["video-read", ...reading.steps.map((s) => `video-${s}`)] : [],
        attachments: reading.attachments,
        needsTranscript: false,
      };
    } catch (err) {
      console.warn(`[driftnet] video read failed for ${digest.url}: ${(err as Error).message}${stale()}`);
      return none;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
