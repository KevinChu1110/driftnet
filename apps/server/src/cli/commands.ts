import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { driftnetHome, videoTools, type Locale } from "@driftnet/core";
import { parseArgs, UsageError, type ArgSpec } from "./args.ts";
import { call, ensureDriftnet, fileOf, HttpError, mergedEnv, ok, OtherProgram, plainError, resolveConnection, ServerDown, TimedOut, type Connection, type Reply } from "./client.ts";
import { completionScript } from "./completion.ts";
import { init } from "./init.ts";
import { backupCmd, restoreCmd } from "./backup.ts";
import { service } from "./service.ts";

/** Everything the commands touch outside themselves, so tests can swap it. */
export interface Ctx {
  env: NodeJS.ProcessEnv;
  out: (s: string) => void;
  err: (s: string) => void;
  writeBytes: (bytes: Uint8Array) => void;
  fetch: typeof fetch;
  isTTY: boolean;
  confirm: (question: string) => Promise<boolean>;
  open: (url: string) => void;
  sleep: (ms: number) => Promise<void>;
}

export function realCtx(): Ctx {
  return {
    env: process.env,
    out: (s) => process.stdout.write(s + "\n"),
    err: (s) => process.stderr.write(s + "\n"),
    writeBytes: (b) => process.stdout.write(b),
    fetch,
    isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
    confirm: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^y(es)?$/i.test((await rl.question(q + " [y/N] ")).trim());
      } finally {
        rl.close();
      }
    },
    open: (url) => {
      const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
      try {
        spawn(command, args as string[], { stdio: "ignore", detached: true })
          .on("error", () => {})
          .unref();
      } catch {
        /* no browser */
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

const KINDS = ["repo", "product", "video", "article", "post", "other"];
const VIEWS = ["inbox", "favorites", "trash"];
/** How long `add` waits: as long as a model on this computer may take (core's llm/index.ts), which is also the most Node's fetch allows. */
const ADD_TIMEOUT_MS = 300_000;

interface PubItem {
  id: number;
  url: string;
  title: string;
  worth: string;
  kind?: string;
  category?: string;
  summary?: { name?: string; oneLiner?: string } | null;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const nameOf = (i: PubItem) => clean(i.summary?.name || i.title || i.url);

/** Is it a list of cards, and not some other program's data? */
const areItems = (v: unknown): boolean => Array.isArray(v) && v.every((i: PubItem | null | undefined) => typeof i?.id === "number" && typeof i.worth === "string");

export function formatItem(i: PubItem): string {
  const line = clean(i.summary?.oneLiner ?? "");
  return `#${i.id}  ${i.worth.padEnd(8)}  ${nameOf(i)}${line ? ` — ${line}` : ""}  ${i.url}`;
}

function parseLimit(v: string | boolean | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new UsageError("--limit needs a whole number of 1 or more");
  return n;
}

function oneOf(flag: string, v: string | boolean | undefined, allowed: string[]): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !allowed.includes(v)) throw new UsageError(`--${flag} must be one of: ${allowed.join(", ")}`);
  return v;
}

/** Run a command body: usage mistakes, HTTP refusals, "no server" and unusable files become a message and an exit code. */
async function guarded(ctx: Ctx, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof UsageError) {
      ctx.err(`driftnet: ${e.message}`);
      return 2;
    }
    const line = e instanceof HttpError || e instanceof ServerDown ? e.message : plainError(e, mergedEnv(ctx.env).env);
    if (!line) throw e;
    ctx.err(`driftnet: ${line}`);
    return 1;
  }
}

function conn(ctx: Ctx, flags: Record<string, string | boolean>): Connection {
  return resolveConnection(flags, ctx.env);
}

