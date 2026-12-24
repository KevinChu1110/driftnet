import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardSig, createDriftnet } from "@driftnet/core";
import { contained, createApp, routes } from "../src/app.ts";
import type { Route } from "../src/route.ts";
import { Settings } from "../src/settings.ts";

const PASSWORD = "route-table-test-password-1A!";
const READ_KEY = "route-table-read-key";
const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

/** `fromFile`: the settings count as read from the .env file, so the page may change them. */
async function start(extra: Record<string, string> = {}, fromFile = false) {
  const env: NodeJS.ProcessEnv = {
    DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-routes-")),
    DRIFTNET_JUDGE: "off",
    DRIFTNET_LOCALE: "en",
    DRIFTNET_TOKEN: PASSWORD,
    DRIFTNET_READ_KEY: READ_KEY,
    ...extra,
  };
  const dn = createDriftnet(env);
  const server = createApp({ dn, env, port: 0, ...(fromFile ? { settings: new Settings(env, new Set()) } : {}) });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  /**
   * "forwarded" makes the request look like it came through a proxy, so it is not this machine
   * (which would count as trusted): the same thing a tunnel or reverse proxy produces. Each call gets its own address so the wrong-password throttle never kicks in.
   */
  let n = 0;
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    new Promise<{ status: number; body: string }>((ok, fail) => {
      const r = request(
        { host: "127.0.0.1", port, method, path, headers: { "x-forwarded-for": `203.0.113.${(++n % 250) + 1}`, ...(body ? { "content-type": "application/json" } : {}), ...headers } },
        (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => ok({ status: res.statusCode!, body: b }));
        },
      );
      r.on("error", fail);
      r.end(body ? JSON.stringify(body) : undefined);
    });
  return { call, dn, port };
}

const methodOf = (r: Route) => (Array.isArray(r.method) ? r.method[0]! : r.method === "*" || r.method === "NON_GET" ? "POST" : r.method);
const pathOf = (r: Route) => ("example" in r ? r.example : (r.pattern as string));

test("route table: every route says who may call it", () => {
  assert.ok(routes.length > 30);
  for (const r of routes) {
    assert.ok(["public", "read", "write", "password", "custom"].includes(r.access), `${r.pattern} has no access`);
    if (r.access === "custom") assert.ok(r.why.length > 10, `${r.pattern}: custom needs a reason`);
    if (r.pattern instanceof RegExp) assert.ok(r.pattern.test(pathOf(r)), `${r.pattern}: example does not match`);
  }
});

test("route table: every write and password route refuses a caller with no credentials, or the wrong ones", async () => {
  const { call } = await start();
  const guarded = routes.filter((r) => r.access === "write" || r.access === "password");
  assert.ok(guarded.length > 15);
  for (const r of guarded) {
    const method = methodOf(r);
    const path = pathOf(r);
    const none = await call(method, path, {}, method === "GET" ? undefined : {});
    assert.ok(none.status === 401 || none.status === 403, `${method} ${path} without credentials answered ${none.status}`);
    const wrong = await call(method, path, { authorization: "Bearer not-the-password" }, method === "GET" ? undefined : {});
    assert.ok(wrong.status === 401 || wrong.status === 403, `${method} ${path} with a wrong password answered ${wrong.status}`);
  }
});

test("route table: password routes also refuse the read-only key and the password routes accept the password", async () => {
  const { call } = await start();
  for (const r of routes.filter((r) => r.access === "password")) {
    const method = methodOf(r);
    const res = await call(method, pathOf(r), { authorization: `Bearer ${READ_KEY}` }, method === "GET" ? undefined : {});
    assert.equal(res.status, 403, `${method} ${pathOf(r)} accepted the read key`);
  }
  const list = await call("GET", "/api/agent-tokens", { authorization: `Bearer ${PASSWORD}` });
  assert.equal(list.status, 200);
  assert.equal((await call("GET", "/api/settings", { authorization: `Bearer ${PASSWORD}` })).status, 200);
});

