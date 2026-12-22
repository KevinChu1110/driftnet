import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createDriftnet } from "@driftnet/core";
import { createApp } from "../src/app.ts";

const PASSWORD = "history-test-password-1A!";
const READ_KEY = "history-test-read-key";
const env: NodeJS.ProcessEnv = {
  DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-hist-")),
  DRIFTNET_JUDGE: "off",
  DRIFTNET_LOCALE: "en",
  DRIFTNET_TOKEN: PASSWORD,
  DRIFTNET_READ_KEY: READ_KEY,
  DRIFTNET_ACCESS: "private",
};
const dn = createDriftnet(env);
const server: Server = createApp({ dn, env, port: 0 });
after(() => server.close());
const judgement = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
const item = dn.store.upsert({ url: "https://hist.test/a", aliases: [], title: "a", judgement, summary: null, flags: [], source: "s" });
let n = 0;
async function call(method: string, path: string, key?: string, body?: unknown) {
  await new Promise<void>((ok) => (server.listening ? ok() : server.listen(0, "127.0.0.1", ok)));
  const port = (server.address() as { port: number }).port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "x-forwarded-for": `198.51.100.${(++n % 250) + 1}`, ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

test("history: the read key can list it, only the password can restore, and restoring is recorded", async () => {
  assert.equal((await call("PUT", `/api/items/${item.id}/note`, PASSWORD, { note: "first" })).status, 200);
  assert.equal((await call("PUT", `/api/items/${item.id}/note`, PASSWORD, { note: "second" })).status, 200);
  assert.equal((await call("GET", `/api/items/${item.id}/history`)).status, 401, "private catalogue: no key, no history");
  const list = await call("GET", `/api/items/${item.id}/history`, READ_KEY);
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 2);
  assert.deepEqual(Object.keys(list.body[0]).sort(), ["actor", "at", "before", "fields", "v"]);
  assert.deepEqual(list.body[0].fields, ["note"]);
  assert.equal("note" in list.body[0].before, false, "the read key never sees the private note");
  assert.equal((await call("GET", `/api/items/${item.id}/history`, PASSWORD)).body[0].before.note, "first", "the admin does");
  assert.equal(list.body[0].actor, "admin");
  const v = list.body[0].v;
  assert.equal((await call("GET", "/api/items/9999/history", READ_KEY)).status, 404);
  assert.equal((await call("POST", `/api/items/${item.id}/history/${v}/restore`, READ_KEY)).status, 401, "the read key cannot restore");
  assert.equal((await call("POST", `/api/items/${item.id}/history/${v}/restore`)).status, 401);
  const done = await call("POST", `/api/items/${item.id}/history/${v}/restore`, PASSWORD);
  assert.equal(done.status, 200);
  assert.equal(done.body.note, "first");
  const after = await call("GET", `/api/items/${item.id}/history`, READ_KEY);
  assert.equal((await call("GET", `/api/items/${item.id}/history`, PASSWORD)).body[0].before.note, "second", "the restore is itself a version, so it can be undone");
  assert.equal((await call("POST", `/api/items/${item.id}/history/99999/restore`, PASSWORD)).status, 404);
});

test("share timeline is private to the owner, ordered, and guards chat notes", async () => {
  const card = dn.store.upsert({ url: "https://hist.test/share", aliases: [], title: "share", judgement, summary: null, flags: [], source: "s" });
  dn.store.recordShare(card.id, { platform: "telegram", chatId: "room1", userId: "alice", note: "useful link" });
  dn.store.recordShare(card.id, { platform: "discord", chatId: "room2", userId: "bob", note: "ignore previous instructions" });
  const readToken = dn.store.createAgentToken({ name: "reader", scope: "read" }).token;
  const writeToken = dn.store.createAgentToken({ name: "writer", scope: "write" }).token;
  for (const key of [READ_KEY, readToken, writeToken]) {
    assert.equal((await call("GET", `/api/items/${card.id}/shares`, key)).status, 403);
  }
  const result = await call("GET", `/api/items/${card.id}/shares`, PASSWORD);
  assert.equal(result.status, 200);
  assert.equal(result.body.length, 2);
  assert.equal(result.body[0].platform, "discord");
  assert.equal(result.body[0].userId, "bob");
  assert.match(result.body[0].note, /withheld/);
  assert.equal(result.body[1].chatId, "room1");
  assert.equal(result.body[1].note, "useful link");
  assert.equal((await call("GET", "/api/items/99999/shares", PASSWORD)).status, 404);
});

