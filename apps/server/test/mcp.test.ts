import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDriftnet } from "@driftnet/core";
import { createMcpServer } from "../src/mcp.ts";

const dn = createDriftnet({ DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-mcp-")), DRIFTNET_JUDGE: "off", DRIFTNET_LOCALE: "en" });
const judgement = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
const item = dn.store.upsert({ url: "https://mcp.test/a", aliases: [], title: "a", judgement, summary: null, flags: [], source: "s" });

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(dn, "test").connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  return client;
}
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

test("MCP App UI (SEP-1865): resource is served with mcp-app MIME and tools point to it", async () => {
  const client = await connect();
  const { resources } = await client.listResources();
  const ui = resources.find((r) => r.uri === "ui://driftnet/cards.html");
  assert.ok(ui, "ui://driftnet/cards.html resource is listed");
  assert.equal(ui!.mimeType, "text/html;profile=mcp-app");

  const read = await client.readResource({ uri: "ui://driftnet/cards.html" });
  const html = (read.contents[0] as { text?: string; mimeType?: string })?.text ?? "";
  assert.equal((read.contents[0] as { mimeType?: string })?.mimeType, "text/html;profile=mcp-app");
  assert.ok(html.includes("ui/initialize") && html.includes("ui/notifications/tool-result"));
  assert.ok(html.length < 10 * 1024 * 1024, "within 10 MiB limit");
  assert.ok(!/\son[a-z]+\s*=/i.test(html.replace(/<script>[\s\S]*?<\/script>/g, "")), "no inline event handlers");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "has inline script");
  assert.doesNotThrow(() => new Function(script!), "inline script parses cleanly");

  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const searchMeta = byName.get("driftnet_search_items")?._meta as Record<string, any>;
  assert.equal(searchMeta?.ui?.resourceUri, "ui://driftnet/cards.html");
  assert.equal(searchMeta?.["ui/resourceUri"], "ui://driftnet/cards.html");
  assert.deepEqual(searchMeta?.["com.google.antigravity/ui"]?.entrypoints, [
    { type: "aux_pane", title: "driftnet" },
    { type: "global", title: "driftnet" },
  ]);
  for (const name of ["driftnet_get_item", "driftnet_save_link"]) {
    const meta = byName.get(name)?._meta as Record<string, any>;
    assert.equal(meta?.ui?.resourceUri, "ui://driftnet/cards.html", `${name} points to MCP App UI`);
  }
  await client.close();
});

test("agents can read the folder tree, add a folder and file an item into it", async () => {
  const client = await connect();
  const made = JSON.parse(text(await client.callTool({ name: "driftnet_create_folder", arguments: { name: "Games", description: "Game helpers" } })));
  assert.equal(made.id, "games");
  const folders = JSON.parse(text(await client.callTool({ name: "driftnet_list_folders", arguments: {} })));
  assert.equal(folders.find((f: { id: string }) => f.id === "games").folder, "Games — Game helpers");
  const moved = await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id], folder: "games" } });
  assert.match(text(moved), /Moved/);
  assert.equal(dn.store.get(item.id)!.category, "games");
  const bad = await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id], folder: "nope" } });
  assert.equal(bad.isError, true);
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { ids: [999], folder: "games" } })).isError, true);
  // Several at once, all or nothing.
  const second = dn.store.upsert({ url: "https://mcp.test/b", aliases: [], title: "b", judgement, summary: null, flags: [], source: "s" });
  const many = await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id, second.id], folder: "other" } });
  assert.match(text(many), /Moved 2 items/);
  assert.equal(dn.store.get(second.id)!.category, "other");
  // The batch can be reverted with the id it returned, once.
  const undo = (many.structuredContent as { undo: string }).undo;
  assert.match(text(many), new RegExp(undo));
  assert.equal((await client.callTool({ name: "driftnet_undo_move", arguments: { undo } })).isError, undefined);
  assert.deepEqual([dn.store.get(item.id)!.category, dn.store.get(second.id)!.category], ["games", "other"]);
  assert.equal((await client.callTool({ name: "driftnet_undo_move", arguments: { undo } })).isError, true);
  await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id, second.id], folder: "other" } });
  const listed = JSON.parse(text(await client.callTool({ name: "driftnet_list_folders", arguments: {} })));
  assert.equal(listed.find((f: { id: string }) => f.id === "other").uses, 2);
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id, 999], folder: "games" } })).isError, true);
  assert.equal(dn.store.get(item.id)!.category, "other", "a bad id moves nothing");
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { folder: "games" } })).isError, true);
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { ids: [], folder: "games" } })).isError, true);
  await client.close();
});