test("public mode: reads are open, writes are not, the page and pair/claim need nothing", async () => {
  const { call } = await start();
  assert.equal((await call("GET", "/")).status, 200);
  assert.equal((await call("GET", "/favicon.svg")).status, 200);
  assert.equal((await call("GET", "/family-safety.js")).status, 200);
  assert.equal((await call("GET", "/api/stats")).status, 200);
  assert.equal((await call("GET", "/llms.txt")).status, 200);
  assert.equal((await call("GET", "/api/nope")).status, 404);
  assert.equal((await call("GET", "/.well-known/oauth-authorization-server")).status, 404);
  assert.equal((await call("POST", "/api/ingest", {}, { text: "hi" })).status, 401);
  assert.equal((await call("POST", "/api/pending", { authorization: "Bearer nope" }, {})).status, 401);
  const claim = await call("POST", "/api/pair/claim", {}, { code: "x".repeat(20) });
  assert.equal(claim.status, 404, "an unknown code is a bare 404, not an auth error");
  assert.equal((await call("POST", "/webhooks/line", {}, {})).status, 404, "webhooks are off until configured");
  const mcp = await call("POST", "/mcp", {}, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.notEqual(mcp.status, 401, "public mode: MCP is open for reading");
});

test("private mode: every read needs a key; the page, icons and pair/claim stay reachable", async () => {
  const { call } = await start({ DRIFTNET_ACCESS: "private" });
  assert.equal((await call("GET", "/")).status, 200);
  assert.equal((await call("GET", "/manifest.webmanifest")).status, 200);
  for (const path of ["/api/stats", "/api/items", "/api/folders", "/llms.txt", "/feed.xml", "/api/export", "/api/nope"]) {
    assert.equal((await call("GET", path)).status, 401, `GET ${path} should need a key`);
  }
  assert.equal((await call("GET", "/api/stats", { authorization: `Bearer ${READ_KEY}` })).status, 200);
  assert.equal((await call("GET", `/llms.txt?key=${READ_KEY}`)).status, 200);
  assert.equal((await call("POST", "/mcp", {}, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await call("POST", "/api/pair/claim", {}, { code: "x".repeat(20) })).status, 404);
  assert.equal((await call("POST", "/api/ingest", { authorization: `Bearer ${READ_KEY}` }, { text: "hi" })).status, 401, "the read key cannot write");
});

test("tags and permanent delete over HTTP: validation, 409 outside the trash, 404 when gone", async () => {
  const { call, dn } = await start();
  const auth = { authorization: `Bearer ${PASSWORD}` };
  const j = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
  const it = dn.store.upsert({ url: "https://r.test/x", aliases: [], title: "x", judgement: j, summary: { name: "X", oneLiner: "o", highlights: [], useCases: [], tags: [] }, flags: [], source: "s" });
  const bare = dn.store.upsert({ url: "https://r.test/y", aliases: [], title: "y", judgement: j, summary: null, flags: [], source: "s" });
  assert.equal((await call("PUT", `/api/items/${it.id}/tags`, {}, { tags: ["a"] })).status, 401);
  assert.equal((await call("DELETE", `/api/items/${it.id}`)).status, 401);
  assert.equal((await call("PUT", `/api/items/${it.id}/tags`, auth, { tags: "a" })).status, 400);
  assert.equal((await call("PUT", `/api/items/${it.id}/tags`, auth, { tags: ["x".repeat(41)] })).status, 422);
  assert.equal((await call("PUT", `/api/items/${bare.id}/tags`, auth, { tags: ["a"] })).status, 422, "no summary yet");
  assert.equal((await call("PUT", "/api/items/999/tags", auth, { tags: ["a"] })).status, 404);
  const ok = await call("PUT", `/api/items/${it.id}/tags`, auth, { tags: ["Alpha"] });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body).summary.tags, ["alpha"]);
  assert.equal((await call("DELETE", `/api/items/${it.id}`, auth)).status, 409, "not in the trash");
  await call("POST", `/api/items/${it.id}/trash`, auth);
  assert.equal((await call("DELETE", `/api/items/${it.id}`, auth)).status, 200);
  assert.equal((await call("GET", `/api/items/${it.id}`)).status, 404);
  assert.equal((await call("DELETE", `/api/items/${it.id}`, auth)).status, 404);
  await call("POST", `/api/items/${bare.id}/trash`, auth);
  assert.deepEqual(JSON.parse((await call("DELETE", "/api/trash", auth)).body), { ok: true, removed: 1 });
});

