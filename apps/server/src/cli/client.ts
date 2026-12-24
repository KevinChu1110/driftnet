import { readFileSync, existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { parseEnv } from "node:util";
import { driftnetHome, MigrationError } from "@driftnet/core";

export interface Connection {
  url: string;
  token?: string;
  /** The port, when nobody named an address and it is the default one: any program may be listening there. */
  port?: string;
  /** The answer to "is that driftnet?", asked once (see ensureDriftnet). */
  checked?: Promise<void>;
  /** Where settings come from (for `status`), if the file exists. */
  envFile?: string;
  /** The environment with ~/.driftnet/.env merged under it (shell wins). */
  env: NodeJS.ProcessEnv;
}

/** Real environment first, then DRIFTNET_HOME/.env: the same precedence the server uses. Never mutates `env`. */
export function mergedEnv(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; envFile?: string } {
  const file = join(driftnetHome(env), ".env");
  if (!existsSync(file)) return { env: { ...env } };
  let fromFile: Record<string, string | undefined> = {};
  try {
    fromFile = parseEnv(readFileSync(file, "utf8"));
  } catch {
    /* unreadable: ignore */
  }
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [k, v] of Object.entries(fromFile)) if (merged[k] === undefined && v !== undefined) merged[k] = v;
  return { env: merged, envFile: file };
}

/** The database file the way the CLI finds it (no folder is created, unlike the server's own lookup). */
export const dbFileOf = (env: NodeJS.ProcessEnv) => env.DRIFTNET_DB ?? join(driftnetHome(env), "driftnet.db");

const PATH_TROUBLE: Record<string, string> = {
  ENOENT: "there is no such file",
  EACCES: "permission denied",
  EPERM: "permission denied",
  EROFS: "the disk is read-only",
  ENOSPC: "the disk is full",
  EISDIR: "it is a folder, not a file",
  EEXIST: "it is a file, not a folder",
  ENOTDIR: "part of that path is a file, not a folder",
};

/**
 * What stopped driftnet, in one line that names the file and what to do: a damaged database, or a path that
 * can't be used. Undefined for anything else, which keeps its stack trace.
 */
export function plainError(e: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const { message = "", code = "", path, syscall = "" } = (e ?? {}) as Partial<NodeJS.ErrnoException>;
  const db = dbFileOf(env);
  if (e instanceof MigrationError) return `cannot open the database ${db}: ${message}`;
  if (/file is not a database|disk image is malformed/.test(message))
    return `the database ${db} is damaged. Put a backup back with \`driftnet restore <backup.zip>\`; the damaged file is then kept next to it.`;
  if (/unable to open database file|attempt to write a readonly database/.test(message)) return `cannot open the database ${db}. Check that you may write to that file and its folder.`;
  if (!path || !PATH_TROUBLE[code] || syscall.startsWith("spawn")) return undefined;
  const why = code === "ENOENT" && !existsSync(dirname(path)) ? `the folder ${dirname(path)} does not exist` : PATH_TROUBLE[code];
  const todo = (path + sep).startsWith(driftnetHome(env) + sep) ? "Set DRIFTNET_HOME to a folder you can write to, or fix this one." : "Fix that, or choose another place.";
  return `cannot use ${path}: ${why}. ${todo}`;
}

/** URL: --url, DRIFTNET_URL, http://127.0.0.1:PORT. Token: --token, DRIFTNET_TOKEN. */
export function resolveConnection(flags: Record<string, string | boolean>, rawEnv: NodeJS.ProcessEnv): Connection {
  const { env, envFile } = mergedEnv(rawEnv);
  const flag = (n: string) => (typeof flags[n] === "string" ? (flags[n] as string) : undefined);
  const named = flag("url") || env.DRIFTNET_URL;
  const port = env.PORT || "8787";
  const url = (named || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const token = flag("token") || env.DRIFTNET_TOKEN || undefined;
  return { url, ...(named ? {} : { port }), ...(token ? { token } : {}), ...(envFile ? { envFile } : {}), env };
}

/** No server answered (refused, DNS): the signal to fall back or say how to start one. */
export class ServerDown extends Error {
  protected readonly why: string = "server not running";
  constructor(message = "no driftnet server answered. Start it with `npx driftnet` (or point at one with --url / DRIFTNET_URL).") {
    super(message);
  }
  /** Printed when a command reads the database itself instead. */
  get note(): string {
    return `(${this.why}; read the database directly)`;
  }
}
/** The server took the request and gave no answer in time: it is there, maybe busy. */
export class TimedOut extends ServerDown {
  protected override readonly why = "the server did not answer in time";
}
/** Something listens on the default port, but it isn't driftnet. */
export class OtherProgram extends ServerDown {
  protected override readonly why: string;
  constructor(port: string) {
    super(`port ${port} is used by a program that is not driftnet; set PORT to driftnet's own port, or give its address with --url.`);
    this.why = `port ${port} is used by another program`;
  }
}
/** The server answered with an error status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Reply {
  /** The address that answered. */
  from: string;
  status: number;
  headers: Headers;
  text: string;
  bytes: Uint8Array;
}

