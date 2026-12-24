const URL_RE = /https?:\/\/[^\s<>"'）)\]}，。、]+/giu;

/** Query params that only track who shared what, on any site; dropping them makes dedup work. */
const TRACKING_PARAMS = new Set(["fbclid", "gclid", "igshid", "igsh", "ref_src", "ref_url", "mibextid", "rdid", "share_url"]);

/** Short generic names ("s", "t", "ref"…) are tracking on the social/video sites below, but real parameters elsewhere (phpBB's viewtopic.php?t=123). */
const SOCIAL_HOSTS = [
  "youtube.com",
  "youtu.be",
  "x.com",
  "twitter.com",
  "instagram.com",
  "facebook.com",
  "fb.com",
  "fb.watch",
  "threads.net",
  "threads.com",
  "spotify.com",
  "tiktok.com",
  "linkedin.com",
  "reddit.com",
];
const SOCIAL_PARAMS = new Set(["s", "t", "ref", "feature", "fs", "si", "xmt", "slof"]);
const onHost = (host: string, hosts: string[]) => hosts.some((h) => host === h || host.endsWith(`.${h}`));

/** Share-tracking params that only the Chinese-market apps add (Xiaohongshu, Douyin, TikTok). Matched on those hosts only: "_t" or "did" mean something elsewhere. */
const ASIAN_SHARE_HOSTS = ["xiaohongshu.com", "xhslink.com", "douyin.com", "iesdouyin.com", "tiktok.com"];
// Xiaohongshu's xsec_token/xsec_source stay: without them a note is served only behind the login wall.
const ASIAN_SHARE_PARAMS = new Set([
  "share_from_user_hidden",
  "apptime",
  "share_id",
  "exsource",
  "app_platform",
  "app_version",
  "author_share",
  "shareredirect",
  "type_share",
  "_r",
  "_t",
  "u_code",
  "did",
  "iid",
  "is_from_webapp",
  "sender_device",
  "web_id",
  "region",
  "timestamp",
  "tt_from",
  "enter_from",
  "enter_method",
  "sec_uid",
  "sec_user_id",
  "social_share_type",
]);

/** `s` without the characters of `chars` at its end. The regex for this (`[…]+$`) retries at every run it meets, which takes minutes on a long hostile one. */
export function trimEnd(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

export function extractUrls(text: string): string[] {
  // Pasting several links without spaces glues them together ("…?x=1https://…").
  const found = (text.match(URL_RE) ?? []).flatMap((m) => m.split(/(?=https?:\/\/)/));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of found) {
    const url = canonicalize(trimEnd(raw, ".,;:!?"));
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

/**
 * Normalises a URL so the same resource shared from different apps maps to one
 * cache key. Returns null for anything that is not http(s).
 */
export function canonicalize(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;

  u.protocol = "https:";
  // Hash-routed apps (#/page, #!/page) keep their page in the fragment; any other fragment is just an anchor.
  if (!/^#[/!]/.test(u.hash)) u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");

  // One pass, one write: deleting parameters one by one rewrites the whole address each time.
  const social = onHost(u.hostname, SOCIAL_HOSTS);
  const asian = onHost(u.hostname, ASIAN_SHARE_HOSTS);
  const tracks = (key: string) =>
    key.startsWith("utm_") || TRACKING_PARAMS.has(key) || (social && SOCIAL_PARAMS.has(key)) || (asian && (ASIAN_SHARE_PARAMS.has(key.toLowerCase()) || key.startsWith("share_")));
  const params = [...u.searchParams];
  const kept = params.filter(([key]) => !tracks(key));
  if (kept.length < params.length) u.search = new URLSearchParams(kept).toString();

  // youtu.be/ID and youtube.com/shorts/ID → youtube.com/watch?v=ID
  if (u.hostname === "youtu.be") {
    const id = u.pathname.slice(1);
    return `https://youtube.com/watch?v=${id}`;
  }
  if (u.hostname === "youtube.com" && u.pathname.startsWith("/shorts/")) {
    return `https://youtube.com/watch?v=${u.pathname.split("/")[2]}`;
  }
  // github.com/owner/repo/tree/main/... → github.com/owner/repo
  if (u.hostname === "github.com") {
    const [owner, repo] = u.pathname.split("/").filter(Boolean);
    if (owner && repo) return `https://github.com/${owner}/${repo.replace(/\.git$/, "")}`.toLowerCase();
  }
  // threads.net and threads.com are the same site
  if (u.hostname === "threads.com") u.hostname = "threads.net";

  u.searchParams.sort();
  if (u.pathname.length > 1) u.pathname = trimEnd(u.pathname, "/");
  return u.toString();
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