test("settings: a half-filled model is refused before it is written, so driftnet still starts", async () => {
  const { call } = await start();
  const auth = { authorization: `Bearer ${PASSWORD}` };
  const r = await call("PUT", "/api/settings", auth, { values: { DRIFTNET_LLM_PROVIDER: "anthropic" } });
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.body).error, /^model: .*DRIFTNET_LLM_MODEL/);
  const view = JSON.parse((await call("GET", "/api/settings", auth)).body) as { settings: { key: string; value?: string }[] };
  assert.equal(view.settings.find((s) => s.key === "DRIFTNET_LLM_PROVIDER")?.value, "", "nothing was saved");
});

test("a broken model setting at startup turns summaries off with a warning instead of crashing", () => {
  const dn = createDriftnet({ DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-badmodel-")), DRIFTNET_JUDGE: "off", DRIFTNET_LLM_PROVIDER: "anthropic", DRIFTNET_LLM_MODEL: "x" });
  assert.equal(dn.engines.summarizer, "off");
  assert.ok(dn.warnings.some((w) => /Summaries are off: .*API_KEY/.test(w)));
});

test("ingest: one link that can't be saved says why instead of answering with nothing", async () => {
  const { call } = await start();
  const auth = { authorization: `Bearer ${PASSWORD}` };
  const priv = await call("POST", "/api/ingest", auth, { url: "http://192.168.1.1" });
  assert.equal(priv.status, 422);
  assert.match(JSON.parse(priv.body).error, /private or local address/);
  const notWeb = await call("POST", "/api/ingest", auth, { url: "ftp://example.com/file" });
  assert.equal(notWeb.status, 422);
  assert.match(JSON.parse(notWeb.body).error, /not a web link/);
});

test("a signed card link shows the card as published, not the owner's note or flags, and never a trashed or flagged card", async () => {
  const { call, dn } = await start({ DRIFTNET_ACCESS: "private" });
  const j = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
  const mk = (url: string, flags: string[] = []) =>
    dn.store.upsert({ url, aliases: [], title: "t", judgement: j, summary: { name: "N", oneLiner: "o", highlights: [], useCases: [], tags: [] }, flags, source: "s" });
  const a = mk("https://sig.test/a");
  dn.store.setNote(a.id, "my private thought");
  const body = await call("GET", `/api/items/${a.id}?s=${cardSig(dn.store, a.id)}`);
  assert.equal(body.status, 200);
  const card = JSON.parse(body.body) as Record<string, unknown>;
  assert.equal(card.note, undefined, "the owner's note stays out");
  assert.equal(card.flags, undefined);
  assert.equal(card.enrichedBy, undefined);
  assert.equal((card.summary as { name: string }).name, "N");

  const t = mk("https://sig.test/t");
  dn.store.setTrashed(t.id, true);
  assert.equal((await call("GET", `/api/items/${t.id}?s=${cardSig(dn.store, t.id)}`)).status, 404, "trash");
  const f = mk("https://sig.test/f", ["injection"]);
  assert.equal((await call("GET", `/api/items/${f.id}?s=${cardSig(dn.store, f.id)}`)).status, 404, "injection-flagged");

  const admin = JSON.parse((await call("GET", `/api/items/${a.id}`, { authorization: `Bearer ${PASSWORD}` })).body) as { note?: string };
  assert.equal(admin.note, "my private thought", "the owner still sees everything");
});

test("session: the password makes one, it opens the settings, signing out ends it, and a session cannot make another", async () => {
  const { call } = await start();
  const json = { "content-type": "application/json" };
  assert.equal((await call("POST", "/api/session", json, {})).status, 403, "no password");
  assert.equal((await call("POST", "/api/session", { ...json, authorization: `Bearer ${READ_KEY}` }, {})).status, 403, "the share key is not the password");
  assert.equal((await call("POST", "/api/session", { ...json, authorization: `Bearer ${PASSWORD}`, origin: "https://evil.test" }, {})).status, 403, "never for another website's page");
  const made = await call("POST", "/api/session", { ...json, authorization: `Bearer ${PASSWORD}` }, {});
  assert.equal(made.status, 200);
  const { token } = JSON.parse(made.body) as { token: string };
  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await call("GET", "/api/settings", auth)).status, 200);
  assert.equal((await call("GET", "/api/agent-tokens", auth)).status, 200);
  assert.equal((await call("POST", "/api/items/1/refresh", auth, {})).status === 401, false, "it writes like the password");
  assert.equal((await call("POST", "/api/session", { ...json, ...auth }, {})).status, 403, "a session cannot mint sessions");
  assert.equal((await call("DELETE", "/api/session", { ...json, ...auth }, {})).status, 200);
  assert.equal((await call("GET", "/api/settings", auth)).status, 403, "signed out");
});