export async function add(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional, flags } = parseArgs(argv, { value: ["note"] });
    if (positional.length !== 1) throw new UsageError('usage: driftnet add <url> [--note "…"]');
    const link = positional[0]!;
    // The server would make an address of any word ("https://not-a-link/").
    if (!/\.|:\/\//.test(link) && !/^localhost([:/]|$)/i.test(link)) throw new UsageError(`"${link}" is not a link; give the whole address, such as https://example.com/page`);
    const c = conn(ctx, flags);
    const note = typeof flags.note === "string" ? flags.note : undefined;
    await ensureDriftnet(c, ctx.fetch); // outside the try: a timeout here means the link was never sent
    let r: Reply;
    try {
      r = await call(c, ctx.fetch, "POST", "/api/ingest", { json: { url: link, ...(note ? { note } : {}) }, timeoutMs: ADD_TIMEOUT_MS });
    } catch (e) {
      if (!(e instanceof TimedOut)) throw e;
      ctx.err(`driftnet: the server at ${c.url} is still working on that link (a slow model?). It will appear in your catalogue when it is done.`);
      return 1;
    }
    const results = ok<{ item: PubItem; cached?: boolean; missing?: "page" | "summary" }[]>(r, (v) => Array.isArray(v) && areItems(v.map((x) => x?.item)));
    if (!results.length) {
      ctx.err("driftnet: no link found in that argument");
      return 1;
    }
    for (const { item, cached, missing } of results) {
      const line = clean(item.summary?.oneLiner ?? "");
      ctx.out(`#${item.id} ${nameOf(item)}${line ? ` — ${line}` : ""}${cached ? "  (already saved)" : ""}`);
      ctx.out(`${c.url}/#item-${item.id}`);
      // A server up to 2.1.3 doesn't say what is missing, but a page it couldn't read leaves the bare address as the title.
      if (missing === "page" || (!cached && !item.summary && item.title === item.url)) ctx.err("saved, but the page could not be read");
      else if (missing) ctx.err("saved, but without a summary; the server's log may say why");
    }
    return 0;
  });
}

interface ListOpts {
  q?: string;
  folder?: string;
  kind?: string;
  view?: string;
  limit: number;
}

/** `corrected`: the words searched instead, when nothing matched the query as typed. */
async function listItems(ctx: Ctx, c: Connection, o: ListOpts): Promise<{ items: PubItem[]; corrected: string | undefined }> {
  const qs = new URLSearchParams();
  if (o.q) qs.set("q", o.q);
  if (o.folder) qs.set("category", o.folder);
  if (o.kind) qs.set("kind", o.kind);
  if (o.view) qs.set("view", o.view);
  qs.set("limit", String(o.limit));
  try {
    const r = await call(c, ctx.fetch, "GET", `/api/items?${qs}`, { timeoutMs: 30_000 });
    const corrected = r.headers.get("x-search-corrected");
    return { items: ok<PubItem[]>(r, areItems), corrected: corrected ? decodeURIComponent(corrected) : undefined };
  } catch (e) {
    if (!(e instanceof ServerDown)) throw e;
    ctx.err(e.note);
    const { createDriftnet, publicItem } = await import("@driftnet/core");
    const dn = createDriftnet(c.env);
    const found: { corrected?: string } = {};
    const items = dn.store.list(
      {
        ...(o.q ? { q: o.q } : {}),
        ...(o.folder ? { category: o.folder } : {}),
        ...(o.kind ? { kind: o.kind as never } : {}),
        ...(o.view ? { view: o.view as never } : {}),
        clean: true,
        limit: o.limit,
        offset: 0,
      },
      found,
    );
    return { items: items.map((i) => publicItem(i)) as unknown as PubItem[], corrected: found.corrected };
  }
}

export async function search(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional, flags } = parseArgs(argv, { value: ["folder", "kind", "view", "limit"], bool: ["json"] });
    const opts: ListOpts = {
      limit: parseLimit(flags.limit, 10),
      ...(positional.length ? { q: positional.join(" ") } : {}),
      ...(typeof flags.folder === "string" ? { folder: flags.folder } : {}),
      ...(oneOf("kind", flags.kind, KINDS) ? { kind: flags.kind as string } : {}),
      ...(oneOf("view", flags.view, VIEWS) ? { view: flags.view as string } : {}),
    };
    const { items, corrected } = await listItems(ctx, conn(ctx, flags), opts);
    if (corrected) ctx.err(`no match for "${opts.q}"; showing results for "${corrected}"`);
    if (flags.json) ctx.out(JSON.stringify(items, null, 2));
    else if (!items.length) ctx.err("no matches");
    else for (const i of items) ctx.out(formatItem(i));
    return 0;
  });
}

export async function open(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional, flags } = parseArgs(argv);
    if (positional.length > 1 || (positional[0] && !/^#?\d+$/.test(positional[0]))) throw new UsageError("usage: driftnet open [id]");
    const c = conn(ctx, flags);
    await ensureDriftnet(c, ctx.fetch).catch((e) => {
      if (e instanceof OtherProgram) throw e;
    });
    const target = positional[0] ? `${c.url}/#item-${positional[0].replace("#", "")}` : `${c.url}/`;
    ctx.open(target);
    ctx.out(target);
    return 0;
  });
}

