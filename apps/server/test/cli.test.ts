import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createDriftnet, registerExtractor, registerProvider } from "@driftnet/core";
import { createApp } from "../src/app.ts";
import { parseArgs, UsageError } from "../src/cli/args.ts";
import { plainError, resolveConnection } from "../src/cli/client.ts";
import { COMMANDS, completionScript } from "../src/cli/completion.ts";
import { HANDLERS, formatItem, type Ctx } from "../src/cli/commands.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "driftnet-cli-"));

// Stands in for the GitHub API, so saving a repo link here needs no network.
registerExtractor({
  name: "cli-test",
  matches: (u) => u.startsWith("https://github.com/acme/"),
  extract: async (url) => ({ url, kind: "repo", title: "acme/widget", text: "A widget library for building things.", outlinks: [], meta: {} }),
});

function makeCtx(env: NodeJS.ProcessEnv, over: Partial<Ctx> = {}) {
  const out: string[] = [],
    err: string[] = [],
    opened: string[] = [];
  const bytes: Uint8Array[] = [];
  const ctx: Ctx = {
    env: { DRIFTNET_HOME: tmp(), ...env },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    writeBytes: (b) => bytes.push(b),
    fetch,
    isTTY: false,
    confirm: async () => true,
    open: (u) => opened.push(u),
    sleep: async () => {},
    ...over,
  };
  return { ctx, out, err, opened, bytes };
}

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}
async function mock(handler: (req: Seen) => [number, unknown, Record<string, string>?]): Promise<{ url: string; seen: Seen[]; close: () => void }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const s = { method: req.method!, url: req.url!, headers: req.headers, body };
      seen.push(s);
      const [status, json, headers] = handler(s);
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(typeof json === "string" ? json : JSON.stringify(json));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, close: () => server.close() };
}

const item = (id: number, name: string, oneLiner = "does a thing") => ({ id, url: `https://x.test/${id}`, title: name, worth: "must-see", summary: { name, oneLiner } });

test("cli args: flags, =, short, errors", () => {
  const p = parseArgs(["a", "b", "--kind", "repo", "--limit=3", "--json", "-o", "f.md"], { value: ["kind", "limit", "output"], bool: ["json"], short: { o: "output" } });
  assert.deepEqual(p.positional, ["a", "b"]);
  assert.deepEqual(p.flags, { kind: "repo", limit: "3", json: true, output: "f.md" });
  assert.throws(() => parseArgs(["--nope"]), UsageError);
  assert.throws(() => parseArgs(["--kind"], { value: ["kind"] }), /needs a value/);
  assert.deepEqual(parseArgs(["--", "--x"]).positional, ["--x"]);
});

test("cli connection: flags beat env beat .env; default port", () => {
  const home = tmp();
  writeFileSync(join(home, ".env"), "DRIFTNET_TOKEN=fromfile\nPORT=9999\n");
  assert.deepEqual([resolveConnection({}, { DRIFTNET_HOME: home }).url, resolveConnection({}, { DRIFTNET_HOME: home }).token], ["http://127.0.0.1:9999", "fromfile"]);
  const c = resolveConnection({}, { DRIFTNET_HOME: home, DRIFTNET_TOKEN: "fromenv", DRIFTNET_URL: "http://h:1/" });
  assert.equal(c.token, "fromenv");
  assert.equal(c.url, "http://h:1");
  const f = resolveConnection({ url: "http://f:2", token: "flag" }, { DRIFTNET_HOME: home, DRIFTNET_TOKEN: "fromenv" });
  assert.deepEqual([f.url, f.token], ["http://f:2", "flag"]);
  const none = resolveConnection({}, { DRIFTNET_HOME: tmp() });
  assert.equal(none.url, "http://127.0.0.1:8787");
  assert.equal(none.token, undefined);
});

test("cli search: formatting, query params, headers, --json", async () => {
  const m = await mock(() => [200, [item(7, "Alpha", "first"), { ...item(8, "Beta"), worth: "low" }]]);
  try {
    const { ctx, out } = makeCtx({ DRIFTNET_URL: m.url, DRIFTNET_TOKEN: "sekrit" });
    assert.equal(await HANDLERS.search!(ctx, ["hello", "world", "--kind", "repo", "--folder", "dev", "--view", "favorites", "--limit", "5"]), 0);
    assert.equal(out[0], "#7  must-see  Alpha — first  https://x.test/7");
    assert.equal(out[1], "#8  low       Beta — does a thing  https://x.test/8");
    const q = new URL(m.url + m.seen[0]!.url).searchParams;
    assert.deepEqual([q.get("q"), q.get("kind"), q.get("category"), q.get("view"), q.get("limit")], ["hello world", "repo", "dev", "favorites", "5"]);
    assert.equal(m.seen[0]!.headers["x-driftnet-agent"], "cli");
    assert.equal(m.seen[0]!.headers.authorization, "Bearer sekrit");
    const j = makeCtx({ DRIFTNET_URL: m.url });
    await HANDLERS.search!(j.ctx, ["--json"]);
    assert.equal(JSON.parse(j.out.join("\n")).length, 2);
    assert.equal(new URL(m.url + m.seen[1]!.url).searchParams.get("limit"), "10");
    const bad = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.search!(bad.ctx, ["--kind", "nope"]), 2);
  } finally {
    m.close();
  }
});