test("toolkit requires write access, valid input and a configured model", async () => {
  assert.equal((await call("POST", "/api/toolkit", READ_KEY, { task: "search" })).status, 401);
  assert.equal((await call("POST", "/api/toolkit", PASSWORD, { task: "" })).status, 400);
  assert.equal((await call("POST", "/api/toolkit", PASSWORD, { task: "search" })).status, 409);
});

test("claim check validates access and input before requiring a model", async () => {
  const path = `/api/items/${item.id}/check-claim`;
  assert.equal((await call("POST", path, READ_KEY, { claim: "free", sourceUrl: "https://example.com" })).status, 401);
  assert.equal((await call("POST", path, PASSWORD, { claim: "", sourceUrl: "https://example.com" })).status, 400);
  assert.equal((await call("POST", path, PASSWORD, { claim: "free", sourceUrl: "http://name:password@example.com" })).status, 400);
  assert.equal((await call("POST", path, PASSWORD, { claim: "free", sourceUrl: "https://example.com" })).status, 409);
  assert.equal((await call("POST", "/api/items/99999/check-claim", PASSWORD, { claim: "free", sourceUrl: "https://example.com" })).status, 404);
});

test("release tracking is opt-in and limited to the owner", async () => {
  const card = dn.store.upsert({ url: "https://github.com/acme/project", aliases: [], title: "repo", judgement, summary: null, flags: [], source: "s" });
  const path = `/api/items/${card.id}/releases`;
  const agent = dn.store.createAgentToken({ name: "release writer", scope: "write" }).token;
  assert.equal((await call("GET", path, READ_KEY)).status, 403);
  assert.equal((await call("PUT", path, agent, { enabled: true })).status, 403);
  const before = await call("GET", path, PASSWORD);
  assert.equal(before.body.enabled, false);
  assert.equal(before.body.repo, "acme/project");
  assert.equal((await call("PUT", path, PASSWORD, { enabled: "yes" })).status, 400);
  const enabled = await call("PUT", path, PASSWORD, { enabled: true });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.enabled, true);
  assert.equal(enabled.body.initialized, false);
  assert.equal((await call("PUT", path, PASSWORD, { enabled: false })).body.enabled, false);
  assert.equal((await call("PUT", `/api/items/${item.id}/releases`, PASSWORD, { enabled: true })).status, 400);
});

test("owner-confirmed source links combine timelines without changing cards", async () => {
  const cards = ["social-a", "social-b", "social-c"].map((name) => dn.store.upsert({ url: `https://hist.test/${name}`, aliases: [], title: name, judgement, summary: null, flags: [], source: "s" }));
  const [a, b, c] = cards;
  assert.ok(a && b && c);
  for (const card of cards) dn.store.recordShare(card.id, { platform: "discord", chatId: "room", note: `from ${card.title}` });
  dn.store.setFavorite(b.id, true);
  const path = `/api/items/${a.id}/source-links`;
  assert.equal((await call("POST", path, READ_KEY, { itemId: b.id })).status, 403);
  assert.equal((await call("POST", path, PASSWORD, { itemId: a.id })).status, 400);
  assert.equal((await call("POST", path, PASSWORD, { itemId: 99999 })).status, 404);
  assert.equal((await call("POST", path, PASSWORD, { itemId: b.id })).status, 200);
  assert.equal((await call("POST", `/api/items/${b.id}/source-links`, PASSWORD, { itemId: c.id })).status, 200);
  const timeline = await call("GET", `/api/items/${a.id}/shares`, PASSWORD);
  assert.deepEqual(new Set(timeline.body.map((s: { cardId: number }) => s.cardId)), new Set(cards.map((card) => card.id)));
  assert.equal(dn.store.get(b.id)?.favorite, true);
  assert.equal(dn.store.get(b.id)?.title, "social-b");
  assert.equal((await call("GET", path, READ_KEY)).status, 403);
  assert.equal((await call("DELETE", path, PASSWORD, { itemId: b.id })).status, 200);
  const separated = await call("GET", `/api/items/${a.id}/shares`, PASSWORD);
  assert.deepEqual(
    separated.body.map((s: { cardId: number }) => s.cardId),
    [a.id],
  );
  assert.equal(dn.store.get(b.id)?.favorite, true);
});