/** `--folder` with an id that doesn't exist: say which ones do, as the static site does. */
function checkFolder(id: string, folders: { id: string }[]): void {
  if (!folders.some((f) => f.id === id)) throw new UsageError(`unknown folder "${id}". Valid folders: ${folders.map((f) => f.id).join(", ")}`);
}

async function allItemsJson(ctx: Ctx, c: Connection, { includeDownvoted = false, folder }: { includeDownvoted?: boolean; folder?: string } = {}): Promise<PubItem[]> {
  const all: PubItem[] = [];
  for (;;) {
    const r = await call(c, ctx.fetch, "GET", `/api/items?limit=200&offset=${all.length}${includeDownvoted ? "&all=1" : ""}${folder ? `&category=${encodeURIComponent(folder)}` : ""}`, {
      timeoutMs: 60_000,
    });
    const page = ok<PubItem[]>(r, areItems);
    all.push(...page);
    const total = Number(r.headers.get("x-total-count") ?? page.length);
    if (!page.length || all.length >= total) return all;
  }
}

export async function exportCmd(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional, flags } = parseArgs(argv, { value: ["format", "output", "folder", "title"], short: { o: "output" } });
    if (positional.length) throw new UsageError("usage: driftnet export [--format json|md|vault|site] [-o file|dir] [--folder id] [--title text]");
    const format = oneOf("format", flags.format, ["json", "md", "vault", "site"]) ?? "md";
    const output = typeof flags.output === "string" ? flags.output : undefined;
    const folder = typeof flags.folder === "string" ? flags.folder : undefined;
    const title = typeof flags.title === "string" ? flags.title : undefined;
    if (folder === "") throw new UsageError("--folder needs a folder id"); // an empty shell variable must not export everything
    if (format === "vault" && !output) throw new UsageError("a vault is a zip file: give it a name with -o vault.zip");
    if (format === "site" && !output) throw new UsageError("a static site is a folder: give a directory with -o ./docs");
    const c = conn(ctx, flags);
    if (format === "site") return await exportSite(ctx, c, output!, { folder, title });
    let bytes: Uint8Array;
    try {
      if (folder) checkFolder(folder, ok<{ id: string }[]>(await call(c, ctx.fetch, "GET", "/api/folders", { timeoutMs: 30_000 }), Array.isArray));
      if (format === "json") bytes = new TextEncoder().encode(JSON.stringify(await allItemsJson(ctx, c, { folder }), null, 2) + "\n");
      else {
        const id = folder && encodeURIComponent(folder);
        const r = await call(c, ctx.fetch, "GET", `/api/export?format=${format}${id ? `&folder=${id}` : ""}`, { timeoutMs: 120_000 });
        bytes = fileOf(r, format === "vault" ? "application/zip" : "text/markdown");
        if (id && r.headers.get("x-driftnet-folder") !== id)
          throw new HttpError(r.status, `the driftnet at ${c.url} is an older version that can't export one folder as ${format}; update it, or use --format json or site.`);
      }
    } catch (e) {
      if (!(e instanceof ServerDown)) throw e;
      ctx.err(e.note);
      bytes = await exportDirect(c, format, folder);
    }
    if (output) {
      writeFileSync(output, bytes);
      ctx.err(`wrote ${bytes.length} bytes to ${output}`);
    } else ctx.writeBytes(bytes);
    return 0;
  });
}

