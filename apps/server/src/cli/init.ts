import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, UsageError } from "./args.ts";
import type { Ctx } from "./commands.ts";

/** `driftnet init`: wire the driftnet MCP server (and the Claude Code skill) into the agents on this machine. */

export const CLIENTS = ["claude-code", "claude-desktop", "cursor", "windsurf", "codex", "gemini-cli", "vscode"] as const;
export type Client = (typeof CLIENTS)[number];
const LABEL: Record<Client, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  windsurf: "Windsurf",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  vscode: "VS Code",
};

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Extra things init needs; tests swap them. Optional so the plain CLI context works as is. */
export interface InitCtx extends Ctx {
  platform?: NodeJS.Platform;
  /** Run a program with an args array (never a shell). */
  run?: (cmd: string, args: string[]) => Promise<RunResult>;
  /** Path of the skill file to copy into ~/.claude/skills/driftnet/. */
  skillSource?: string;
}

export function realRun(cmd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = "",
      err = "";
    try {
      const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", (e) => resolve({ code: 127, stdout: out, stderr: String(e.message) }));
      p.on("close", (code) => resolve({ code: code ?? 1, stdout: out, stderr: err }));
    } catch (e) {
      resolve({ code: 127, stdout: "", stderr: String((e as Error).message) });
    }
  });
}

type State = "add" | "update" | "same" | "skip" | "fail";
interface Step {
  client: Client;
  state: State;
  detail: string;
  /** The skill file, not an MCP entry. */
  skill?: true;
  apply?: () => Promise<string | void>;
}
interface Remote {
  url: string;
  token: string;
}

const STDIO_ARGS = ["-y", "driftnet", "mcp"];
const START = "# >>> driftnet (managed by `driftnet init`)";
const END = "# <<< driftnet";

export function remoteUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UsageError(`--remote needs a full URL like https://host:8787 (got "${raw}")`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("--remote must be an http(s) URL");
  u.hash = "";
  u.search = "";
  u.pathname = u.pathname.replace(/\/+$/, "").replace(/\/mcp$/, "") + "/mcp";
  return u.toString();
}

type Vars = Record<string, string>;
/** The env variables init writes itself; anything else in an entry's env belongs to the user. */
const OWN_ENV = ["DRIFTNET_AGENT", "DRIFTNET_HOME", "DRIFTNET_DB", "DRIFTNET_AUTH"];

/**
 * The custom data location, as absolute paths; empty for the default ~/.driftnet. Agents start the server without the
 * shell's variables, so it has to be in the entry. ctx.env is the real environment: `.env` is not merged into it, and
 * does not need to be, because the server reads that file itself.
 */
function locationVars(ctx: Ctx): Vars {
  const { DRIFTNET_HOME: dir, DRIFTNET_DB: db } = ctx.env;
  const vars: Vars = {};
  if (dir && resolve(dir) !== resolve(home(ctx), ".driftnet")) vars.DRIFTNET_HOME = resolve(dir);
  if (db && db !== ":memory:") vars.DRIFTNET_DB = resolve(db);
  return vars;
}
/** Where the links are, for people to read. */
const dataAt = ({ DRIFTNET_HOME: dir, DRIFTNET_DB: db }: Vars) => (dir && db ? `${dir} (database ${db})` : (db ?? dir ?? "~/.driftnet"));

/** The "(local, …)" part of a plan line; `old` is the entry being replaced. */
function localVia(location: Vars, old = ""): string {
  const set = Object.entries(location).map(([k, v]) => `, ${k}=${v}`);
  const dropped = ["DRIFTNET_HOME", "DRIFTNET_DB"].filter((k) => !(k in location) && old.includes(k)).map((k) => `, old ${k} dropped`);
  return ["local, npx -y driftnet mcp", ...set, ...dropped].join("");
}

const stdioEntry = (client: Client, location: Vars) => ({ command: "npx", args: STDIO_ARGS, env: { DRIFTNET_AGENT: client, ...location } });

