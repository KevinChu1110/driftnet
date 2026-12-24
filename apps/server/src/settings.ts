import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driftnetHome } from "@driftnet/core";
import { DAYS, parseTargets, validTime, validZone } from "./digest.ts";

/**
 * What the settings page may change. Everything here takes effect without a
 * restart (the judge, model and rules are rebuilt; the rest is read per
 * request; the chat bots are restarted by ChatManager.sync). The server's own
 * address and port are not here on purpose: they need a restart.
 */
export interface Setting {
  key: string;
  group: "model" | "language" | "chat" | "chats" | "rules" | "access" | "webhook" | "digest" | "updates";
  secret?: boolean;
  choices?: readonly string[];
  multiline?: boolean;
  max?: number;
  min?: number;
  /** A shape check (no network): the value must match, or `shape` says what it should look like. */
  pattern?: RegExp;
  shape?: string;
}

/** An absolute file path (POSIX or Windows) without traversal segments (".."). */
const ABS_FILE_PATH = /^(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))(?:\/|[a-z]:[\\/])(?:[^\\/\0]+[\\/])*[^\\/\0]+$/i;

/** An absolute path (POSIX or Windows) whose file name is the tool, with a suffix at most ("whisper-cli", "yt-dlp.exe"). */
function toolPath(name: string): Pick<Setting, "pattern" | "shape"> {
  return {
    pattern: new RegExp(`^(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$))(?:/|[a-z]:[\\\\/]).*[\\\\/]${name.replace(/[-.]/g, "\\$&")}[\\w.-]*$`, "i"),
    shape: `is the full path of ${name} itself, e.g. /opt/homebrew/bin/${name}`,
  };
}

