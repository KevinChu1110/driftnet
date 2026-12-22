import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDriftnet, formatLint, lintCatalogue } from "@driftnet/core";
import { createMcpServer } from "../src/mcp.ts";
import { HANDLERS } from "../src/cli/commands.ts";

const home = mkdtempSync(join(tmpdir(), "driftnet-lint-"));
const dn = createDriftnet({ DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off", DRIFTNET_LOCALE: "en" });
const judgement = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
const sum = (name: string) => ({ name, oneLiner: "x", highlights: [], useCases: [], tags: [] });
const add = (url: string, title: string, summary: ReturnType<typeof sum> | null = sum(title)) => dn.store.upsert({ url, aliases: [], title, judgement, summary, flags: [], source: "s" });

async function connect(readOnly = false) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(dn, "test", readOnly ? { readOnly: true } : {}).connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  return client;
}
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

test("driftnet_save_note stores a note that points at cards and a folder, and rejects unknown ones", async () => {
  const one = add("https://note.test/one", "One");
  const two = add("https://note.test/two", "Two");
  const client = await connect();
  const tool = (await client.listTools()).tools.find((t) => t.name === "driftnet_save_note")!;
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  const folder = Object.keys(dn.categories)[0]!;
  const r = await client.callTool({ name: "driftnet_save_note", arguments: { title: "Compared", body: "A beats B.", item_ids: [one.id, two.id, one.id], folder } });
  assert.equal(r.isError, undefined);
  const { id } = r.structuredContent as { id: number };
  const note = dn.store.getNote(id)!;
  assert.equal(note.title, "Compared");
  assert.match(note.body, /^A beats B\.\n\n---\nRelated: #\d+ #\d+\nFolder: /);
  assert.equal(note.body.match(new RegExp(`#${one.id}\\b`, "g"))?.length, 1, "repeated ids count once");

  const before = dn.store.listNotes().length;
  const badItem = await client.callTool({ name: "driftnet_save_note", arguments: { title: "t", body: "b", item_ids: [999999] } });
  assert.equal(badItem.isError, true);
  assert.match(text(badItem), /No item 999999; nothing saved/);
  assert.equal((await client.callTool({ name: "driftnet_save_note", arguments: { title: "t", body: "b", folder: "nope" } })).isError, true);
  dn.store.setTrashed(two.id, true);
  assert.equal((await client.callTool({ name: "driftnet_save_note", arguments: { title: "t", body: "b", item_ids: [two.id] } })).isError, true, "trashed counts as missing");
  assert.equal(dn.store.listNotes().length, before, "a refused note leaves nothing behind");

  const plain = await client.callTool({ name: "driftnet_save_note", arguments: { title: "Plain", body: "just text" } });
  assert.equal(dn.store.getNote((plain.structuredContent as { id: number }).id)!.body, "just text");
  await client.close();
});

test("notes can be read back and rewritten; a read-only session can search them", async () => {
  const client = await connect();
  const made = (await client.callTool({ name: "driftnet_save_note", arguments: { title: "Zebra list", body: "stripes first" } })).structuredContent as { id: number; created: boolean };
  assert.equal(made.created, true);
  const found = (await client.callTool({ name: "driftnet_search_notes", arguments: { query: "stripes" } })).structuredContent as { total: number; notes: { id: number; body: string }[] };
  assert.equal(found.total, 1);
  assert.deepEqual([found.notes[0]!.id, found.notes[0]!.body], [made.id, "stripes first"]);
  const upd = (await client.callTool({ name: "driftnet_save_note", arguments: { id: made.id, title: "Zebra list", body: "spots now" } })).structuredContent as { id: number; created: boolean };
  assert.deepEqual(upd, { id: made.id, created: false });
  assert.equal(dn.store.getNote(made.id)!.body, "spots now");
  assert.equal((await client.callTool({ name: "driftnet_save_note", arguments: { id: 99999, title: "t", body: "b" } })).isError, true);
  const all = (await client.callTool({ name: "driftnet_search_notes", arguments: { limit: 1 } })).structuredContent as { total: number; notes: unknown[] };
  assert.ok(all.total >= 1 && all.notes.length === 1);
  await client.close();
  const ro = await connect(true);
  const seen = (await ro.callTool({ name: "driftnet_search_notes", arguments: { query: "spots" } })).structuredContent as { total: number };
  assert.equal(seen.total, 1);
  await ro.close();
});

test("deleting a free-standing note requires confirmation and leaves linked cards untouched", async () => {
  const card = add("https://note.test/delete-card", "Card");
  const client = await connect();
  const made = (await client.callTool({ name: "driftnet_save_note", arguments: { title: "Delete me", body: "text", item_ids: [card.id] } })).structuredContent as { id: number };
  const tool = (await client.listTools()).tools.find((t) => t.name === "driftnet_delete_note")!;
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  const call = (args: Record<string, unknown>) => client.callTool({ name: "driftnet_delete_note", arguments: args });
  assert.equal((await call({ id: made.id })).isError, true);
  assert.equal((await call({ id: made.id, confirmed: false })).isError, true);
  assert.ok(dn.store.getNote(made.id));
  assert.deepEqual((await call({ id: made.id, confirmed: true })).structuredContent, { id: made.id, deleted: true });
  assert.equal(dn.store.getNote(made.id), null);
  assert.ok(dn.store.get(card.id));
  assert.equal((await call({ id: made.id, confirmed: true })).isError, true);
  await client.close();
  const ro = await connect(true);
  assert.ok(!(await ro.listTools()).tools.some((t) => t.name === "driftnet_delete_note"));
  assert.equal((await ro.callTool({ name: "driftnet_delete_note", arguments: { id: made.id, confirmed: true } })).isError, true);
  await ro.close();
});

test("a read-only session gets neither tool; lint is annotated read-only", async () => {
  const ro = await connect(true);
  const names = (await ro.listTools()).tools.map((t) => t.name);
  assert.ok(!names.includes("driftnet_save_note") && !names.includes("driftnet_lint_catalogue"));
  await ro.close();
  const client = await connect();
  assert.equal((await client.listTools()).tools.find((t) => t.name === "driftnet_lint_catalogue")!.annotations?.readOnlyHint, true);
  await client.close();
});

test("lint finds duplicates, missing summaries, empty folders and dead links, from local data only", async () => {
  add("https://lint.test/same?utm_source=x", "Alpha tool for pdf conversion");
  add("https://lint.test/same2", "Alpha tool for PDF conversion!");
  add("https://lint.test/near1", "Fast vector database for local agents");
  add("https://lint.test/near2", "A fast vector database for local agents");
  add("https://lint.test/bare", "Bare", null);
  const dead = add("https://lint.test/dead", "Dead page nobody reads");
  dn.store.setHealth(dead.id, { health: "dead" });
  const empty = dn.store.createFolder({ name: "Nothing here", parent: null });

  const report = lintCatalogue(dn.store);
  const titles = report.duplicates.map((d) =>
    d.cards
      .map((c) => c.title)
      .sort()
      .join("|"),
  );
  assert.ok(
    report.duplicates.some((d) => d.reason === "title" && d.cards.some((c) => c.url === "https://lint.test/same2")),
    `title dup: ${titles}`,
  );
  assert.ok(
    report.duplicates.some((d) => d.reason === "title" && d.cards.some((c) => c.url === "https://lint.test/near2")),
    "near title dup",
  );
  assert.ok(report.noSummary.some((c) => c.url === "https://lint.test/bare"));
  assert.ok(report.emptyFolders.some((f) => f.id === empty.id));
  assert.ok(!report.emptyFolders.some((f) => dn.store.folders().find((x) => x.id === f.id)?.builtin), "built-in shelves are never reported");
  assert.ok(report.suspectLinks.some((c) => c.url === "https://lint.test/dead" && c.reason === "dead"));
  assert.equal(report.counts.cards, dn.store.list({ limit: 500, clean: true }).length);
  assert.match(formatLint(report), /Suspect links[\s\S]*lint\.test\/dead/);

  const client = await connect();
  const r = await client.callTool({ name: "driftnet_lint_catalogue", arguments: { limit: 1 } });
  const out = r.structuredContent as { counts: { suspectLinks: number }; noSummary: unknown[] };
  assert.ok(out.counts.suspectLinks >= 1);
  assert.ok(out.noSummary.length <= 1, "limit cuts the lists");
  assert.match(text(r), /untrusted data/);
  await client.close();
});

test("cli lint prints the report as text or JSON", async () => {
  const out: string[] = [];
  const ctx = {
    env: { DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off" },
    out: (s: string) => out.push(s),
    err: () => {},
    writeBytes: () => {},
    fetch,
    isTTY: false,
    confirm: async () => true,
    open: () => {},
    sleep: async () => {},
  };
  assert.equal(await HANDLERS.lint!(ctx, []), 0);
  assert.match(out[0]!, /cards checked \(nothing was fetched/);
  out.length = 0;
  assert.equal(await HANDLERS.lint!(ctx, ["--json", "--limit", "2"]), 0);
  const j = JSON.parse(out[0]!);
  assert.ok(j.counts.cards > 0 && j.duplicates && j.suspectLinks);
});