function jsonEntry(client: Client, location: Vars, remote?: Remote): Record<string, unknown> {
  if (client === "vscode") {
    if (!remote) return { type: "stdio", ...stdioEntry(client, location) };
    return { type: "http", url: remote.url, headers: { Authorization: `Bearer ${remote.token}`, "X-Driftnet-Agent": client } };
  }
  if (!remote) return stdioEntry(client, location);
  const headers = { Authorization: `Bearer ${remote.token}`, "X-Driftnet-Agent": client };
  if (client === "cursor") return { url: remote.url, headers };
  if (client === "windsurf") return { serverUrl: remote.url, headers };
  if (client === "gemini-cli") return { httpUrl: remote.url, headers };
  // Claude Desktop only speaks stdio: bridge with mcp-remote (the token goes in via env, not argv).
  return {
    command: "npx",
    args: ["-y", "mcp-remote", remote.url, "--header", "Authorization:${DRIFTNET_AUTH}", "--header", "X-Driftnet-Agent:claude-desktop"],
    env: { DRIFTNET_AUTH: `Bearer ${remote.token}` },
  };
}

function home(ctx: Ctx): string {
  return ctx.env.HOME || ctx.env.USERPROFILE || homedir();
}

function jsonPath(ctx: InitCtx, client: Client): string {
  const h = home(ctx);
  const platform = ctx.platform ?? process.platform;
  if (client === "cursor") return join(h, ".cursor", "mcp.json");
  if (client === "windsurf") return join(h, ".codeium", "windsurf", "mcp_config.json");
  if (client === "gemini-cli") return join(h, ".gemini", "settings.json");
  if (client === "vscode") {
    if (platform === "darwin") return join(h, "Library", "Application Support", "Code", "User", "mcp.json");
    if (platform === "win32") return join(ctx.env.APPDATA || join(h, "AppData", "Roaming"), "Code", "User", "mcp.json");
    return join(ctx.env.XDG_CONFIG_HOME || join(h, ".config"), "Code", "User", "mcp.json");
  }
  if (platform === "darwin") return join(h, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (platform === "win32") return join(ctx.env.APPDATA || join(h, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  return join(ctx.env.XDG_CONFIG_HOME || join(h, ".config"), "Claude", "claude_desktop_config.json");
}

const stamp = () => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
function backup(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const b = `${file}.bak-driftnet-${stamp()}`;
  copyFileSync(file, b);
  chmodSync(b, 0o600); // it may hold the token of an earlier run
  return b;
}
/** Write a client's config. With a token in it only this user may read it; `mode` alone counts for a new file only. */
function writeConfig(file: string, text: string, secret: boolean): void {
  mkdirSync(dirname(file), { recursive: true });
  if (secret && existsSync(file)) chmodSync(file, 0o600);
  writeFileSync(file, text, secret ? { mode: 0o600 } : undefined);
}

function openSecretFiles(file: string, includeCurrent: boolean): string[] {
  const prefix = `${basename(file)}.bak-driftnet-`;
  const backups = readdirSync(dirname(file), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map((entry) => join(dirname(file), entry.name));
  const candidates = [...(includeCurrent ? [file] : []), ...backups];
  return candidates.filter((path) => {
    try {
      const info = lstatSync(path);
      return info.isFile() && (info.mode & 0o077) !== 0;
    } catch {
      return false;
    }
  });
}

function secureSecretFiles(files: string[]): void {
  for (const file of files) chmodSync(file, 0o600);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What belongs to a local or to a remote entry only, whatever client writes it. Anything else in an entry is the user's own. */
const LOCAL_ONLY = ["command", "args", "env", "envFile", "env_vars", "cwd"];
const REMOTE_ONLY = ["url", "serverUrl", "httpUrl", "type", "headers", "http_headers", "env_http_headers", "bearer_token_env_var", "oauth_resource"];

/** `mine` plus what `old` has beyond it, in the order the user has it, without the keys that `gone` names. */
function withUserKeys(old: unknown, mine: Record<string, unknown>, gone: (key: string, value: unknown) => boolean): Record<string, unknown> {
  const kept = old && typeof old === "object" && !Array.isArray(old) ? Object.entries(old).filter(([k, v]) => k in mine || !gone(k, v)) : [];
  return { ...Object.fromEntries(kept), ...mine };
}

/** The new entry with what the user added to the old one: options (a timeout, "disabled"), env variables, headers. */
function withUserOptions(old: unknown, entry: Record<string, unknown>): Record<string, unknown> {
  const was = (old ?? {}) as Record<string, unknown>;
  const local = "command" in entry;
  const next = { ...entry };
  if (entry.env) next.env = withUserKeys(was.env, entry.env as Vars, (k) => OWN_ENV.includes(k));
  if (entry.headers) next.headers = withUserKeys(was.headers, entry.headers as Vars, (k) => /^(authorization|x-driftnet-agent)$/i.test(k));
  if (typeof was.type === "string" && (local ? was.type === "stdio" : was.type !== "stdio")) next.type = was.type;
  // An address is always init's, also under another client's name for it: two in one entry would contradict each other.
  return withUserKeys(old, next, (k, v) => (k === "type" ? (local ? v !== "stdio" : v === "stdio") : REMOTE_ONLY.includes(k) || (!local && LOCAL_ONLY.includes(k))));
}

/** `text` without comments and trailing commas, which many editors allow in these files and JSON.parse doesn't. Strings ("https://…") stay as they are. */
function plainJson(text: string): string {
  const drop = (from: string, what: RegExp) => from.replace(what, (m) => (m.startsWith('"') ? m : ""));
  return drop(drop(text, /"(?:[^"\\]|\\.)*"|\/\/.*|\/\*[\s\S]*?\*\//g), /"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g);
}

function planJson(ctx: InitCtx, client: Client, force: boolean, location: Vars, remote?: Remote): Step {
  const file = jsonPath(ctx, client);
  const dirFound = existsSync(dirname(file));
  if (!dirFound && !force) return { client, state: "skip", detail: "not installed" };
  let doc: Record<string, unknown> = {};
  let commented = false;
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    const read = (json: string) => {
      const parsed = json.trim() ? JSON.parse(json) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
      doc = parsed;
    };
    try {
      read(text);
    } catch (e) {
      try {
        read(plainJson(text));
        commented = true;
      } catch {
        return { client, state: "fail", detail: `${file} is not valid JSON (${(e as Error).message}); fix it and run init again, nothing was changed` };
      }
    }
  }
  const rootKey = client === "vscode" ? "servers" : "mcpServers";
  const rawServers = doc[rootKey];
  const servers = (rawServers && typeof rawServers === "object" && !Array.isArray(rawServers) ? rawServers : {}) as Record<string, unknown>;
  const entry = withUserOptions(servers.driftnet, jsonEntry(client, location, remote));
  const sameEntry = same(servers.driftnet, entry);
  if (sameEntry) {
    const lock = openSecretFiles(file, !!remote);
    if (!lock.length) return { client, state: "same", detail: file };
    return {
      client,
      state: "update",
      detail: `${file} (restricting access to saved tokens)`,
      apply: async () => {
        secureSecretFiles(lock);
      },
    };
  }
  if (commented) {
    // Writing it back would lose the comments, so the user adds the entry; after that init finds it "already set". Only init's
    // own part is printed: the token, and what the user has in the old entry, stay out of the terminal.
    const own = { driftnet: jsonEntry(client, location, remote && { ...remote, token: "***" }) };
    const rootIsObject = rawServers && typeof rawServers === "object" && !Array.isArray(rawServers);
    const wholeFile = !rootIsObject && !(rootKey in doc) && Object.keys(doc).length === 0;
    const where =
      servers.driftnet !== undefined
        ? `in place of "driftnet" in "${rootKey}" (keep the options you added)`
        : rootIsObject
          ? `inside "${rootKey}"`
          : rootKey in doc
            ? `in place of the value of "${rootKey}"`
            : wholeFile
              ? "as the whole file, including braces"
              : "inside the outermost braces";
    const rootEntry = { [rootKey]: own };
    const snippet = rootIsObject || (rootKey in doc && !rootIsObject) ? own : rootEntry;
    const formatted = JSON.stringify(snippet, null, 2);
    const lines = rootIsObject || (!wholeFile && !(rootKey in doc)) ? formatted.split("\n").slice(1, -1) : formatted.split("\n");
    const how = `Paste this ${where}${remote ? ", with your token for ***" : ""}:\n${lines.map((line) => `  ${line}`).join("\n")}`;
    return { client, state: "fail", detail: `${file} has comments or trailing commas, and driftnet can't edit such a file; nothing was changed. ${how}` };
  }
  const state: State = servers.driftnet === undefined ? "add" : "update";
  const via = remote ? (client === "claude-desktop" ? "remote via mcp-remote bridge" : `remote ${remote.url}`) : localVia(location, JSON.stringify(servers.driftnet));
  return {
    client,
    state,
    detail: `${file} (${via})`,
    apply: async () => {
      const b = backup(file);
      writeConfig(file, JSON.stringify({ ...doc, [rootKey]: { ...servers, driftnet: entry } }, null, 2) + "\n", !!remote);
      secureSecretFiles(openSecretFiles(file, !!remote));
      return b ? `backup: ${b}` : undefined;
    },
  };
}

const tomlStr = (s: string) => JSON.stringify(s);
const CODEX_MAIN = "[mcp_servers.driftnet]";
const CODEX_ENV = "[mcp_servers.driftnet.env]";
/** Lines of TOML, a value that goes on over several lines (an array) kept together. Brackets in strings and comments don't count. */
function tomlStatements(lines: string[]): string[][] {
  const out: string[][] = [];
  let open = 0;
  for (const line of lines) {
    if (open > 0) out.at(-1)!.push(line);
    else out.push([line]);
    const bare = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'|#.*$/g, "");
    open = Math.max(0, open + (bare.match(/[[{]/g)?.length ?? 0) - (bare.match(/[\]}]/g)?.length ?? 0));
  }
  return out;
}
/** What the user added to our old block, as they wrote it: in its two tables, and tables of their own. */
function codexUserLines(old: string, remote: boolean): { main: string[]; env: string[]; tables: string[]; headers: string[] } {
  const user = { main: [] as string[], env: [] as string[], tables: [] as string[], headers: [] as string[] };
  const gone = remote ? [...LOCAL_ONLY, "url", "http_headers"] : [...REMOTE_ONLY, "command", "args", "env"];
  let table: keyof typeof user | undefined;
  for (const lines of tomlStatements(old.split(/\r?\n/).slice(1, -1))) {
    const first = lines[0]!;
    if (first.trim().startsWith("[")) {
      const name = first.replace(/#.*$/, "").replace(/[\s"']/g, "");
      const part = /^\[mcp_servers\.driftnet\.([^.\]]+)/.exec(name)?.[1];
      if (name === CODEX_MAIN) table = "main";
      else if (name === CODEX_ENV && !remote) table = "env";
      else if (part && gone.includes(part)) table = undefined;
      else user[(table = "tables")].push(...lines);
      continue;
    }
    const key = /^\s*["']?([\w-]+)/.exec(first)?.[1] ?? "";
    if (remote && table === "main" && key === "http_headers") {
      const source = lines.join(" ");
      const body = /http_headers\s*=\s*\{([\s\S]*?)\}/.exec(source)?.[1] ?? "";
      const pair = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;
      for (const match of body.matchAll(pair)) {
        const rawName = match[1]!;
        let name = rawName.slice(1, -1);
        if (rawName.startsWith('"')) {
          try {
            name = JSON.parse(rawName) as string;
          } catch {
            /* preserve an unrecognised quoted header below */
          }
        }
        if (!/^(authorization|x-driftnet-agent)$/i.test(name)) user.headers.push(match[0]);
      }
      continue;
    }
    const init = table === "main" ? gone : table === "env" ? OWN_ENV : [];
    if (table && !init.includes(key)) user[table].push(...lines);
  }
  while (user.main.at(-1)?.trim() === "") user.main.pop(); // the empty line before the next table
  return user;
}
function codexBlock(location: Vars, old = "", remote?: Remote): string {
  const user = codexUserLines(old, !!remote);
  const lines = [START, CODEX_MAIN];
  if (remote) {
    const headers = [`"Authorization" = ${tomlStr(`Bearer ${remote.token}`)}`, '"X-Driftnet-Agent" = "codex"', ...user.headers].join(", ");
    lines.push(`url = ${tomlStr(remote.url)}`, `http_headers = { ${headers} }`, ...user.main);
  } else {
    lines.push(`command = "npx"`, `args = [${STDIO_ARGS.map(tomlStr).join(", ")}]`, ...user.main, "", CODEX_ENV, `DRIFTNET_AGENT = "codex"`);
    lines.push(...Object.entries(location).map(([k, v]) => `${k} = ${tomlStr(v)}`), ...user.env);
  }
  if (user.tables.length && lines.at(-1)!.trim()) lines.push("");
  lines.push(...user.tables, END);
  return lines.join("\n");
}

function planCodex(ctx: InitCtx, force: boolean, location: Vars, remote?: Remote): Step {
  const file = join(home(ctx), ".codex", "config.toml");
  if (!existsSync(dirname(file)) && !force) return { client: "codex", state: "skip", detail: "not installed" };
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const managed = new RegExp(`${START.replace(/[.*+?^${}()|[\]\\`]/g, "\\$&")}[\\s\\S]*?${END}`);
  const m = text.match(managed);
  const block = codexBlock(location, m?.[0], remote);
  let next: string;
  let state: State;
  if (m) {
    // The same lines, only the user's stand elsewhere in their table: nothing to change.
    const sorted = (text: string) => text.split(/\r?\n/).filter(Boolean).sort();
    if (same(sorted(m[0]), sorted(block))) {
      const lock = openSecretFiles(file, !!remote);
      if (!lock.length) return { client: "codex", state: "same", detail: file };
      return {
        client: "codex",
        state: "update",
        detail: `${file} (restricting access to saved tokens)`,
        apply: async () => {
          secureSecretFiles(lock);
        },
      };
    }
    // What the user added is copied line by line, which would cut a multi-line string in half.
    if (/"""|'''/.test(m[0])) return { client: "codex", state: "fail", detail: `${file} has a multi-line value in the driftnet entry; put it on one line, nothing was changed` };
    next = text.replace(managed, () => block);
    state = "update";
  } else if (/^\s*\[mcp_servers\.driftnet(\.[^\]]*)?\]/m.test(text)) {
    return { client: "codex", state: "same", detail: `${file} (a driftnet entry you wrote yourself is left as is)` };
  } else {
    next = text + (text && !text.endsWith("\n") ? "\n" : "") + (text.trim() ? "\n" : "") + block + "\n";
    state = "add";
  }
  return {
    client: "codex",
    state,
    detail: `${file} (${remote ? `remote ${remote.url}` : localVia(location, m?.[0])})`,
    apply: async () => {
      const b = backup(file);
      writeConfig(file, next, !!remote);
      secureSecretFiles(openSecretFiles(file, !!remote));
      return b ? `backup: ${b}` : undefined;
    },
  };
}

async function planClaudeCode(ctx: InitCtx, run: NonNullable<InitCtx["run"]>, location: Vars, remote?: Remote): Promise<Step[]> {
  const bin = (ctx.platform ?? process.platform) === "win32" ? "claude.cmd" : "claude";
  const has = await run(bin, ["--version"]);
  if (has.code !== 0) return [{ client: "claude-code", state: "skip", detail: "not installed (`claude` is not on PATH)" }];
  const steps: Step[] = [];
  const existing = await run(bin, ["mcp", "get", "driftnet"]);
  if (existing.code === 0) {
    // `claude mcp get` lists the entry's env as KEY=value lines.
    const lines = existing.stdout.split(/\r?\n/).map((l) => l.trim());
    // An old location left in the entry counts too: DRIFTNET_DB in particular wins over the right DRIFTNET_HOME.
    const stale = lines.some((l) => /^DRIFTNET_(HOME|DB)=/.test(l) && !Object.entries(location).some(([k, v]) => l === `${k}=${v}`));
    const wrong = !remote && (stale || Object.entries(location).some(([k, v]) => !lines.includes(`${k}=${v}`)));
    const hint = wrong
      ? `; it is left as is and may not open ${dataAt(location)}: run \`claude mcp remove driftnet\`, then run init again`
      : " (remove it with `claude mcp remove driftnet` to change it)";
    steps.push({ client: "claude-code", state: "same", detail: `an MCP entry named driftnet already exists${hint}` });
  } else {
    const args = remote
      ? ["mcp", "add", "--transport", "http", "driftnet", remote.url, "--scope", "user", "--header", `Authorization: Bearer ${remote.token}`, "--header", "X-Driftnet-Agent: claude-code"]
      : ["mcp", "add", "driftnet", "--scope", "user", ...Object.entries({ DRIFTNET_AGENT: "claude-code", ...location }).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--", "npx", ...STDIO_ARGS];
    steps.push({
      client: "claude-code",
      state: "add",
      detail: `claude mcp add driftnet --scope user (${remote ? `remote ${remote.url}` : localVia(location)})`,
      apply: async () => {
        const r = await run(bin, args);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n")[0] || `claude exited ${r.code}`);
      },
    });
  }
  return steps;
}

function findSkill(ctx: InitCtx): string | undefined {
  if (ctx.skillSource) return existsSync(ctx.skillSource) ? ctx.skillSource : undefined;
  const here = dirname(fileURLToPath(import.meta.url));
  // Published package: dist/driftnet.mjs sits next to skills/. From source: apps/server/src/cli/.
  for (const p of [join(here, "..", "skills", "driftnet", "SKILL.md"), join(here, "..", "..", "..", "..", "skills", "driftnet", "SKILL.md")]) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

function planSkill(ctx: InitCtx): Step | undefined {
  const src = findSkill(ctx);
  if (!src) return undefined;
  const dest = join(home(ctx), ".claude", "skills", "driftnet", "SKILL.md");
  const want = readFileSync(src);
  if (existsSync(dest) && readFileSync(dest).equals(want)) return { client: "claude-code", state: "same", detail: `skill ${dest}` };
  return {
    client: "claude-code",
    state: existsSync(dest) ? "update" : "add",
    detail: `skill ${dest}`,
    skill: true,
    apply: async () => {
      const b = backup(dest);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, want);
      return b ? `backup: ${b}` : undefined;
    },
  };
}

const WORD: Record<string, string> = { add: "added", update: "updated", same: "already set", skip: "skipped", fail: "failed" };

export async function init(ctx: Ctx, argv: string[]): Promise<number> {
  try {
    return await runInit(ctx as InitCtx, argv);
  } catch (e) {
    if (e instanceof UsageError) {
      ctx.err(`driftnet: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

async function runInit(ctx: InitCtx, argv: string[]): Promise<number> {
  const p = parseArgs(argv, { value: ["client", "remote"], bool: ["yes", "dry-run"] });
  const clientFlag = typeof p.flags.client === "string" ? p.flags.client : "all";
  if (clientFlag !== "all" && !(CLIENTS as readonly string[]).includes(clientFlag)) {
    throw new UsageError(`--client must be one of: ${CLIENTS.join(", ")}, all`);
  }
  const explicit = clientFlag !== "all";
  let remote: Remote | undefined;
  if (p.flags.remote !== undefined || p.flags.token !== undefined) {
    if (typeof p.flags.remote !== "string" || typeof p.flags.token !== "string") throw new UsageError("--remote URL and --token TOKEN go together");
    remote = { url: remoteUrl(p.flags.remote), token: p.flags.token };
  }
  const scrub = (s: string) => (remote ? s.split(remote.token).join("***") : s);
  const run = ctx.run ?? realRun;
  const location = locationVars(ctx);
  const wanted = (explicit ? [clientFlag] : [...CLIENTS]) as Client[];

  const steps: Step[] = [];
  for (const c of wanted) {
    if (c === "claude-code") {
      const cc = await planClaudeCode(ctx, run, location, remote);
      steps.push(...cc);
      if (cc[0]?.state !== "skip") {
        const s = planSkill(ctx);
        if (s) steps.push(s);
      }
    } else if (c === "codex") steps.push(planCodex(ctx, explicit, location, remote));
    else steps.push(planJson(ctx, c, explicit, location, remote));
  }

  const show = (verb: Record<State, string>) => {
    for (const s of steps) ctx.out(`  ${LABEL[s.client].padEnd(15)} ${verb[s.state]}${s.detail ? `: ${scrub(s.detail)}` : ""}`);
  };
  const todo = steps.filter((s) => s.apply);
  if (p.flags["dry-run"]) {
    ctx.out("driftnet init (dry run; nothing is written):");
    show({ add: "would add", update: "would update", same: "already set", skip: "skipped", fail: "cannot" });
    if (remote) ctx.out("  (the token is written to the client's config but never printed)");
    return steps.some((s) => s.state === "fail") ? 1 : 0;
  }
  if (!todo.length) {
    ctx.out("driftnet init:");
    show({ add: "", update: "", same: "already set", skip: "skipped", fail: "failed" });
    return steps.some((s) => s.state === "fail") ? 1 : 0;
  }
  if (!p.flags.yes) {
    ctx.out("driftnet init will make these changes:");
    show({ add: "add", update: "update", same: "already set", skip: "skipped", fail: "cannot" });
    if (!ctx.isTTY) {
      ctx.err("driftnet: not a terminal, so not asking. Re-run with --yes to apply this plan (or --dry-run to only print it).");
      return 1;
    }
    if (!(await ctx.confirm("Apply?"))) {
      ctx.out("Nothing changed.");
      return 0;
    }
  }

  const changed = new Set<Client>();
  let entries = 0; // MCP entries written; a skill file alone does not change where the server looks
  let failed = steps.some((s) => s.state === "fail");
  ctx.out("driftnet init:");
  for (const s of steps) {
    const name = LABEL[s.client].padEnd(15);
    if (!s.apply) {
      ctx.out(`  ${name} ${WORD[s.state]}${s.detail ? `: ${scrub(s.detail)}` : ""}`);
      continue;
    }
    try {
      const note = await s.apply();
      ctx.out(`  ${name} ${WORD[s.state]}: ${scrub(s.detail)}${note ? ` [${scrub(note)}]` : ""}`);
      changed.add(s.client);
      if (!s.skill) entries++;
    } catch (e) {
      failed = true;
      ctx.out(`  ${name} failed: ${scrub((e as Error).message)}`);
    }
  }
  for (const c of changed) ctx.out(`Restart ${LABEL[c]} to load driftnet.`);
  if (entries && !remote) ctx.out(`The local MCP server opens ${dataAt(location)} directly; run \`npx driftnet\` too for the web page and chat bots.`);
  return failed ? 1 : 0;
}