export const SETTINGS: readonly Setting[] = [
  { key: "DRIFTNET_LLM_PROVIDER", group: "model", choices: ["", "anthropic", "openai", "grok", "gemini", "bedrock", "vertex", "claude-cli", "gemini-cli"] },
  { key: "DRIFTNET_LLM_MODEL", group: "model" },
  { key: "DRIFTNET_LLM_BASE_URL", group: "model" },
  // The model endpoints go through the SSRF guard: this machine is always allowed, another private host only with this.
  { key: "DRIFTNET_LLM_ALLOW_LOCAL", group: "model", choices: ["", "1"] },
  { key: "DRIFTNET_LLM_API_KEY", group: "model", secret: true },
  { key: "DRIFTNET_LLM_EFFORT", group: "model", choices: ["", "none", "low", "medium", "high", "xhigh"] },
  { key: "TYPESAFE_API_KEY", group: "model", secret: true },
  { key: "DRIFTNET_JUDGE", group: "model", choices: ["", "jev", "rules", "llm", "heuristic", "off"] },
  { key: "GITHUB_TOKEN", group: "model", secret: true },
  { key: "DRIFTNET_LANGUAGE", group: "language", max: 60 },
  { key: "DRIFTNET_LOCALE", group: "language", choices: ["", "en", "zh-TW", "zh-CN", "ja", "ko", "es"] },
  { key: "DRIFTNET_REPLY", group: "chat", choices: ["", "link", "full", "off"] },
  { key: "DRIFTNET_PUBLIC_URL", group: "chat" },
  { key: "DRIFTNET_SUMMARY_DEPTH", group: "model", choices: ["", "brief", "standard", "detailed"] },
  { key: "DRIFTNET_SUMMARY_RULES", group: "rules", multiline: true, max: 1000 },
  // Who you are and what you care about: goes into the model's system prompt once (clipped to 600 characters / ~125 tokens), see core/profile.ts.
  { key: "DRIFTNET_PROFILE", group: "model", multiline: true, max: 600 },
  { key: "DRIFTNET_UPDATE_CHECK", group: "updates", choices: ["", "0", "1"] },
  { key: "DRIFTNET_BLOCK_DOMAINS", group: "rules", max: 2000 },
  { key: "DRIFTNET_LINKS_PER_MESSAGE", group: "rules", pattern: /^[1-9]\d{0,2}$/, shape: "a number from 1 to 999" },
  { key: "DRIFTNET_LINKS_PER_HOUR", group: "rules", pattern: /^[1-9]\d{0,3}$/, shape: "a number from 1 to 9999" },
  // Outgoing webhook: the URL is secret-ish (tokens often live in it), so it is masked like a key.
  { key: "DRIFTNET_WEBHOOK_URL", group: "webhook", secret: true },
  { key: "DRIFTNET_WEBHOOK_SECRET", group: "webhook", secret: true, max: 200 },
  { key: "DRIFTNET_WEBHOOK_ALLOW_LOCAL", group: "webhook", choices: ["", "1"] },
  // Scheduled digest: times are the server's local time (TZ is respected). Read every minute, so no restart.
  { key: "DRIFTNET_DIGEST", group: "digest", choices: ["", "off", "daily", "weekly"] },
  { key: "DRIFTNET_DIGEST_AT", group: "digest", max: 5 },
  { key: "DRIFTNET_DIGEST_DAY", group: "digest", choices: ["", ...DAYS] },
  { key: "DRIFTNET_TIMEZONE", group: "digest", max: 64 },
  { key: "DRIFTNET_DIGEST_TO", group: "digest", max: 500 },
  // Access: the page shows these in their own panel (password strength, share key, public URL).
  { key: "DRIFTNET_TOKEN", group: "access", secret: true, min: 12, max: 200 },
  { key: "DRIFTNET_READ_KEY", group: "access", min: 16, max: 200 },
  { key: "DRIFTNET_ACCESS", group: "access", choices: ["", "public", "private"] },
  { key: "DRIFTNET_OAUTH", group: "access", choices: ["", "1"] },
  { key: "DRIFTNET_HEALTH", group: "rules", choices: ["", "off", "weekly"] },
  { key: "DRIFTNET_REPLY_STYLE", group: "chat", choices: ["", "rich", "text"] },
  // Video understanding (captions, on-screen text, speech) with local tools; see README "Reels and shorts".
  { key: "DRIFTNET_VIDEO", group: "rules", choices: ["", "auto", "captions", "watch", "off"] },
  // The full path of the tool itself, nothing else: whoever holds the admin password must not be able to point
  // driftnet at an arbitrary program (these run on strangers' links, with fixed arguments).
  { key: "DRIFTNET_YTDLP", group: "rules", max: 500, ...toolPath("yt-dlp") },
  { key: "DRIFTNET_FFMPEG", group: "rules", max: 500, ...toolPath("ffmpeg") },
  { key: "DRIFTNET_TESSERACT", group: "rules", max: 500, ...toolPath("tesseract") },
  { key: "DRIFTNET_WHISPER", group: "rules", max: 500, ...toolPath("whisper") },
  // A cookies.txt for yt-dlp (sites that show anonymous visitors nothing). A file path, never the cookies themselves.
  // A browser for yt-dlp to impersonate (TLS fingerprint): sites that answer a bare client with 403/400. Needs curl_cffi (`yt-dlp --list-impersonate-targets`).
  {
    key: "DRIFTNET_YTDLP_IMPERSONATE",
    group: "rules",
    max: 40,
    pattern: /^[a-z][a-z0-9]{1,19}(?:[-:][\w.]{1,20}){0,2}$/i,
    shape: "is a browser name yt-dlp knows, e.g. chrome, safari, firefox or chrome-136:macos",
  },
  { key: "DRIFTNET_YTDLP_COOKIES", group: "rules", max: 500, pattern: ABS_FILE_PATH, shape: "is the full path of a cookies.txt file (Netscape format), e.g. /Users/me/cookies.txt" },
  // Cloud providers (bedrock, vertex) and the rules judge. Keys are write-only like the other secrets;
  // the credentials setting is a file path, never the key itself.
  { key: "DRIFTNET_LLM_REGION", group: "model", max: 60 },
  { key: "AWS_ACCESS_KEY_ID", group: "model", secret: true },
  { key: "AWS_SECRET_ACCESS_KEY", group: "model", secret: true },
  { key: "AWS_SESSION_TOKEN", group: "model", secret: true, max: 4000 },
  { key: "AWS_BEARER_TOKEN_BEDROCK", group: "model", secret: true, max: 4000 },
  { key: "GOOGLE_CLOUD_PROJECT", group: "model", max: 100 },
  { key: "DRIFTNET_VERTEX_CREDENTIALS", group: "model", max: 500, pattern: ABS_FILE_PATH, shape: "is the full path of a service-account JSON file" },
  { key: "DRIFTNET_JUDGE_RULES", group: "rules", max: 500, pattern: ABS_FILE_PATH, shape: "is the full path of a plain text rules file, one rule per line" },
  // Search by meaning (optional embeddings). Off unless a local Ollama has the model or a provider is named.
  { key: "DRIFTNET_EMBED", group: "model", choices: ["", "auto", "off"] },
  { key: "DRIFTNET_EMBED_PROVIDER", group: "model", choices: ["", "ollama", "openai", "gemini"] },
  { key: "DRIFTNET_EMBED_MODEL", group: "model", max: 100 },
  { key: "DRIFTNET_EMBED_BASE_URL", group: "model" },
  { key: "DRIFTNET_EMBED_API_KEY", group: "model", secret: true },
  { key: "DRIFTNET_EMBED_FLOOR", group: "model", max: 5 },
  // Video frames shown to the summary model (opt-in; the model must accept pictures). DRIFTNET_VIDEO=watch is above.
  { key: "DRIFTNET_VIDEO_FRAMES", group: "rules", choices: ["", "off", "vision"] },
  // Chat bots: ⚙ Settings → Chats. Saving restarts just that bot (chats.ts). Shapes only; whether a token works shows in its status line.
  { key: "TELEGRAM_BOT_TOKEN", group: "chats", secret: true, pattern: /^\d{5,}:[\w-]{30,}$/, shape: "looks like 123456789:AA… (from @BotFather)" },
  { key: "DRIFTNET_TELEGRAM_CHATS", group: "chats", pattern: /^-?\d+(\s*,\s*-?\d+)*$/, shape: "is a comma-separated list of chat ids, e.g. -1001234567890" },
  { key: "DISCORD_BOT_TOKEN", group: "chats", secret: true, pattern: /^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/, shape: "looks like three dot-separated parts (the bot token, not the client secret)" },
  { key: "DISCORD_CHANNELS", group: "chats", pattern: /^\d{15,22}(\s*,\s*\d{15,22})*$/, shape: "is a comma-separated list of channel ids" },
  { key: "SLACK_APP_TOKEN", group: "chats", secret: true, pattern: /^xapp-[\w-]{10,}$/, shape: "starts with xapp- (an app-level token)" },
  { key: "SLACK_BOT_TOKEN", group: "chats", secret: true, pattern: /^xoxb-[\w-]{10,}$/, shape: "starts with xoxb- (the bot token)" },
  { key: "SLACK_SIGNING_SECRET", group: "chats", secret: true, pattern: /^[0-9a-f]{32}$/i, shape: "is 32 letters and digits (Basic Information → Signing Secret)" },
  { key: "LINE_CHANNEL_SECRET", group: "chats", secret: true, pattern: /^[0-9a-f]{32}$/i, shape: "is 32 letters and digits (Basic settings → Channel secret)" },
  { key: "LINE_CHANNEL_ACCESS_TOKEN", group: "chats", secret: true, max: 1000, pattern: /^[A-Za-z0-9+/=._-]{40,}$/, shape: "is a long token (Messaging API → Channel access token)" },
];