test("cli search/export: no server falls back to the database", async () => {
  const home = tmp();
  const env = { DRIFTNET_HOME: home, DRIFTNET_DB: join(home, "t.db"), DRIFTNET_URL: "http://127.0.0.1:1", DRIFTNET_LLM_PROVIDER: "", DRIFTNET_JUDGE: "off" };
  const dn = createDriftnet({ ...env });
  await dn.pipeline.ingest("https://github.com/acme/widget", { platform: "t", chatId: "c" }, 0, { title: "Widget", text: "A widget library for building things." });
  const s = makeCtx(env);
  assert.equal(await HANDLERS.search!(s.ctx, ["widget"]), 0);
  assert.deepEqual(s.err, ["(server not running; read the database directly)"]);
  assert.match(s.out.join("\n"), /^#\d+ +\S+ +.*github\.com\/acme\/widget/);
  const e = makeCtx(env);
  assert.equal(await HANDLERS.export!(e.ctx, ["--format", "json"]), 0);
  assert.equal(JSON.parse(new TextDecoder().decode(e.bytes[0]!)).length, 1);
  const md = makeCtx(env);
  assert.equal(await HANDLERS.export!(md.ctx, []), 0);
  assert.match(new TextDecoder().decode(md.bytes[0]!), /github\.com\/acme\/widget/);
});

test("cli search: says so when it searched another spelling, with and without a server", async () => {
  const home = tmp();
  const env = { DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off" };
  const dn = createDriftnet({ ...env });
  for (const n of [1, 2, 3]) dn.store.upsert({ ...card(n), title: `Page ${n} widget` });
  const server = createApp({ dn, env });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    for (const url of [`http://127.0.0.1:${(server.address() as { port: number }).port}`, "http://127.0.0.1:1"]) {
      const { ctx, out, err } = makeCtx({ ...env, DRIFTNET_URL: url });
      assert.equal(await HANDLERS.search!(ctx, ["wigdet", "--json"]), 0);
      assert.equal(err.at(-1), 'no match for "wigdet"; showing results for "widget"');
      assert.equal(JSON.parse(out.join("\n")).length, 3, "the note stays out of the JSON");
      const right = makeCtx({ ...env, DRIFTNET_URL: url });
      await HANDLERS.search!(right.ctx, ["widget"]);
      assert.ok(!right.err.some((l) => l.includes("no match")));
    }
  } finally {
    server.close();
  }
  const cjk = await mock(() => [200, [item(1, "A")], { "X-Search-Corrected": encodeURIComponent("向量資料庫") }]);
  try {
    const { ctx, err } = makeCtx({ DRIFTNET_URL: cjk.url });
    await HANDLERS.search!(ctx, ["向量資科庫"]);
    assert.deepEqual(err, ['no match for "向量資科庫"; showing results for "向量資料庫"']);
  } finally {
    cjk.close();
  }
});

test("cli export: every card is in the JSON file when no server runs, however many there are", async () => {
  const home = tmp();
  const env = { DRIFTNET_HOME: home, DRIFTNET_DB: join(home, "t.db"), DRIFTNET_URL: "http://127.0.0.1:1", DRIFTNET_LLM_PROVIDER: "", DRIFTNET_JUDGE: "off" };
  const dn = createDriftnet({ ...env });
  dn.store.transaction(() => {
    for (let i = 0; i < 1001; i++)
      dn.store.upsert({
        url: `https://x.test/${i}`,
        aliases: [],
        title: `Card ${i}`,
        judgement: { isAiTool: 0, category: "other", kind: "other", worth: "normal", engine: "t", confidence: 1 },
        summary: null,
        flags: [],
        source: "x.test",
      });
  });
  const { ctx, bytes } = makeCtx(env);
  assert.equal(await HANDLERS.export!(ctx, ["--format", "json"]), 0);
  const urls = (JSON.parse(new TextDecoder().decode(bytes[0]!)) as { url: string }[]).map((i) => i.url);
  assert.equal(new Set(urls).size, 1001);
});

test("cli add: prints card link; refusal and no-server exit 1", async () => {
  const m = await mock((r) => (r.body.includes("blocked") ? [422, { error: "address not allowed" }] : [200, [{ item: item(3, "Gamma", "neat"), cached: false }]]));
  try {
    const { ctx, out } = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.add!(ctx, ["https://g.test", "--note", "later"]), 0);
    assert.deepEqual(out, ["#3 Gamma — neat", `${m.url}/#item-3`]);
    assert.deepEqual(JSON.parse(m.seen[0]!.body), { url: "https://g.test", note: "later" });
    const r = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.add!(r.ctx, ["http://blocked.test"]), 1);
    assert.deepEqual(r.err, ["driftnet: address not allowed"]);
  } finally {
    m.close();
  }
  const down = makeCtx({ DRIFTNET_URL: "http://127.0.0.1:1" });
  assert.equal(await HANDLERS.add!(down.ctx, ["https://g.test"]), 1);
  assert.match(down.err[0]!, /npx driftnet/);
});