test("every tool explains itself: descriptions, a description on every parameter, annotations", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.ok(tools.length <= 17, `${tools.length} tools; keep it within 17`);
  for (const t of tools) assert.match(t.name, /^driftnet_[a-z]+(_[a-z_]+)?$/, `${t.name}: verb_noun (or a single verb)`);
  for (const t of tools) {
    assert.ok((t.description ?? "").length > 150, `${t.name}: description too thin`);
    assert.ok(t.annotations && t.annotations.readOnlyHint !== undefined && t.annotations.destructiveHint !== undefined, `${t.name}: annotations`);
    for (const [name, prop] of Object.entries((t.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) {
      assert.ok(prop.description, `${t.name}.${name} has no description`);
    }
  }
  // Read tools answer with structured content that matches their output schema.
  const search = await client.callTool({ name: "driftnet_search_items", arguments: { min_worth: "skip" } });
  assert.ok(Array.isArray((search.structuredContent as { items: unknown[] }).items));
  const got = await client.callTool({ name: "driftnet_get_item", arguments: { id: item.id } });
  assert.match((got.content as { text: string }[])[0]!.text, /"shared_with"/);
  assert.equal((await client.callTool({ name: "driftnet_get_item", arguments: { id: 9999 } })).isError, true);
  await client.close();
});

test("a folder added after the session started is accepted; an unknown one lists the valid ids", async () => {
  const client = await connect();
  dn.store.createFolder({ name: "Late", parent: null });
  const ok = await client.callTool({ name: "driftnet_search_items", arguments: { folder: "late", min_worth: "skip" } });
  assert.equal(ok.isError, undefined);
  const bad = await client.callTool({ name: "driftnet_search_items", arguments: { folder: "nope" } });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /Valid ids: .*late/);
  dn.store.deleteFolder("late");
  await client.close();
});

test("with only the share key, an agent gets the reading tools", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(dn, "reader", { readOnly: true }).connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["driftnet_get_item", "driftnet_list_folders", "driftnet_search_items"]);
  for (const t of (await client.listTools()).tools) assert.equal(t.annotations?.readOnlyHint, true);
  await client.close();
});

test("items carry a link to their card when the server has a public address", async () => {
  process.env.DRIFTNET_PUBLIC_URL = "https://dn.example/";
  try {
    const client = await connect();
    const r = await client.callTool({ name: "driftnet_search_items", arguments: { min_worth: "skip" } });
    const items = (r.structuredContent as { items: { id: number; page_url: string | null }[] }).items;
    assert.ok(items.length);
    for (const i of items) assert.equal(i.page_url, `https://dn.example/#item-${i.id}`);
    await client.close();
  } finally {
    delete process.env.DRIFTNET_PUBLIC_URL;
  }
});

test("agents can trash and restore, star, note, rename and delete folders", async () => {
  const client = await connect();
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const extra = dn.store.upsert({ url: "https://mcp.test/b", aliases: [], title: "b", judgement, summary: null, flags: [], source: "s" });
  assert.match(text(await call("driftnet_update_item", { id: extra.id, trashed: true })), /trash/);
  assert.ok(dn.store.get(extra.id)!.trashedAt);
  assert.match(text(await call("driftnet_update_item", { id: extra.id, trashed: true })), /nothing to change/, "already in the trash");
  const trash = await call("driftnet_search_items", { view: "trash", min_worth: "skip" });
  assert.ok((trash.structuredContent as { items: { id: number }[] }).items.some((i) => i.id === extra.id), "the trash view lists it");
  assert.match(text(await call("driftnet_get_item", { id: extra.id })), /"trashed": true/);
  assert.equal((await call("driftnet_update_item", { id: extra.id })).isError, true, "nothing to change");
  await call("driftnet_update_item", { id: extra.id, trashed: false });
  assert.equal(dn.store.get(extra.id)!.trashedAt, undefined);
  await call("driftnet_update_item", { id: extra.id, favorite: true, note: "needs Docker", vote: "up" });
  assert.equal(dn.store.get(extra.id)!.favorite, true);
  assert.equal(dn.store.get(extra.id)!.note, "needs Docker");
  const made = JSON.parse(text(await call("driftnet_create_folder", { name: "Tmp" })));
  const upd = JSON.parse(text(await call("driftnet_update_folder", { id: made.id, name: "Later", description: "Read when free" })));
  assert.match(upd.folder, /^Later — Read when free/);
  await call("driftnet_move_items", { ids: [extra.id], folder: made.id });
  assert.match(text(await call("driftnet_delete_folder", { id: made.id })), /moved up/);
  assert.equal(dn.store.get(extra.id)!.category, "other", "the item moved up, nothing lost");
  assert.equal((await call("driftnet_delete_folder", { id: "other" })).isError, true);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find((t) => t.name === "driftnet_delete_folder")!.annotations!.destructiveHint, true, "the one destructive tool says so");
  await client.close();
});