/**
 * Anything that grants access or reaches another service. The flag on the entry is the
 * rule; the name test is the net for keys that forgot it (the share key, a credentials path).
 */
export const isSecretSetting = (key: string): boolean => !!SETTINGS.find((s) => s.key === key)?.secret || /TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS/i.test(key);

export class SettingsError extends Error {}

export interface SettingsView {
  /** Where the settings live; left out when only some keys are shown (driftnet cloud): the server's layout is not the account's business. */
  file?: string;
  settings: { key: string; group: string; value?: string; set: boolean; locked: boolean; secret: boolean; choices?: readonly string[]; multiline: boolean }[];
}

export class Settings {
  readonly file: string;

  /**
   * `locked`: keys the process environment already sets (systemd, Docker, the shell) — the file can't override them.
   * `allowed`: when given, the only keys this page shows or changes (driftnet cloud: the platform owns the rest).
   */
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly locked: ReadonlySet<string>,
    private readonly allowed?: ReadonlySet<string>,
  ) {
    this.file = join(driftnetHome(env), ".env");
  }

  private shown(): readonly Setting[] {
    const allowed = this.allowed;
    return allowed ? SETTINGS.filter((s) => allowed.has(s.key)) : SETTINGS;
  }

  view(): SettingsView {
    return {
      ...(this.allowed ? {} : { file: this.file }),
      settings: this.shown().map((s) => ({
        key: s.key,
        group: s.group,
        // A secret never leaves the server; the page only learns whether it is set.
        ...(s.secret ? {} : { value: this.env[s.key] ?? "" }),
        set: !!this.env[s.key],
        locked: this.locked.has(s.key),
        secret: !!s.secret,
        ...(s.choices ? { choices: s.choices } : {}),
        multiline: !!s.multiline,
      })),
    };
  }

  /**
   * Apply changes: a string sets the value, null clears it. An empty string
   * for a secret means "unchanged" (the page never had the old value).
   * Returns the keys that changed. `check` sees the would-be settings first and throws to refuse them.
   */
  update(changes: Record<string, unknown>, check?: (next: NodeJS.ProcessEnv) => void): string[] {
    const next = new Map<string, string | null>();
    for (const [key, raw] of Object.entries(changes)) {
      const s = this.shown().find((x) => x.key === key);
      if (!s) throw new SettingsError(`${key} can't be changed here`);
      if (this.locked.has(key)) throw new SettingsError(`${key} is set by the environment driftnet runs in; change it there`);
      if (raw !== null && typeof raw !== "string") throw new SettingsError(`${key} must be text`);
      let value = raw === null ? null : raw.trim();
      if (s.secret && value === "") continue;
      if (value === "") value = null;
      // Unchanged: nothing to validate (the file may hold a value from before a rule changed).
      if ((this.env[key] ?? null) === value) continue;
      if (value !== null) {
        if (s.choices && !s.choices.includes(value)) throw new SettingsError(`${key} must be one of ${s.choices.filter(Boolean).join(", ")}`);
        if (value.length > (s.max ?? 500)) throw new SettingsError(`${key} is too long`);
        if (s.min && value.length < s.min) throw new SettingsError(`${key} needs at least ${s.min} characters`);
        if (s.key === "DRIFTNET_TOKEN" && /\s/.test(value)) throw new SettingsError("the password can't contain spaces");
        if (value.includes("`")) throw new SettingsError(`${key} can't contain a backtick`);
        if (!s.multiline && /[\r\n]/.test(value)) throw new SettingsError(`${key} must be one line`);
        if (key === "DRIFTNET_DIGEST_AT" && !validTime(value)) throw new SettingsError(`${key} must be a time like 09:00`);
        if (key === "DRIFTNET_TIMEZONE" && !validZone(value)) throw new SettingsError(`${key} must be a time zone like Asia/Taipei`);
        if (key === "DRIFTNET_DIGEST_TO") {
          const { invalid } = parseTargets(value);
          if (invalid.length) throw new SettingsError(`${key}: not a valid target: ${invalid.join(", ")} (use telegram:<chat id>, discord:<channel id>, slack:<channel id>, line:<id>)`);
        }
        if (/URL$/.test(key) && !/^https?:\/\/\S+$/.test(value)) throw new SettingsError(`${key} must be an http(s) URL`);
        if (s.pattern && !s.pattern.test(value)) throw new SettingsError(`${key} doesn't look right: it ${s.shape ?? "has the wrong shape"}`);
      }
      next.set(key, value);
    }
    if (!next.size) return [];
    if (check) {
      const preview: NodeJS.ProcessEnv = { ...this.env };
      for (const [key, value] of next)
        if (value === null) delete preview[key];
        else preview[key] = value;
      check(preview);
    }
    this.write(next);
    for (const [key, value] of next) {
      if (value === null) delete this.env[key];
      else this.env[key] = value;
    }
    return [...next.keys()];
  }

  /** Rewrite only the changed lines of ~/.driftnet/.env; comments and other settings stay. */
  private write(changes: Map<string, string | null>): void {
    const lines = existsSync(this.file) ? readFileSync(this.file, "utf8").split("\n") : [];
    const out: string[] = [];
    const done = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
      const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]!)?.[1];
      // A value may span several lines, and one of those may look like another setting.
      const from = i;
      i = lastLine(lines, i);
      if (!key || !changes.has(key)) {
        out.push(...lines.slice(from, i + 1));
        continue;
      }
      if (!done.has(key)) {
        done.add(key);
        const value = changes.get(key);
        if (value != null) out.push(`${key}=${serialize(value)}`);
      }
    }
    for (const [key, value] of changes) if (!done.has(key) && value != null) out.push(`${key}=${serialize(value)}`);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, out.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}

/** The last line of the setting that starts at `i`: a quoted value ends at the next quote of its kind, as parseEnv reads it (without one, on its own line). */
function lastLine(lines: string[], i: number): number {
  const [, quote, rest] = /^\s*[^#\s][^=]*=\s*(["'`])(.*)/s.exec(lines[i]!) ?? [];
  if (!quote || rest!.includes(quote)) return i;
  const end = lines.findIndex((l, n) => n > i && l.includes(quote));
  return end < 0 ? i : end;
}

/** Plain when safe; otherwise backtick-quoted, which keeps quotes, # and line breaks as they are. */
export function serialize(value: string): string {
  return /^[\w.,:/@+\-=*%]*$/.test(value) ? value : `\`${value}\``;
}