// Pages and a model for the test below: no network, no real model.
registerExtractor({
  name: "cli-add",
  matches: (u) => u.startsWith("https://add.test/"),
  // "gone": what extract() makes of a page that can't be opened.
  extract: async (url) => ({ url, kind: "other", title: url.includes("gone") ? url : "A page", text: url.includes("gone") ? "" : "Some words about a tool.", outlinks: [], meta: {} }),
});
registerProvider("cli-add-model", () => ({
  label: "cli-add-model",
  complete: async (req) => {
    if (req.user.includes("/fails")) throw new Error("the model is not there");
    return req.schema.parse({
      ...{ name: "Named by the model", one_liner: "One line", highlights: [], use_cases: [], tags: [], demo: null, why: null, primary_url: "", repo_guess: "", mentions: [] },
      ...{ category: "other", kind: "other", worth: "normal", ai_tool: false, suggestions: [] },
    });
  },
}));

test("cli add: says when the page could not be read or the model gave no summary", async () => {
  const unread = "saved, but the page could not be read";
  const unsummarised = "saved, but without a summary; the server's log may say why";
  for (const [model, link, says] of [
    ["", "https://add.test/page", []],
    ["", "https://add.test/gone", [unread]],
    ["cli-add-model", "https://add.test/page", []],
    ["cli-add-model", "https://add.test/fails", [unsummarised]],
    ["cli-add-model", "https://add.test/gone", [unread]],
  ] as const) {
    const env = { DRIFTNET_HOME: tmp(), DRIFTNET_JUDGE: "off", DRIFTNET_LLM_PROVIDER: model, DRIFTNET_LLM_MODEL: "x" };
    const server = createApp({ dn: createDriftnet({ ...env }), env });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const { ctx, out, err } = makeCtx({ ...env, DRIFTNET_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      assert.equal(await HANDLERS.add!(ctx, [link]), 0);
      assert.match(out[0]!, /^#1 /);
      assert.deepEqual(err, says, `${model || "no model"}: ${link}`);
    } finally {
      server.close();
    }
  }
  // An older server's answer: only the bare address as the title gives it away.
  const old = await mock((r) => [200, [{ item: { ...item(1, "x"), summary: null, title: r.body.includes("gone") ? "https://x.test/1" : "A page" }, cached: false }]]);
  try {
    for (const [link, says] of [
      ["https://x.test/gone", [unread]],
      ["https://x.test/page", []],
    ] as const) {
      const { ctx, err } = makeCtx({ DRIFTNET_URL: old.url });
      assert.equal(await HANDLERS.add!(ctx, [link]), 0);
      assert.deepEqual(err, says);
    }
    // A word is not a link; the server is not even asked.
    const before = old.seen.length;
    for (const word of ["not-a-link", "hello world", "wiki/page"]) {
      const { ctx, err } = makeCtx({ DRIFTNET_URL: old.url });
      assert.equal(await HANDLERS.add!(ctx, [word]), 2, word);
      assert.match(err[0]!, /is not a link; give the whole address/);
    }
    assert.equal(old.seen.length, before);
    for (const link of ["localhost", "localhost:3000/x", "http://wiki/page", "example.com"]) {
      assert.equal(await HANDLERS.add!(makeCtx({ DRIFTNET_URL: old.url }).ctx, [link]), 0, link);
    }
  } finally {
    old.close();
  }
});

test("cli: a server that is slow to answer is not reported as missing", async (t) => {
  // The two ways Node's fetch says so: our own limit, and its own after five minutes.
  const ours = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const nodes = new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
  const waits = t.mock.method(AbortSignal, "timeout");
  for (const why of [ours, nodes]) {
    const slow = { fetch: (async () => Promise.reject(why)) as typeof fetch };
    const env = { DRIFTNET_URL: "http://127.0.0.1:1" };
    const a = makeCtx(env, slow);
    assert.equal(await HANDLERS.add!(a.ctx, ["https://g.test/slow"]), 1);
    assert.match(a.err.join("\n"), /still working on that link/);
    assert.doesNotMatch(a.err.join("\n"), /npx driftnet|no driftnet server/);
    assert.ok((waits.mock.calls.at(-1)!.arguments[0] as number) >= 300_000, "as long as a model on this computer may take");
    const s = makeCtx(env, slow);
    assert.equal(await HANDLERS.search!(s.ctx, ["x"]), 0);
    assert.match(s.err[0]!, /did not answer in time; read the database directly/);
    const st = makeCtx(env, slow);
    assert.equal(await HANDLERS.status!(st.ctx, []), 1);
    assert.match(st.out[0]!, /did not answer in time/);
    // Something is running there, maybe driftnet: replacing its database now could lose data.
    const r = makeCtx(env, slow);
    assert.equal(await HANDLERS.restore!(r.ctx, [join(tmp(), "b.zip")]), 1);
    assert.match(r.err.join("\n"), /did not answer in time.*stop it first/);
  }
});

const judgement = { isAiTool: 0, category: "other", kind: "other" as const, worth: "normal" as const, engine: "t", confidence: 1 };
const card = (n: number) => ({ url: `https://x.test/${n}`, aliases: [], title: `Card ${n}`, judgement, summary: null, flags: [], source: "x.test" });
const HTML = "<!doctype html><title>Other app</title>hello";

test("cli: another program on the default port gets no password, and its answers are never taken for driftnet's", async () => {
  // One answers every path with its page (a dev server does), one doesn't know any path.
  for (const status of [200, 404]) {
    const other = await mock(() => [status, HTML, { "content-type": "text/html" }]);
    const port = new URL(other.url).port;
    const home = tmp();
    const env = { DRIFTNET_HOME: home, PORT: port, DRIFTNET_TOKEN: "correct-horse-1", DRIFTNET_JUDGE: "off" };
    createDriftnet({ ...env }).store.upsert(card(1));
    const run = async (cmd: string, argv: string[], ctxOver: Partial<Ctx> = {}) => {
      const c = makeCtx(env, ctxOver);
      const code = await HANDLERS[cmd]!(c.ctx, argv);
      return { code, out: c.out.join("\n"), err: c.err.join("\n"), bytes: c.bytes.map((b) => new TextDecoder().decode(b)).join(""), opened: c.opened };
    };
    const direct = `(port ${port} is used by another program; read the database directly)`;
    try {
      // What can read the database does, and says why.
      const s = await run("search", ["card"]);
      assert.deepEqual([s.code, s.err], [0, direct]);
      assert.match(s.out, /https:\/\/x\.test\/1/);
      for (const format of ["json", "md"]) {
        const e = await run("export", ["--format", format]);
        assert.deepEqual([e.code, e.err], [0, direct]);
        assert.match(e.bytes, /https:\/\/x\.test\/1/);
      }
      const site = join(tmp(), "site");
      assert.equal((await run("export", ["--format", "site", "-o", site])).code, 0);
      assert.match(readFileSync(join(site, "data.json"), "utf8"), /https:\/\/x\.test\/1/);
      const zip = join(tmp(), "b.zip");
      for (const secrets of [[], ["--secrets"]]) {
        const b = await run("backup", ["-o", zip, ...secrets]);
        assert.deepEqual([b.code, b.err], [0, direct]);
        assert.equal(readFileSync(zip).subarray(0, 2).toString(), "PK");
      }
      // The rest stops with one sentence.
      const file = join(tmp(), "bm.html");
      writeFileSync(file, "<a href='https://a.test'>a</a>");
      const taken = `port ${port} is used by a program that is not driftnet; set PORT to driftnet's own port, or give its address with --url.`;
      for (const [cmd, argv] of [
        ["add", ["https://g.test"]],
        ["import", [file, "--yes"]],
        ["open", []],
      ] as [string, string[]][]) {
        const x = await run(cmd, argv);
        assert.deepEqual([x.code, x.err, x.opened], [1, `driftnet: ${taken}`, []], cmd);
      }
      const st = await run("status", []);
      assert.equal(st.code, 1);
      assert.match(st.out, /^not running: port \d+ is used by a program that is not driftnet.*\nsettings: .*\ndata: /);
      // Restoring has nothing to do with that program.
      const back = await run("restore", [zip]);
      assert.equal(back.code, 0, back.err);
      assert.match(back.out, /restored 1 items/);
      for (const q of other.seen) {
        assert.equal(q.url, "/manifest.webmanifest");
        assert.deepEqual([q.headers.authorization, q.headers["x-driftnet-confirm"]], [undefined, undefined]);
      }
    } finally {
      other.close();
    }
  }
});

test("cli: driftnet on the default port is recognised, also when nothing can be read without the password", async () => {
  const home = tmp();
  const env = { DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off", DRIFTNET_ACCESS: "private", DRIFTNET_LOCAL_TRUST: "off", DRIFTNET_TOKEN: "correct-horse-1" };
  const dn = createDriftnet({ ...env });
  dn.store.upsert(card(1));
  const server = createApp({ dn, env });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const PORT = String((server.address() as { port: number }).port);
  try {
    assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/ui`)).status, 401);
    const st = makeCtx({ ...env, PORT });
    assert.equal(await HANDLERS.status!(st.ctx, []), 0, st.err.join());
    assert.match(st.out[0]!, /^running at .*\nitems: 1\n/);
    const s = makeCtx({ ...env, PORT });
    assert.equal(await HANDLERS.search!(s.ctx, ["card"]), 0);
    assert.deepEqual([s.out.length, s.err], [1, []], "answered by the server");
    const r = makeCtx({ ...env, PORT });
    assert.equal(await HANDLERS.restore!(r.ctx, [join(home, "b.zip")]), 1);
    assert.match(r.err[0]!, /a server is running/);
  } finally {
    server.close();
  }
});

test("cli: an address the user gave that isn't driftnet's ends in one sentence, and nothing is written", async () => {
  const file = join(tmp(), "bm.html");
  writeFileSync(file, "<a href='https://a.test'>a</a>");
  for (const [body, type] of [
    [HTML, "text/html"],
    ['{"status":"fine"}', "application/json"],
    ["[1]", "application/json"],
  ] as const) {
    const other = await mock(() => [200, body, { "content-type": type }]);
    const zip = join(tmp(), "b.zip");
    const md = join(tmp(), "x.md");
    try {
      for (const [cmd, ...argv] of [
        ["status"],
        ["search", "foo"],
        ["add", "https://g.test"],
        ["import", file, "--yes"],
        ["export", "--format", "json"],
        ["export", "-o", md],
        ["export", "--format", "vault", "-o", zip],
        ["export", "--format", "site", "-o", join(tmp(), "site")],
        ["backup", "-o", zip],
      ] as [string, ...string[]][]) {
        const { ctx, out, err, bytes } = makeCtx({ DRIFTNET_URL: other.url, DRIFTNET_TOKEN: "correct-horse-1" });
        assert.equal(await HANDLERS[cmd]!(ctx, argv), 1, cmd);
        assert.deepEqual([out, bytes], [[], []], cmd);
        assert.deepEqual(err, [`driftnet: ${other.url} answered, but not the way driftnet does; check the address (--url or DRIFTNET_URL).`], cmd);
      }
      assert.ok(!existsSync(zip) && !existsSync(md));
    } finally {
      other.close();
    }
  }
});

test("cli import: preview, --yes, progress, done; refusal without --yes; 409", async () => {
  const file = join(tmp(), "bookmarks.html");
  writeFileSync(file, "<a href='https://a.test'>a</a>");
  let polls = 0;
  const m = await mock((r) => {
    if (r.method === "POST") {
      const b = JSON.parse(r.body);
      return b.dryRun ? [200, { total: 7, duplicates: 2, skipped: 1, preview: [] }] : [202, { job: "j1", total: 7, duplicates: 2, skipped: 1 }];
    }
    polls++;
    return polls < 3
      ? [200, { state: "running", total: 7, done: polls * 2, added: polls * 2, already: 0, failed: 0 }]
      : [200, { state: "done", total: 7, done: 7, added: 6, already: 0, failed: 1, errors: ["bad url"] }];
  });
  try {
    const nt = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.import!(nt.ctx, [file]), 1);
    assert.match(nt.err.join(), /--yes/);
    assert.equal(m.seen.length, 1);
    assert.equal(m.seen[0]!.url, "/api/import");

    const { ctx, out } = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.import!(ctx, [file, "--yes", "--keep-folders"]), 0);
    assert.match(out[0]!, /10 links found: 7 new, 2 already saved, 1 skipped/);
    assert.deepEqual(JSON.parse(m.seen[2]!.body), { content: "<a href='https://a.test'>a</a>", folders: "keep" });
    assert.match(out.at(-1)!, /^finished: 7\/7 done: 6 added, 0 already saved, 1 failed/);
    assert.ok(out.some((l) => l.startsWith("2/7 done")));

    const tty = makeCtx({ DRIFTNET_URL: m.url }, { isTTY: true, confirm: async () => false });
    const before = m.seen.length;
    assert.equal(await HANDLERS.import!(tty.ctx, [file]), 1);
    assert.equal(m.seen.length, before + 1, "declined: only the dry run was sent");
  } finally {
    m.close();
  }

  const busy = await mock((r) => (r.method === "POST" && !JSON.parse(r.body).dryRun ? [409, { error: "an import is already running" }] : [200, { total: 1, duplicates: 0, skipped: 0 }]));
  try {
    const { ctx, err } = makeCtx({ DRIFTNET_URL: busy.url });
    assert.equal(await HANDLERS.import!(ctx, [file, "--yes"]), 1);
    assert.match(err[0]!, /already running/);
  } finally {
    busy.close();
  }
  const down = makeCtx({ DRIFTNET_URL: "http://127.0.0.1:1" });
  assert.equal(await HANDLERS.import!(down.ctx, [file, "--yes"]), 1);
  assert.match(down.err[0]!, /npx driftnet/);
});

test("cli export: server formats, -o file, vault needs -o", async () => {
  const m = await mock((r) => (r.url.startsWith("/api/export") ? [200, "# md body", { "content-type": "text/markdown; charset=utf-8" }] : [200, [item(1, "A")], { "X-Total-Count": "1" }]));
  try {
    const a = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.export!(a.ctx, []), 0);
    assert.equal(new TextDecoder().decode(a.bytes[0]!), "# md body");
    const f = join(tmp(), "o.md");
    const b = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.export!(b.ctx, ["--format", "md", "-o", f]), 0);
    assert.equal(readFileSync(f, "utf8"), "# md body");
    const j = makeCtx({ DRIFTNET_URL: m.url });
    await HANDLERS.export!(j.ctx, ["--format", "json"]);
    assert.equal(JSON.parse(new TextDecoder().decode(j.bytes[0]!))[0].id, 1);
    const v = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.export!(v.ctx, ["--format", "vault"]), 2);
  } finally {
    m.close();
  }
});

test("cli export --folder: every format takes that folder and what is below it, with and without a server", async () => {
  const home = tmp();
  const env = { DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off", DRIFTNET_LOCALE: "en" };
  const dn = createDriftnet({ ...env });
  const work = dn.store.createFolder({ name: "Work" });
  const sub = dn.store.createFolder({ name: "Agents", parent: work.id });
  for (const [n, category] of [
    [1, work.id],
    [2, sub.id],
    [3, "other"],
  ] as const)
    dn.store.upsert({ ...card(n), judgement: { ...judgement, category } });
  dn.store.saveNote({ title: "Private plans", body: "not in any folder" });
  const server = createApp({ dn, env });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const up = { ...env, DRIFTNET_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  try {
    for (const where of [up, { ...env, DRIFTNET_URL: "http://127.0.0.1:1" }]) {
      for (const format of ["json", "md", "vault", "site"]) {
        const at = `${format} ${where === up ? "from the server" : "directly"}`;
        const out = join(tmp(), "out");
        const { ctx, err } = makeCtx(where);
        assert.equal(await HANDLERS.export!(ctx, ["--format", format, "--folder", work.id, "-o", out]), 0, `${at}: ${err.join()}`);
        const text = readFileSync(format === "site" ? join(out, "data.json") : out, "utf8"); // a vault is stored uncompressed
        assert.deepEqual(
          [1, 2, 3].filter((n) => text.includes(`https://x.test/${n}`)),
          [1, 2],
          at,
        );
        assert.ok(!text.includes("Private plans"), at);
        for (const [bad, says] of [
          ["nope", /unknown folder "nope"\. Valid folders: .*work/],
          ["", /--folder needs a folder id/],
        ] as const) {
          const no = makeCtx(where);
          const left = join(tmp(), "out");
          assert.equal(await HANDLERS.export!(no.ctx, ["--format", format, "--folder", bad, "-o", left]), 2, at);
          assert.match(no.err.join("\n"), says, at);
          assert.ok(!existsSync(left), at);
        }
      }
    }
    assert.equal((await fetch(`${up.DRIFTNET_URL}/api/export?folder=nope`)).status, 404);
  } finally {
    server.close();
  }
});