/** What a failed fetch means. Node's fetch has limits of its own (300 s without an answer) and reports them as a cause. */
function noAnswer(err: unknown, conn: Connection): ServerDown {
  const { name, cause } = err as { name?: string; cause?: { code?: string; name?: string } };
  if (name === "TimeoutError" || cause?.code === "UND_ERR_HEADERS_TIMEOUT" || cause?.code === "UND_ERR_BODY_TIMEOUT")
    return new TimedOut(`the server at ${conn.url} did not answer in time; it may be busy, try again in a moment.`);
  // An answer that isn't even HTTP.
  if (conn.port && cause?.name === "HTTPParserError") return new OtherProgram(conn.port);
  return new ServerDown();
}

async function request(conn: Connection, fetchFn: typeof fetch, path: string, init: RequestInit): Promise<Reply> {
  try {
    const res = await fetchFn(conn.url + path, init);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { from: conn.url, status: res.status, headers: res.headers, bytes, text: new TextDecoder().decode(bytes) };
  } catch (err) {
    throw noAnswer(err, conn);
  }
}

/**
 * On the default address, make sure it is driftnet that answers before anything is sent to it: the real
 * requests carry the password. The web app manifest is public in every version, also on a private catalogue.
 * An address the user named is trusted as it is.
 */
export function ensureDriftnet(conn: Connection, fetchFn: typeof fetch): Promise<void> {
  const { port } = conn;
  if (!port) return Promise.resolve();
  return (conn.checked ??= request(conn, fetchFn, "/manifest.webmanifest", { redirect: "manual", signal: AbortSignal.timeout(5000) }).then((r) => {
    if (json<{ name?: unknown } | null>(r)?.name !== "driftnet") throw new OtherProgram(port);
  }));
}

export async function call(conn: Connection, fetchFn: typeof fetch, method: string, path: string, opts: { json?: unknown; timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<Reply> {
  await ensureDriftnet(conn, fetchFn);
  return request(conn, fetchFn, path, {
    method,
    headers: {
      "X-Driftnet-Agent": "cli",
      ...opts.headers,
      ...(conn.token ? { Authorization: `Bearer ${conn.token}` } : {}),
      ...(opts.json !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  });
}

/** The body as JSON, or undefined when it isn't. */
function json<T>(r: Reply): T | undefined {
  try {
    return JSON.parse(r.text) as T;
  } catch {
    return undefined;
  }
}

/** The address answers, but with something driftnet never sends (a web page, another program's data). */
const notDriftnet = (r: Reply) => new HttpError(r.status, `${r.from} answered, but not the way driftnet does; check the address (--url or DRIFTNET_URL).`);

export function errorOf(r: Reply): string {
  const e = json<{ error?: unknown } | null>(r)?.error;
  if (typeof e === "string" && e && e !== "unauthorized") return e; // that one word doesn't say what to do
  if (r.status === 401 || r.status === 403) return "the server refused the password (set DRIFTNET_TOKEN or pass --token)";
  return `server answered ${r.status}`;
}

/** The body as JSON, or an HttpError carrying the server's own message. `is` says what driftnet's answer looks like. */
export function ok<T>(r: Reply, is: (v: T) => boolean, accept: number[] = [200]): T {
  if (!accept.includes(r.status)) throw new HttpError(r.status, errorOf(r));
  const v = json<T>(r);
  if (v === undefined || !is(v)) throw notDriftnet(r);
  return v;
}

/** The body of a file driftnet sends, only if it is that kind of file. */
export function fileOf(r: Reply, type: string): Uint8Array {
  if (r.status !== 200) throw new HttpError(r.status, errorOf(r));
  if (!(r.headers.get("content-type") ?? "").startsWith(type)) throw notDriftnet(r);
  return r.bytes;
}