test("the inbox filter and suggested folders show up for agents; suggest_folders is read-only and needs a model", async () => {
  const client = await connect();
  const a = dn.store.upsert({ url: "https://mcp.test/inbox", aliases: [], title: "maple tool", judgement, summary: null, flags: [], source: "s", suggestions: [{ folder: "other", score: 0.5 }] });
  const res = await client.callTool({ name: "driftnet_search_items", arguments: { view: "inbox", min_worth: "skip" } });
  const items = (res.structuredContent as { items: { id: number; in_inbox: boolean; suggested_folders: { folder: string }[] }[] }).items;
  assert.ok(items.some((i) => i.id === a.id && i.in_inbox && i.suggested_folders[0]!.folder === "other"));
  dn.store.moveItem(a.id, "other");
  const after = (await client.callTool({ name: "driftnet_search_items", arguments: { view: "inbox", min_worth: "skip" } })).structuredContent as { items: { id: number }[] };
  assert.ok(!after.items.some((i) => i.id === a.id));
  const tool = (await client.listTools()).tools.find((t) => t.name === "driftnet_suggest_folders")!;
  assert.equal(tool.annotations!.readOnlyHint, true);
  const r = await client.callTool({ name: "driftnet_suggest_folders", arguments: {} });
  assert.equal(r.isError, true);
  assert.match(text(r), /AI model/);
  await client.close();
});

test("driftnet_update_item can put an earlier version back, alone, and the tool list stays at 17", async () => {
  const client = await connect();
  assert.equal((await client.listTools()).tools.length, 17);
  const it = dn.store.upsert({ url: "https://mcp.test/hist", aliases: [], title: "h", judgement, summary: null, flags: [], source: "s" });
  await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, note: "one" } });
  await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, note: "two" } });
  const h = dn.store.history(it.id);
  assert.equal(h[0]!.actor, "agent:test");
  assert.doesNotMatch(text(await client.callTool({ name: "driftnet_get_item", arguments: { id: it.id } })), /histor|version/i, "get_item carries no history");
  const mixed = await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, note: "x", restore_version: h[0]!.v } });
  assert.equal(mixed.isError, true);
  const wrong = await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, restore_version: 99999 } });
  assert.equal(wrong.isError, true);
  assert.match(text(wrong), new RegExp(`Versions: ${h[0]!.v} \\(note`));
  const ok = await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, restore_version: h[0]!.v } });
  assert.equal(ok.isError, undefined);
  assert.equal(dn.store.get(it.id)!.note, "one");
  await client.close();
});

test("driftnet_update_item tags, and driftnet_delete_item only purges trashed items and is destructive", async () => {
  const client = await connect();
  const it = dn.store.upsert({ url: "https://mcp.test/tags", aliases: [], title: "t", judgement, summary: { name: "T", oneLiner: "x", highlights: [], useCases: [], tags: ["a"] }, flags: [], source: "s" });
  assert.match(text(await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, tags: ["Alpha", "beta"] } })), /tags saved/);
  assert.deepEqual(dn.store.get(it.id)!.summary!.tags, ["alpha", "beta"]);
  assert.equal((await client.callTool({ name: "driftnet_update_item", arguments: { id: item.id, tags: ["x"] } })).isError, true, "no summary yet");
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 17);
  const del = tools.find((t) => t.name === "driftnet_delete_item")!;
  assert.deepEqual(del.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  const refused = await client.callTool({ name: "driftnet_delete_item", arguments: { id: it.id } });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /trash first/);
  assert.ok(dn.store.get(it.id));
  await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, trashed: true } });
  assert.match(text(await client.callTool({ name: "driftnet_delete_item", arguments: { id: it.id } })), /deleted permanently/);
  assert.equal(dn.store.get(it.id), null);
  assert.equal((await client.callTool({ name: "driftnet_delete_item", arguments: { id: it.id } })).isError, true);
  await client.close();
  // A read-only session never sees it.
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(dn, "ro", { readOnly: true }).connect(a);
  const ro = new Client({ name: "t", version: "0" });
  await ro.connect(b);
  assert.ok(!(await ro.listTools()).tools.some((t) => t.name === "driftnet_delete_item"));
  await ro.close();
});