test("cli export --folder: an older server that would send everything is refused", async () => {
  const m = await mock((r) => (r.url.startsWith("/api/export") ? [200, "# everything", { "content-type": "text/markdown; charset=utf-8" }] : [200, [{ id: "work" }]]));
  try {
    const { ctx, err, bytes } = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.export!(ctx, ["--folder", "work"]), 1);
    assert.match(err.join("\n"), /older version that can't export one folder as md/);
    assert.deepEqual(bytes, []);
  } finally {
    m.close();
  }
});

/** The real command in its own process, on a throwaway home. */
function runCli(args: string[], env: Record<string, string>) {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const r = spawnSync(process.execPath, ["--import", "tsx", cli, ...args], {
    // Node 22 may add its own warning about node:sqlite to stderr.
    env: { NODE_NO_WARNINGS: "1", PATH: process.env.PATH ?? "", HOME: env.DRIFTNET_HOME!, PORT: "1", DRIFTNET_JUDGE: "off", DRIFTNET_OPEN: "0", ...env },
    input: "",
    encoding: "utf8",
    timeout: 60_000, // only ends a server that should not have started
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("cli: a damaged database or an unusable path is one line that names the file, not a stack trace", async () => {
  const home = tmp();
  const db = join(home, "driftnet.db");
  writeFileSync(db, "this is not a database, only some text that is long enough to be read as one");
  const down = "(server not running; read the database directly)";
  const damaged = `driftnet: the database ${db} is damaged. Put a backup back with \`driftnet restore <backup.zip>\`; the damaged file is then kept next to it.`;
  for (const [cmd, argv, lines] of [
    ["search", ["x"], [down, damaged]],
    ["export", [], [down, damaged]],
    ["backup", ["-o", join(tmp(), "b.zip")], [down, damaged]],
    ["lint", [], [damaged]],
  ] as const) {
    const { ctx, err } = makeCtx({ DRIFTNET_HOME: home, PORT: "1" });
    assert.equal(await HANDLERS[cmd]!(ctx, [...argv]), 1, cmd);
    assert.deepEqual(err, lines, cmd);
  }
  for (const cmd of ["start", "mcp"]) assert.deepEqual(runCli([cmd], { DRIFTNET_HOME: home }), { code: 1, out: "", err: `${damaged}\n` }, cmd);

  // What the message advises works.
  const good = tmp();
  createDriftnet({ DRIFTNET_HOME: good, DRIFTNET_JUDGE: "off" }).store.upsert(card(1));
  const zip = join(tmp(), "good.zip");
  assert.equal(await HANDLERS.backup!(makeCtx({ DRIFTNET_HOME: good, PORT: "1" }).ctx, ["-o", zip]), 0);
  const back = makeCtx({ DRIFTNET_HOME: home, PORT: "1" });
  assert.equal(await HANDLERS.restore!(back.ctx, [zip]), 0, back.err.join("\n"));

  // A folder that isn't there, and a data folder that can't be made (here: below a file).
  const missing = join(tmp(), "nodir");
  for (const [cmd, file] of [
    ["export", join(missing, "x.md")],
    ["backup", join(missing, "x.zip")],
  ] as const) {
    const { ctx, err } = makeCtx({ DRIFTNET_HOME: good, PORT: "1" });
    assert.equal(await HANDLERS[cmd]!(ctx, ["-o", file]), 1);
    assert.equal(err.at(-1), `driftnet: cannot use ${file}: the folder ${missing} does not exist. Fix that, or choose another place.`);
  }
  const under = join(zip, "home");
  assert.match(
    runCli(["start"], { DRIFTNET_HOME: under }).err,
    /^driftnet: cannot use .*home: part of that path is a file, not a folder\. Set DRIFTNET_HOME to a folder you can write to, or fix this one\.\n$/,
  );
  const denied = Object.assign(new Error("EACCES: permission denied, mkdir '/ro/d'"), { code: "EACCES", syscall: "mkdir", path: "/ro/d" });
  assert.match(plainError(denied, { DRIFTNET_HOME: "/ro/d" })!, /^cannot use \/ro\/d: permission denied\. Set DRIFTNET_HOME/);
  assert.equal(plainError(new Error("a mistake of ours"), {}), undefined, "anything else keeps its stack trace");
});

test("cli: a database written by a newer driftnet is one line, not a stack trace", async () => {
  const home = tmp();
  const db = new DatabaseSync(join(home, "driftnet.db"));
  db.exec("PRAGMA user_version = 9999");
  db.close();
  const line = /^driftnet: cannot open the database .*driftnet\.db: this database was written by a newer driftnet \(schema 9999\); upgrade driftnet \(this version knows schema \d+\)\n?$/;
  const { ctx, err } = makeCtx({ DRIFTNET_HOME: home, PORT: "1" });
  assert.equal(await HANDLERS.search!(ctx, ["x"]), 1);
  assert.match(err.at(-1)!, line);
  const start = runCli(["start"], { DRIFTNET_HOME: home });
  assert.equal(start.code, 1);
  assert.match(start.err, line);
});

test("cli export without a server is in the language ~/.driftnet/.env sets, as the page's is", async () => {
  const home = tmp();
  writeFileSync(join(home, ".env"), "DRIFTNET_LOCALE=ja\n");
  createDriftnet({ DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off" }).store.upsert({ ...card(1), judgement: { ...judgement, category: "coding-agent" } });
  const { ctx, bytes } = makeCtx({ DRIFTNET_HOME: home, PORT: "1" });
  assert.equal(await HANDLERS.export!(ctx, []), 0);
  assert.match(new TextDecoder().decode(bytes[0]!), /コーディングエージェント/);
});

test("cli: --help after start or mcp prints the help and starts nothing; --port points at PORT", () => {
  for (const args of [
    ["start", "--help"],
    ["start", "-h"],
    ["mcp", "--help"],
  ]) {
    const home = join(tmp(), "never");
    const r = runCli(args, { DRIFTNET_HOME: home });
    assert.deepEqual([r.code, r.err], [0, ""], args.join(" "));
    assert.match(r.out, /npx driftnet mcp +run as a local MCP server[\s\S]*PORT +port for the web page/);
    assert.ok(!existsSync(home), "no data folder was made");
  }
  assert.match(runCli(["service", "--help"], { DRIFTNET_HOME: join(tmp(), "never") }).out, /start driftnet at login \(macOS, Linux; Windows is experimental\)/);
  for (const args of [["--port", "18874"], ["--port=18874"], ["-p", "18874"]]) {
    const r = runCli(args, { DRIFTNET_HOME: join(tmp(), "never") });
    assert.equal(r.code, 1);
    assert.match(r.err, /^driftnet: there is no (--port|-p) option; set PORT instead: PORT=18874 npx driftnet\n$/);
  }
});

test("cli status, open and completion", async () => {
  const m = await mock(() => [200, { items: 42 }]);
  try {
    const { ctx, out } = makeCtx({ DRIFTNET_URL: m.url });
    assert.equal(await HANDLERS.status!(ctx, []), 0);
    assert.match(out[0]!, /running at .*\nitems: 42\nsettings: none.*\ndata: .*driftnet\.db/);
    const o = makeCtx({ DRIFTNET_URL: m.url });
    await HANDLERS.open!(o.ctx, ["12"]);
    assert.deepEqual(o.opened, [`${m.url}/#item-12`]);
  } finally {
    m.close();
  }
  const down = makeCtx({ DRIFTNET_URL: "http://127.0.0.1:1" });
  assert.equal(await HANDLERS.status!(down.ctx, []), 1);
  assert.match(down.out[0]!, /not running/);
  for (const shell of ["bash", "zsh"]) {
    const s = completionScript(shell)!;
    for (const c of Object.keys(COMMANDS)) assert.ok(s.includes(c), `${shell} completes ${c}`);
    for (const f of ["--folder", "--keep-folders", "--format"]) assert.ok(s.includes(f));
  }
  assert.equal(completionScript("fish"), undefined);
  const c = makeCtx({});
  assert.equal(await HANDLERS.completion!(c.ctx, ["zsh"]), 0);
  assert.equal(await HANDLERS.completion!(c.ctx, ["fish"]), 2);
});

test("cli completion zsh: works in a zsh that has not loaded its completion system", (t) => {
  const HOME = tmp(); // compinit keeps a cache file there
  const zsh = (script: string) => spawnSync("zsh", ["-f", "-c", script], { env: { HOME, ZDOTDIR: HOME, PATH: process.env.PATH ?? "", SCRIPT: completionScript("zsh")! }, encoding: "utf8" });
  if (zsh("true").error) return t.skip("no zsh here");
  for (const before of ["", "autoload -Uz compinit; compinit -i; "]) {
    const r = zsh(`${before}eval "$SCRIPT" && print -r -- $_comps[driftnet]`);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "_driftnet\n", ""]);
  }
});

test("cli: formatItem tolerates a card with no summary", () => {
  assert.equal(formatItem({ id: 1, url: "https://u", title: "T", worth: "skip" }), "#1  skip      T  https://u");
});