async function exportSite(ctx: Ctx, c: Connection, outDir: string, opts: { folder?: string; title?: string }): Promise<number> {
  const { ShowcaseError, toShowcase, toShowcaseFromApi } = await import("../showcase.ts");
  const { resolveLocale } = await import("@driftnet/core");
  let built;
  try {
    const [items, folders, ui] = await Promise.all([
      allItemsJson(ctx, c, { includeDownvoted: true }) as Promise<Parameters<typeof toShowcaseFromApi>[0]>,
      call(c, ctx.fetch, "GET", "/api/folders", { timeoutMs: 30_000 }).then((r) => ok<Parameters<typeof toShowcaseFromApi>[1]>(r, Array.isArray)),
      call(c, ctx.fetch, "GET", "/api/ui", { timeoutMs: 30_000 })
        .then((r) => ok<{ locale?: Locale }>(r, (ui) => !!ui))
        .catch(() => ({ locale: undefined })),
    ]);
    built = toShowcaseFromApi(items, folders, { ...opts, locale: ui.locale ?? resolveLocale(c.env) });
  } catch (e) {
    if (e instanceof ShowcaseError) throw new UsageError(e.message);
    if (!(e instanceof ServerDown)) throw e;
    ctx.err(e.note);
    const { createDriftnet } = await import("@driftnet/core");
    const dn = createDriftnet(c.env);
    try {
      built = toShowcase(dn, { ...opts, locale: resolveLocale(c.env) });
    } catch (err) {
      if (err instanceof ShowcaseError) throw new UsageError(err.message);
      throw err;
    }
  }
  mkdirSync(outDir, { recursive: true });
  for (const f of built.files) writeFileSync(join(outDir, f.path), f.data);
  ctx.out(`built static showcase in ${outDir} (${built.data.items.length} items, ${built.data.folders.length} folders)`);
  ctx.out(`open ${join(outDir, "index.html")} or publish ${outDir} to GitHub Pages / Cloudflare Pages.`);
  return 0;
}

async function exportDirect(c: Connection, format: string, folder?: string): Promise<Uint8Array> {
  const { createDriftnet, publicItem, resolveLocale } = await import("@driftnet/core");
  const dn = createDriftnet(c.env);
  if (folder) checkFolder(folder, dn.store.folders());
  if (format === "json") {
    // A list holds at most 500 cards however many are asked for: read it page by page.
    const PAGE = 500;
    const items: ReturnType<typeof publicItem>[] = [];
    for (let page = PAGE; page === PAGE;) {
      const next = dn.store.list({ clean: true, limit: PAGE, offset: items.length, ...(folder ? { category: folder } : {}) });
      items.push(...next.map((i) => publicItem(i)));
      page = next.length;
    }
    return new TextEncoder().encode(JSON.stringify(items, null, 2) + "\n");
  }
  const { collect, toMarkdown, toVault, zip } = await import("../export.ts");
  const data = collect(dn, resolveLocale(c.env), true, folder);
  return format === "vault" ? zip(toVault(data)) : new TextEncoder().encode(toMarkdown(data));
}

interface Counts {
  total: number;
  duplicates: number;
  skipped: number;
}
interface JobState {
  state: "running" | "done" | "failed";
  total: number;
  done: number;
  added: number;
  already: number;
  failed: number;
  errors?: unknown[];
}

export async function importCmd(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional, flags } = parseArgs(argv, { bool: ["keep-folders", "yes"] });
    if (positional.length !== 1) throw new UsageError("usage: driftnet import <file or pack link> [--keep-folders] [--yes]");
    // A link is a folder pack to pull in (the server fetches it); anything else is a file to read.
    let src: { url: string } | { content: string };
    if (/^https?:\/\//i.test(positional[0]!)) src = { url: positional[0]! };
    else
      try {
        src = { content: readFileSync(positional[0]!, "utf8") };
      } catch (e) {
        ctx.err(`driftnet: cannot read ${positional[0]}: ${(e as NodeJS.ErrnoException).code ?? e}`);
        return 1;
      }
    const c = conn(ctx, flags);
    const folders = flags["keep-folders"] ? "keep" : "none";
    const preview = ok<Counts>(await call(c, ctx.fetch, "POST", "/api/import", { json: { ...src, folders, dryRun: true } }), (p) => typeof p?.total === "number");
    // total is what will be imported: duplicates and skipped links are already left out of it.
    ctx.out(`${preview.total + preview.duplicates + preview.skipped} links found: ${preview.total} new, ${preview.duplicates} already saved, ${preview.skipped} skipped.`);
    if (preview.total <= 0) {
      ctx.out("nothing new to import.");
      return 0;
    }
    if (!flags.yes) {
      if (!ctx.isTTY) {
        ctx.err("driftnet: not a terminal, so I can't ask. Re-run with --yes to import.");
        return 1;
      }
      if (!(await ctx.confirm("Import these links?"))) {
        ctx.err("cancelled.");
        return 1;
      }
    }
    const started = await call(c, ctx.fetch, "POST", "/api/import", { json: { ...src, folders } });
    if (started.status === 409) {
      ctx.err("driftnet: an import is already running; wait for it to finish.");
      return 1;
    }
    const { job } = ok<{ job: string }>(started, (s) => typeof s?.job === "string", [200, 202]);
    let last = "";
    for (;;) {
      const s = ok<JobState>(await call(c, ctx.fetch, "GET", `/api/import/${encodeURIComponent(job)}`, { timeoutMs: 30_000 }), (j) => typeof j?.state === "string");
      const line = `${s.done}/${s.total} done: ${s.added} added, ${s.already} already saved, ${s.failed} failed`;
      if (s.state === "running") {
        if (line !== last) ctx.out(line);
        last = line;
        await ctx.sleep(2000);
        continue;
      }
      ctx.out(`${s.state === "done" ? "finished" : "failed"}: ${line}`);
      for (const e of (s.errors ?? []).slice(0, 5)) ctx.err(`  ${typeof e === "string" ? e : JSON.stringify(e)}`);
      return s.state === "done" ? 0 : 1;
    }
  });
}