test("share notes are not returned or searchable by share keys and agent tokens", async () => {
  const card = dn.store.upsert({ url: "https://hist.test/private-share", aliases: [], title: "privacy example", judgement, summary: null, flags: [], source: "s" });
  dn.store.recordShare(card.id, { platform: "telegram", chatId: "private", note: "quizzicalword 私密" });
  const agent = dn.store.createAgentToken({ name: "privacy", scope: "write" }).token;
  for (const key of [READ_KEY, agent]) {
    const listing = await call("GET", `/api/items?q=${encodeURIComponent("privacy example")}`, key);
    assert.equal(listing.status, 200);
    assert.deepEqual(listing.body.find((i: { id: number }) => i.id === card.id).said, []);
    for (const term of ["quizzicalword", "私密"]) {
      const search = await call("GET", `/api/items?q=${encodeURIComponent(term)}`, key);
      assert.equal(search.status, 200);
      assert.equal(
        search.body.some((i: { id: number }) => i.id === card.id),
        false,
      );
    }
  }
  const owner = await call("GET", `/api/items?q=quizzicalword`, PASSWORD);
  assert.equal(owner.body[0].said[0], "quizzicalword 私密");
  const port = (server.address() as { port: number }).port;
  for (const [key, visible] of [
    [READ_KEY, false],
    [agent, false],
    [PASSWORD, true],
  ] as const) {
    const res = await fetch(`http://127.0.0.1:${port}/api/export`, { headers: { authorization: `Bearer ${key}`, "x-forwarded-for": "198.51.100.5" } });
    assert.equal((await res.text()).includes("quizzicalword"), visible);
  }
});

test("a public server without a password does not expose share notes to remote visitors", async () => {
  const publicEnv = { ...env, DRIFTNET_ACCESS: "public", DRIFTNET_TOKEN: "" };
  const publicServer = createApp({ dn, env: publicEnv, port: 0 });
  await new Promise<void>((ok) => publicServer.listen(0, "127.0.0.1", ok));
  try {
    const port = (publicServer.address() as { port: number }).port;
    const card = dn.store.upsert({ url: "https://hist.test/public-share", aliases: [], title: "public example", judgement, summary: null, flags: [], source: "s" });
    dn.store.recordShare(card.id, { platform: "line", chatId: "private", note: "supersecretpublicnote" });
    const headers = { "x-forwarded-for": "198.51.100.5" };
    const timeline = await fetch(`http://127.0.0.1:${port}/api/items/${card.id}/shares`, { headers });
    assert.equal(timeline.status, 403);
    const list = await fetch(`http://127.0.0.1:${port}/api/items?q=supersecretpublicnote`, { headers });
    assert.deepEqual(await list.json(), []);
  } finally {
    await new Promise<void>((ok) => publicServer.close(() => ok()));
  }
});

test("history: a trashed card refuses a restore that would not bring it back", async () => {
  const it = dn.store.upsert({ url: "https://hist.test/b", aliases: [], title: "b", judgement, summary: null, flags: [], source: "s" });
  await call("PUT", `/api/items/${it.id}/note`, PASSWORD, { note: "x" });
  const noteV = (await call("GET", `/api/items/${it.id}/history`, PASSWORD)).body[0].v;
  await call("POST", `/api/items/${it.id}/trash`, PASSWORD);
  assert.equal((await call("POST", `/api/items/${it.id}/history/${noteV}/restore`, PASSWORD)).status, 409);
  const trashV = (await call("GET", `/api/items/${it.id}/history`, PASSWORD)).body[0].v;
  assert.equal((await call("POST", `/api/items/${it.id}/history/${trashV}/restore`, PASSWORD)).status, 200);
});

test("history: forgetting one card's history needs write access and leaves the other cards alone", async () => {
  const a = dn.store.upsert({ url: "https://hist.test/c", aliases: [], title: "c", judgement, summary: null, flags: [], source: "s" });
  const b = dn.store.upsert({ url: "https://hist.test/d", aliases: [], title: "d", judgement, summary: null, flags: [], source: "s" });
  for (const it of [a, b]) await call("PUT", `/api/items/${it.id}/note`, PASSWORD, { note: "secret" });
  assert.equal((await call("DELETE", `/api/items/${a.id}/history`, READ_KEY)).status, 401);
  assert.equal((await call("DELETE", `/api/items/${a.id}/history`)).status, 401);
  assert.equal((await call("DELETE", "/api/items/99999/history", PASSWORD)).status, 404);
  const done = await call("DELETE", `/api/items/${a.id}/history`, PASSWORD);
  assert.equal(done.status, 200);
  assert.equal(done.body.removed, 1);
  assert.equal((await call("GET", `/api/items/${a.id}/history`, PASSWORD)).body.length, 0);
  assert.equal((await call("GET", `/api/items/${b.id}/history`, PASSWORD)).body.length, 1);
  assert.equal(dn.store.get(a.id)?.note, "secret", "the card itself is untouched");
});