test("DRIFTNET_LOCAL_TRUST=off: a request from this machine is a reader until it signs in, and the password cannot be removed", async () => {
  const { call, port } = await start({ DRIFTNET_LOCAL_TRUST: "off" });
  // Straight from this machine: no proxy header, a loopback Host.
  const local = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
  assert.equal((await local("/api/settings")).status, 403);
  assert.equal((await local("/api/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "https://example.com" }) })).status, 401);
  const ui = (await (await local("/api/ui")).json()) as { local: boolean; role: string };
  assert.deepEqual([ui.local, ui.role], [false, "reader"], "the page offers no local shortcuts");
  const trusting = await start();
  assert.equal((await fetch(`http://127.0.0.1:${trusting.port}/api/settings`)).status, 200, "by default this machine is the owner");
  const auth = { authorization: `Bearer ${PASSWORD}` };
  assert.equal((await call("GET", "/api/settings", auth)).status, 200);
  const removed = await call("PUT", "/api/settings", auth, { values: { DRIFTNET_TOKEN: null } });
  assert.equal(removed.status, 400);
});

test("private reading and a password: neither can be saved away from the other, however the value is written", async () => {
  const auth = { authorization: `Bearer ${PASSWORD}` };
  const closed = await start({ DRIFTNET_ACCESS: "Private" }, true);
  assert.equal((await closed.call("GET", "/api/items")).status, 401);
  const removed = await closed.call("PUT", "/api/settings", auth, { values: { DRIFTNET_TOKEN: null } });
  assert.equal(removed.status, 400, "the password stays while reading is private");
  assert.match(removed.body, /private access needs an admin password/);
  // No password yet, so this machine itself changes the settings.
  const open = await start({ DRIFTNET_TOKEN: "" }, true);
  const save = (values: object) => fetch(`http://127.0.0.1:${open.port}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ values }) });
  for (const values of [{ DRIFTNET_ACCESS: "private" }, { DRIFTNET_ACCESS: " private " }, { DRIFTNET_ACCESS: "private", DRIFTNET_TOKEN: " " }]) {
    const res = await save(values);
    assert.equal(res.status, 400, JSON.stringify(values));
    assert.match(await res.text(), /private access needs an admin password/);
  }
});

test("the wait after 20 wrong passwords: a valid credential that lacks permission never causes it", async () => {
  const { call, dn } = await start({ DRIFTNET_ACCESS: "private" });
  const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
  const session = JSON.parse((await call("POST", "/api/session", bearer(PASSWORD), {})).body) as { token: string };
  const refusals: [string, string, Record<string, string>][] = [
    ["GET", "/api/items/1/shares", bearer(dn.store.createAgentToken({ name: "w", scope: "write" }).token)],
    ["GET", "/api/items/1/shares", bearer(dn.store.createAgentToken({ name: "r", scope: "read" }).token)],
    ["GET", "/api/settings", bearer(READ_KEY)],
    ["GET", `/api/settings?key=${READ_KEY}`, {}],
    ["POST", "/api/session", bearer(session.token)], // wants the password itself
    ["PUT", "/api/settings", { ...bearer(PASSWORD), origin: "https://elsewhere.test" }],
  ];
  for (const [i, [method, path, headers]] of refusals.entries()) {
    const from = { ...headers, "x-forwarded-for": `192.0.2.${i + 1}` };
    for (let n = 0; n < 25; n++) assert.equal((await call(method, path, from, method === "GET" ? undefined : {})).status, 403, `${method} ${path} #${n}`);
    const { origin: _, ...own } = from as Record<string, string>;
    assert.equal((await call("GET", path.includes("key=") ? `/api/stats?key=${READ_KEY}` : "/api/stats", own)).status, 200, `${method} ${path}: still let in`);
  }
});

test("the wait after 20 wrong passwords: a valid credential next to the guess, or between guesses, changes nothing", async () => {
  const { call, dn } = await start({ DRIFTNET_ACCESS: "private" });
  const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
  const session = JSON.parse((await call("POST", "/api/session", bearer(PASSWORD), {})).body) as { token: string };
  const write = bearer(dn.store.createAgentToken({ name: "w", scope: "write" }).token);
  const guesses: [string, Record<string, string>][] = [
    ["/api/settings", bearer("wrong")],
    ["/api/items?key=wrong", {}],
    ["/api/items?k%65y=wrong", {}], // the same parameter, spelled another way
    [`/api/items?key=${PASSWORD}`, {}], // the password never counts in a URL: right and wrong must look the same there
    [`/api/settings?key=${READ_KEY}`, bearer("wrong")],
    ["/api/settings?key=wrong", bearer(READ_KEY)],
    ["/api/backup?secrets=1", { ...bearer(session.token), "x-driftnet-confirm": "wrong" }],
  ];
  for (const [i, [path, headers]] of guesses.entries()) {
    const from = { "x-forwarded-for": `198.51.100.${i + 1}` };
    for (let n = 0; n < 20; n++) {
      const { status } = await call("GET", path, { ...headers, ...from });
      assert.ok(status === 401 || status === 403, `${path} #${n}: ${status}`);
      if (n < 19) assert.equal((await call("GET", "/api/stats", { ...write, ...from })).status, 200, `${path}: a valid request between guesses`);
    }
    assert.equal((await call("GET", path, { ...headers, ...from })).status, 429, path);
    assert.equal((await call("GET", "/api/stats", { ...bearer(PASSWORD), ...from })).status, 429, `${path}: the right password waits too`);
  }
});

/** One request exactly as written, so the address and the Host header can be ones Node's own client refuses to send. */
const raw = (port: number, head: string) =>
  new Promise<string>((ok, fail) => {
    const s = connect(port, "127.0.0.1", () => s.write(`${head}\r\nConnection: close\r\n\r\n`));
    let got = "";
    s.on("data", (c) => (got += String(c)));
    s.on("close", () => ok(got.split("\r\n")[0]!));
    s.on("error", fail);
    s.setTimeout(5000, () => s.destroy(new Error("no answer")));
  });

test("a request whose address can't be read is answered 400, and the server goes on", async () => {
  const { call, port } = await start({ DRIFTNET_ACCESS: "private" });
  assert.equal(await raw(port, "GET // HTTP/1.1\r\nHost: localhost"), "HTTP/1.1 400 Bad Request");
  assert.equal(await raw(port, "GET / HTTP/1.1\r\nHost: a b"), "HTTP/1.1 400 Bad Request");
  assert.equal((await call("GET", "/api/folders/%E0/pack?s=1")).status, 400);
  assert.equal((await call("GET", "/api/folders", { authorization: `Bearer ${PASSWORD}` })).status, 200, "still answering");
});

test("an error no handler expected closes that connection only", async () => {
  const quiet = console.error;
  console.error = () => {};
  const server = createServer(contained(async (req, res) => (req.url === "/bad" ? Promise.reject(new Error("boom")) : void res.end("fine"))));
  servers.push(server);
  try {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as { port: number }).port;
    assert.equal(await raw(port, "GET /bad HTTP/1.1\r\nHost: localhost").catch(() => ""), "");
    assert.equal(await raw(port, "GET /ok HTTP/1.1\r\nHost: localhost"), "HTTP/1.1 200 OK");
  } finally {
    console.error = quiet;
  }
});