/** "video: yt-dlp 2026.10.26, JS runtime node" when yt-dlp is installed (nothing otherwise): the one check that explains an unreadable YouTube link. */
export async function videoLine(env: NodeJS.ProcessEnv, version?: (bin: string) => Promise<string>): Promise<string> {
  const tools = videoTools(env);
  if (!tools.ytdlp) return "";
  const run =
    version ??
    ((bin: string) =>
      new Promise<string>((resolve) => {
        execFile(bin, ["--version"], { timeout: 3000, env: { PATH: env.PATH ?? "" } }, (err, out) => resolve(err ? "" : String(out).trim()));
      }));
  const v = await run(tools.ytdlp);
  const js = tools.jsRuntime ? `JS runtime ${tools.jsRuntime.name}` : "no JS runtime (install deno or node; YouTube may be unreadable)";
  return `video: yt-dlp ${v || "(version unknown)"}, ${js}`;
}

export async function status(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { flags } = parseArgs(argv);
    const c = conn(ctx, flags);
    const home = driftnetHome(c.env);
    const video = await videoLine(c.env);
    const where = `settings: ${c.envFile ?? `none (${join(home, ".env")} not created yet)`}\ndata: ${c.env.DRIFTNET_DB ?? join(home, "driftnet.db")}${video ? `\n${video}` : ""}`;
    try {
      const r = await call(c, ctx.fetch, "GET", "/api/stats", { timeoutMs: 5000 });
      const s = ok<{ items: number; update?: { latest: string; current: string } }>(r, (v) => typeof v?.items === "number");
      const update = s.update ? `\nupdate: driftnet ${s.update.latest} is out (you have ${s.update.current}): https://github.com/KevinChu1110/driftnet/releases/tag/v${s.update.latest}` : "";
      ctx.out(`running at ${c.url}\nitems: ${s.items}${update}\n${where}`);
      return 0;
    } catch (e) {
      if (!(e instanceof ServerDown)) throw e;
      const state = e instanceof TimedOut ? e.message : e instanceof OtherProgram ? `not running: ${e.message}` : `not running at ${c.url} (start it with \`npx driftnet\`)`;
      ctx.out(`${state}\n${where}`);
      return 1;
    }
  });
}

/** Reads the local database directly and never touches the network. */
export async function lint(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional, flags } = parseArgs(argv, { value: ["limit"], bool: ["json"] });
    if (positional.length) throw new UsageError("usage: driftnet lint [--json] [--limit N]");
    const { createDriftnet, lintCatalogue, formatLint } = await import("@driftnet/core");
    const report = lintCatalogue(createDriftnet(conn(ctx, flags).env).store, { limit: parseLimit(flags.limit, 200) });
    ctx.out(flags.json ? JSON.stringify(report, null, 2) : formatLint(report));
    return 0;
  });
}

export async function completion(ctx: Ctx, argv: string[]): Promise<number> {
  return guarded(ctx, async () => {
    const { positional } = parseArgs(argv);
    const script = positional.length === 1 ? completionScript(positional[0]!) : undefined;
    if (!script) throw new UsageError("usage: driftnet completion bash|zsh");
    ctx.out(script.trimEnd());
    return 0;
  });
}

export const HANDLERS: Record<string, (ctx: Ctx, argv: string[]) => Promise<number>> = {
  add,
  search,
  open,
  export: exportCmd,
  import: importCmd,
  completion,
  status,
  init,
  lint,
  backup: (ctx, argv) => guarded(ctx, () => backupCmd(ctx, argv)),
  restore: (ctx, argv) => guarded(ctx, () => restoreCmd(ctx, argv)),
  service: (ctx, argv) => guarded(ctx, () => service(ctx, argv)),
};
export type { ArgSpec };
