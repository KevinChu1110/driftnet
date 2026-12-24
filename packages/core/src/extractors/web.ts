import type { Digest, Kind, MediaRef } from "../types.ts";
import { decodeEntities, type FetchResult, fetchText, metaTags, withoutCounts } from "./http.ts";
import { mediaKindOf, normalizeMedia } from "../media.ts";
import { clipTokens, digestBudget, outlineHtml, outlineMarkdown } from "../digest.ts";
import { canonicalize, extractUrls, hostOf } from "../url.ts";
import { attrs, bodyBlock, firstBlock, stripBlocks, stripTags, Tags } from "../html.ts";

/** Sites that hide the post behind a login wall for anonymous fetches. */
const SOCIAL_HOSTS = [
  "threads.net",
  "threads.com",
  "facebook.com",
  "fb.watch",
  "instagram.com",
  "x.com",
  "twitter.com",
  "linkedin.com",
  "tiktok.com",
  "xiaohongshu.com",
  "xhslink.com",
  "douyin.com",
  "iesdouyin.com",
];

export function isSocial(url: string): boolean {
  const host = hostOf(url);
  return SOCIAL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * Generic page: meta tags + visible text. For social sites the anonymous page is
 * usually a login wall, but og:description often still carries the post text —
 * and the user's own chat note fills the rest.
 */
export async function extractWeb(url: string): Promise<Digest | null> {
  // Sites that serve Markdown to agents (Cloudflare "Markdown for Agents" and friends) answer with it; the rest ignore the preference.
  const page = await fetchText(url, { headers: { accept: "text/markdown, text/html;q=0.9, */*;q=0.1" } });
  if (page.status >= 400) return null;
  return { ...digestOf(url, page), httpOnly: page.url.startsWith("http://") };
}

function digestOf(url: string, page: FetchResult): Digest {
  // Redirected to a login wall: the page tells us nothing, and its URL is not
  // the item's URL. Keep the shared one so a browser capture can fill it in.
  if (isLoginWall(page.url)) {
    return { url, kind: isSocial(url) ? "post" : "other", title: hostOf(url), text: "", outlinks: [], meta: { site: hostOf(url) } };
  }
  if (!page.body) {
    // Not a web page: a PDF, a video file, an image. Name it after the file.
    const file = decoded(new URL(page.url).pathname.split("/").filter(Boolean).pop() ?? "") || hostOf(url);
    const kind: Kind = page.contentType.startsWith("video/") ? "video" : page.contentType === "application/pdf" ? "article" : "other";
    return { url: canonicalize(page.url) ?? url, kind, title: file, text: "", outlinks: [], meta: { site: hostOf(url), type: page.contentType } };
  }
  if (page.contentType === "text/markdown") return markdownDigest(url, page.url, page.body);
  const meta = metaTags(page.body);
  const comment = hackerNewsComment(page.body, page.url);
  if (comment) {
    return {
      url: canonicalize(page.url) ?? url,
      kind: "post",
      title: firstLine(meta["og:title"] ?? meta["title"] ?? "") || hostOf(url),
      text: clipTokens(comment.text, digestBudget()),
      outlinks: comment.links.filter((u) => hostOf(u) !== hostOf(url)).slice(0, 10),
      meta: { site: hostOf(url) },
    };
  }
  const social = isSocial(url);
  // Facebook/Instagram put the full caption in og:title (prefixed with view counts)
  // and a truncated copy in og:description.
  const caption = withoutCounts(meta["og:title"] ?? "");
  const short = meta["og:description"] ?? meta["description"] ?? "";
  const description = social && caption.length > short.length ? caption : short;
  // Social pages are login walls apart from their meta caption; others get an outline.
  const budget = digestBudget();
  const lead = clipTokens(description, Math.floor(budget / 3));
  const body = social ? "" : outlineHtml(page.body, budget - (lead ? Math.ceil(lead.length / 2) : 0));
  const text = [lead, body].filter(Boolean).join("\n\n");

  // Facebook no longer puts the caption in og:title for anonymous readers; the slug of og:url still carries it.
  const fallbackTitle = social && !caption && !short && /(^|\.)facebook\.com$/.test(hostOf(url)) ? slugTitle(meta["og:url"]) : "";
  const kind: Kind = social ? (meta["og:type"]?.startsWith("video") ? "video" : "post") : meta["og:type"]?.startsWith("video") ? "video" : meta["og:type"] === "article" ? "article" : "product";

  return {
    url: canonicalize(page.url) ?? url,
    kind,
    title: firstLine(social ? caption || short || fallbackTitle : (meta["og:title"] ?? meta["twitter:title"] ?? meta["title"] ?? "")) || hostOf(url),
    text,
    outlinks: [...new Set([...extractUrls(text), ...(social ? [] : contentLinks(page.body, page.url))])].filter((u) => hostOf(u) !== hostOf(url)).slice(0, 10),
    meta: { site: meta["og:site_name"] ?? hostOf(url) },
    media: pageImages(page.body, page.url, meta, kind === "video", social),
  };
}

/** Isolate the requested comment from Hacker News navigation and unrelated links. */
export function hackerNewsComment(html: string, url: string): { text: string; links: string[] } | null {
  const page = new URL(url);
  const id = page.searchParams.get("id");
  if (page.hostname !== "news.ycombinator.com" || page.pathname !== "/item" || !id || !/^\d+$/.test(id)) return null;
  const scan = new Tags(html);
  let inRow = false;
  for (let tag = scan.next(0); tag; tag = scan.next(tag.end)) {
    if (!inRow) {
      if (!tag.closing && tag.name === "tr" && attrs(tag.raw)["id"] === id) inRow = true;
      continue;
    }
    if (tag.closing && tag.name === "tr") break;
    if (tag.closing || tag.name !== "div" || !(attrs(tag.raw)["class"] ?? "").split(/\s+/).includes("commtext")) continue;
    const start = tag.start;
    let depth = 1;
    for (let next = scan.next(tag.end); next; next = scan.next(next.end)) {
      if (next.name !== "div") continue;
      depth += next.closing ? -1 : 1;
      if (depth !== 0) continue;
      const body = html.slice(start, next.end);
      const text = decodeEntities(stripTags(stripBlocks(body, ["script", "style"]).replace(/<br\s*\/?>|<\/p>/gi, " ")))
        .replace(/\s+/g, " ")
        .trim();
      return { text, links: contentLinks(body, url) };
    }
    break;
  }
  return null;
}

/** A page the server already sent as Markdown: the first `# ` heading is the title, the body goes through the usual token budget. */
export function markdownDigest(url: string, finalUrl: string, md: string): Digest {
  const body = md.replace(/^---\n[\s\S]*?\n---\n/, ""); // YAML front matter
  const heading = /^#\s+(.+)$/m
    .exec(body)?.[1]
    ?.replace(/[#*_`]/g, "")
    .trim();
  const text = outlineMarkdown(body, digestBudget());
  return {
    url: canonicalize(finalUrl) ?? url,
    kind: "article",
    title: firstLine(heading ?? "") || hostOf(url),
    text,
    outlinks: [...new Set(extractUrls(text))].filter((u) => hostOf(u) !== hostOf(url)).slice(0, 10),
    meta: { site: hostOf(url), type: "text/markdown" },
  };
}

const JUNK_IMG = /logo|icon|avatar|sprite|pixel|tracking|spacer|badge|emoji|favicon|1x1|blank/i;

/** og:image / twitter:image first, then (articles only) the first couple of large pictures in the body. */
export function pageImages(html: string, base: string, meta: Record<string, string>, video: boolean, social: boolean): MediaRef[] {
  const abs = (src: string): string | null => {
    try {
      const u = new URL(decodeEntities(src.trim()), base);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  };
  const out: MediaRef[] = [];
  for (const key of ["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"]) {
    const url = meta[key] ? abs(meta[key]!) : null;
    if (url) out.push({ url, kind: video ? "video" : mediaKindOf(url), alt: meta["og:image:alt"] ?? meta["twitter:image:alt"] ?? "" });
  }
  if (!social) {
    const body = stripBlocks(firstBlock(html, ["article", "main"]) ?? "", SIDE_BLOCKS);
    const scan = new Tags(body);
    let n = 0;
    for (let t = scan.next(0); t; t = scan.next(t.end)) {
      if (t.closing || t.name !== "img") continue;
      const a = attrs(t.raw);
      const src = a["src"];
      if (!src || src.startsWith("data:") || JUNK_IMG.test(src)) continue;
      const w = pixels(a["width"]),
        h = pixels(a["height"]);
      if (w < 300 || h < 150) continue; // unknown size (NaN) passes
      const url = abs(src);
      if (url) {
        out.push({ url, kind: mediaKindOf(url), alt: decodeEntities(a["alt"] ?? "") });
        if (++n >= 2) break;
      }
    }
  }
  return normalizeMedia(out);
}

const SIDE_BLOCKS = ["nav", "header", "footer", "aside", "script", "style"];

/** The leading number of a width/height attribute ("640", "640px"); NaN when absent. */
const pixels = (v: string | undefined) => Number(/^\s*(\d+)/.exec(v ?? "")?.[1] ?? NaN);

/** Links inside the main content (not nav, header, footer, sidebars), absolute and canonical. */
function contentLinks(html: string, base: string): string[] {
  const body = stripBlocks(firstBlock(html, ["article", "main"]) ?? bodyBlock(html) ?? html, SIDE_BLOCKS);
  const out: string[] = [];
  const scan = new Tags(body);
  for (let t = scan.next(0); t; t = scan.next(t.end)) {
    if (t.closing || t.name !== "a") continue;
    const href = attrs(t.raw)["href"];
    if (!href || href.startsWith("#")) continue;
    try {
      const u = canonicalize(new URL(decodeEntities(href), base).href);
      if (u) out.push(u);
    } catch {
      // relative junk, javascript: links
    }
  }
  return out;
}

/** One path segment without its percent codes; as it is when they are broken ("report%E0.pdf"). */
function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The caption a Facebook og:url carries as a slug: ".../videos/1分鐘帶你看完本週-ai-大事/123/" → "1分鐘帶你看完本週 ai 大事".
 * Only a segment with hyphens or CJK counts; "videos", "reel" and ids do not.
 */
export function slugTitle(ogUrl: string | undefined): string {
  if (!ogUrl || !URL.canParse(ogUrl)) return "";
  const segments = new URL(ogUrl).pathname.split("/").filter(Boolean).map(decoded);
  const slug = segments.filter((p) => /\p{L}/u.test(p) && /-|[぀-ヿ㐀-鿿가-힯]/u.test(p)).sort((a, b) => b.length - a.length)[0] ?? "";
  return slug.replace(/-+/g, " ").trim();
}

export function isLoginWall(url: string): boolean {
  try {
    return /^\/(login|signin|sign-in|accounts\/login|i\/flow\/login|checkpoint)(\.php)?(\/|$)/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function firstLine(s: string): string {
  const line = s.split("\n")[0]!.trim();
  return line.length > 120 ? line.slice(0, 117) + "…" : line;
}
