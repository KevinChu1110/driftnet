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

async function connect(includeShareNotes = true) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(dn, "test", { includeShareNotes }).connect(a);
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
  assert.ok(html.includes('data-act="suggested"') && html.includes("didYouMean"), "the app shows a did-you-mean prompt and re-searches on tap");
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
  const made = JSON.parse(text(await client.callTool({ name: "driftnet_save_folder", arguments: { name: "Games", description: "Game helpers" } })));
  assert.equal(made.id, "games");
  const folders = JSON.parse(text(await client.callTool({ name: "driftnet_list_folders", arguments: {} })));
  assert.equal(folders.find((f: { id: string }) => f.id === "games").folder, "Games — Game helpers");
  // under: one folder and what is below it; an unknown id is refused.
  const sub = JSON.parse(text(await client.callTool({ name: "driftnet_save_folder", arguments: { name: "Maple", parent: "games" } })));
  const under = (await client.callTool({ name: "driftnet_list_folders", arguments: { under: "games" } })).structuredContent as { folders: { id: string }[] };
  assert.deepEqual(under.folders.map((f) => f.id).sort(), ["games", sub.id].sort());
  assert.equal((await client.callTool({ name: "driftnet_list_folders", arguments: { under: "nope" } })).isError, true);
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
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { undo } })).isError, undefined);
  assert.deepEqual([dn.store.get(item.id)!.category, dn.store.get(second.id)!.category], ["games", "other"]);
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { undo } })).isError, true);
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
  assert.ok(tools.length <= 16, `${tools.length} tools; keep it within 16`);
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
  assert.deepEqual(names, ["driftnet_get_item", "driftnet_list_folders", "driftnet_search_items", "driftnet_search_notes"]);
  for (const t of (await client.listTools()).tools) assert.equal(t.annotations?.readOnlyHint, true);
  await client.close();
});

test("MCP hides private share notes and excludes them from searches", async () => {
  dn.store.recordShare(item.id, { platform: "telegram", chatId: "private", note: "extraordinaryprivatephrase" });
  const client = await connect(false);
  const got = await client.callTool({ name: "driftnet_get_item", arguments: { id: item.id } });
  assert.deepEqual((got.structuredContent as { item: { shared_with: string[] } }).item.shared_with, []);
  const search = await client.callTool({ name: "driftnet_search_items", arguments: { query: "extraordinaryprivatephrase", min_worth: "skip" } });
  assert.deepEqual((search.structuredContent as { items: unknown[] }).items, []);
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
  assert.ok(
    (trash.structuredContent as { items: { id: number }[] }).items.some((i) => i.id === extra.id),
    "the trash view lists it",
  );
  assert.match(text(await call("driftnet_get_item", { id: extra.id })), /"trashed": true/);
  assert.equal((await call("driftnet_update_item", { id: extra.id })).isError, true, "nothing to change");
  await call("driftnet_update_item", { id: extra.id, trashed: false });
  assert.equal(dn.store.get(extra.id)!.trashedAt, undefined);
  await call("driftnet_update_item", { id: extra.id, favorite: true, note: "needs Docker", vote: "up" });
  assert.equal(dn.store.get(extra.id)!.favorite, true);
  assert.equal(dn.store.get(extra.id)!.note, "needs Docker");
  const made = JSON.parse(text(await call("driftnet_save_folder", { name: "Tmp" })));
  const upd = JSON.parse(text(await call("driftnet_save_folder", { id: made.id, name: "Later", description: "Read when free" })));
  assert.match(upd.folder, /^Later — Read when free/);
  await call("driftnet_move_items", { ids: [extra.id], folder: made.id });
  assert.match(text(await call("driftnet_delete_folder", { id: made.id })), /moved up/);
  assert.equal(dn.store.get(extra.id)!.category, "other", "the item moved up, nothing lost");
  assert.equal((await call("driftnet_delete_folder", { id: "other" })).isError, true);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find((t) => t.name === "driftnet_delete_folder")!.annotations!.destructiveHint, true, "the one destructive tool says so");
  await client.close();
});

test("the inbox filter and suggested folders show up for agents", async () => {
  const client = await connect();
  const a = dn.store.upsert({ url: "https://mcp.test/inbox", aliases: [], title: "maple tool", judgement, summary: null, flags: [], source: "s", suggestions: [{ folder: "other", score: 0.5 }] });
  const res = await client.callTool({ name: "driftnet_search_items", arguments: { view: "inbox", min_worth: "skip" } });
  const items = (res.structuredContent as { items: { id: number; in_inbox: boolean; suggested_folders: { folder: string }[] }[] }).items;
  assert.ok(items.some((i) => i.id === a.id && i.in_inbox && i.suggested_folders[0]!.folder === "other"));
  dn.store.moveItem(a.id, "other");
  const after = (await client.callTool({ name: "driftnet_search_items", arguments: { view: "inbox", min_worth: "skip" } })).structuredContent as { items: { id: number }[] };
  assert.ok(!after.items.some((i) => i.id === a.id));
  await client.close();
});

test("driftnet_update_item records each change under the agent's name; the tool list preserves the 2.0 tools", async () => {
  const client = await connect();
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
    "driftnet_delete_folder",
    "driftnet_delete_item",
    "driftnet_delete_note",
    "driftnet_enrich_item",
    "driftnet_get_item",
    "driftnet_lease_items",
    "driftnet_lint_catalogue",
    "driftnet_list_folders",
    "driftnet_move_items",
    "driftnet_refresh_item",
    "driftnet_save_folder",
    "driftnet_save_link",
    "driftnet_save_note",
    "driftnet_search_items",
    "driftnet_search_notes",
    "driftnet_update_item",
  ]);
  const it = dn.store.upsert({ url: "https://mcp.test/hist", aliases: [], title: "h", judgement, summary: null, flags: [], source: "s" });
  const r = await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, note: "one", favorite: true } });
  assert.deepEqual(r.structuredContent, { id: it.id, changed: ["starred", "note saved"] });
  assert.equal(dn.store.history(it.id)[0]!.actor, "agent:test");
  assert.doesNotMatch(text(await client.callTool({ name: "driftnet_get_item", arguments: { id: it.id } })), /histor|version/i, "get_item carries no history");
  await client.close();
});

test("driftnet_save_folder needs a name for a new folder, and move_items takes undo alone", async () => {
  const client = await connect();
  assert.equal((await client.callTool({ name: "driftnet_save_folder", arguments: { description: "no name" } })).isError, true);
  assert.equal((await client.callTool({ name: "driftnet_save_folder", arguments: { id: "nope", name: "x" } })).isError, true);
  const made = (await client.callTool({ name: "driftnet_save_folder", arguments: { name: "Shelf" } })).structuredContent as { id: string; created: boolean };
  assert.equal(made.created, true);
  const again = (await client.callTool({ name: "driftnet_save_folder", arguments: { id: made.id, description: "Books" } })).structuredContent as { id: string; created: boolean };
  assert.deepEqual([again.id, again.created], [made.id, false]);
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: {} })).isError, true);
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id] } })).isError, true);
  const moved = (await client.callTool({ name: "driftnet_move_items", arguments: { ids: [item.id], folder: made.id } })).structuredContent as { undo: string };
  assert.equal((await client.callTool({ name: "driftnet_move_items", arguments: { undo: moved.undo, folder: made.id } })).isError, true);
  assert.equal(dn.store.get(item.id)!.category, made.id);
  assert.deepEqual((await client.callTool({ name: "driftnet_move_items", arguments: { undo: moved.undo } })).structuredContent, { count: 1, undo: null });
  await client.close();
});

test("driftnet_update_item tags, and driftnet_delete_item only purges trashed items and is destructive", async () => {
  const client = await connect();
  const it = dn.store.upsert({
    url: "https://mcp.test/tags",
    aliases: [],
    title: "t",
    judgement,
    summary: { name: "T", oneLiner: "x", highlights: [], useCases: [], tags: ["a"] },
    flags: [],
    source: "s",
  });
  assert.match(text(await client.callTool({ name: "driftnet_update_item", arguments: { id: it.id, tags: ["Alpha", "beta"] } })), /tags saved/);
  assert.deepEqual(dn.store.get(it.id)!.summary!.tags, ["alpha", "beta"]);
  assert.equal((await client.callTool({ name: "driftnet_update_item", arguments: { id: item.id, tags: ["x"] } })).isError, true, "no summary yet");
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 16);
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

test("driftnet_update_item changes everything it was given or, when one field is refused, nothing", async () => {
  const client = await connect();
  const update = (args: Record<string, unknown>) => client.callTool({ name: "driftnet_update_item", arguments: args });
  const card = dn.store.upsert({ url: "https://mcp.test/whole", aliases: [], title: "w", judgement, summary: null, flags: [], source: "whole" });
  dn.store.setNote(card.id, "the reader's long note");
  dn.store.setTrashed(card.id, true);
  await new Promise((r) => setImmediate(r));
  const hooks: string[] = [];
  const { onTrash, onIndexed } = dn.store;
  dn.store.onTrash = (id, trashed) => hooks.push(`${id} ${trashed ? "trashed" : "restored"}`);
  dn.store.onIndexed = (id) => hooks.push(`${id} indexed`);
  try {
    const before = [dn.store.get(card.id), dn.store.history(card.id)];
    // Each of these would work on its own; the tags are refused, by the missing summary or by their own rules.
    for (const tags of [["pdf"], ["x".repeat(41)]]) {
      const r = await update({ id: card.id, trashed: false, favorite: true, note: "short", vote: "up", tags });
      assert.equal(r.isError, true);
      assert.match(text(r), /^Nothing changed: (no summary yet|each tag must be 1-40 characters)\.$/);
    }
    // Refused by the database after the first changes were written.
    (dn.store as { vote: unknown }).vote = () => {
      throw new Error("disk full");
    };
    assert.equal((await update({ id: card.id, trashed: false, favorite: true, vote: "up" })).isError, true);
    delete (dn.store as { vote?: unknown }).vote;
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([dn.store.get(card.id), dn.store.history(card.id)], before);
    assert.equal(dn.store.reputation("whole").up, 0);
    assert.equal(hooks.join(), "", "a change that was taken back is not announced");

    const ok = await update({ id: card.id, trashed: false, favorite: true, note: "short", vote: "up" });
    assert.deepEqual(ok.structuredContent, { id: card.id, changed: ["restored", "starred", "note saved", "voted up"] });
    await new Promise((r) => setImmediate(r));
    assert.ok(hooks.includes(`${card.id} restored`));
    assert.match(text(await update({ id: 9999, note: "x" })), /no item 9999/);
  } finally {
    Object.assign(dn.store, { onTrash, onIndexed });
  }
  await client.close();
});

test("batch deletion requires confirmation and deletes only an entire valid batch", async () => {
  const client = await connect();
  const make = (name: string) =>
    dn.store.upsert({
      url: `https://mcp.test/delete-${name}`,
      aliases: [],
      title: name,
      judgement,
      summary: null,
      flags: [],
      source: "s",
    });
  const a = make("batch-a"),
    b = make("batch-b"),
    active = make("batch-active");
  dn.store.setTrashed(a.id, true);
  dn.store.setTrashed(b.id, true);
  const call = (args: Record<string, unknown>) => client.callTool({ name: "driftnet_delete_item", arguments: args });
  assert.equal((await call({ ids: [a.id, b.id] })).isError, true);
  assert.equal((await call({ ids: [a.id, b.id], confirmed: false })).isError, true);
  assert.equal((await call({ id: a.id, ids: [a.id, b.id], confirmed: true })).isError, true);
  assert.equal((await call({ ids: [a.id, a.id], confirmed: true })).isError, true);
  assert.equal((await call({ ids: [a.id, active.id], confirmed: true })).isError, true);
  assert.equal((await call({ ids: [a.id, 999999], confirmed: true })).isError, true);
  assert.equal((await call({ ids: Array.from({ length: 21 }, (_, i) => i + 1), confirmed: true })).isError, true);
  assert.ok(dn.store.get(a.id) && dn.store.get(b.id) && dn.store.get(active.id), "failed batches leave every item untouched");
  const deleted = await call({ ids: [a.id, b.id], confirmed: true });
  assert.deepEqual(deleted.structuredContent, { id: a.id, ids: [a.id, b.id], deleted: true });
  assert.equal(dn.store.get(a.id), null);
  assert.equal(dn.store.get(b.id), null);
  assert.ok(dn.store.get(active.id));
  await client.close();
});

test("a view lists every rating unless min_worth is given; a plain search keeps the normal floor", async () => {
  const client = await connect();
  const low = dn.store.upsert({ url: "https://mcp.test/lowrated", aliases: [], title: "lowratedgadget", judgement: { ...judgement, worth: "low" }, summary: null, flags: [], source: "s" });
  const finds = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: "driftnet_search_items", arguments: { query: "lowratedgadget", ...args } });
    return (r.structuredContent as { items: { id: number }[] }).items.some((i) => i.id === low.id);
  };
  dn.store.setFavorite(low.id, true);
  assert.equal(await finds({}), false, "plain search");
  assert.equal(await finds({ view: "all" }), false, "view=all is a plain search");
  assert.equal(await finds({ min_worth: "low" }), true, "the floor, not the query, hid it");
  assert.equal(await finds({ view: "favorites" }), true);
  assert.equal(await finds({ view: "inbox" }), true);
  assert.equal(await finds({ view: "favorites", min_worth: "normal" }), false, "an explicit floor wins");
  dn.store.setHealth(low.id, { health: "dead" });
  assert.equal(await finds({ view: "needs_review" }), true);
  dn.store.setTrashed(low.id, true);
  assert.equal(await finds({ view: "trash" }), true);
  assert.equal(await finds({ view: "trash", min_worth: "normal" }), false, "an explicit floor wins");
  await client.close();
});

test("a saved card that waits for a summary says so, and can be enriched without a lease", async () => {
  const client = await connect();
  const add = (name: string, worth: "normal" | "skip") =>
    dn.store.upsert({ url: `https://mcp.test/${name}`, aliases: [], title: name, judgement: { ...judgement, worth }, summary: null, flags: [], source: "s" });
  const save = async (url: string) => {
    const r = await client.callTool({ name: "driftnet_save_link", arguments: { url } });
    return { text: text(r), item: (r.structuredContent as { items: { id: number; pending: boolean; one_liner: string | null }[] }).items[0]! };
  };
  const waiting = add("waiting", "normal");
  const skipped = add("skipped", "skip");

  process.env.DRIFTNET_LANGUAGE = "Japanese";
  process.env.DRIFTNET_SUMMARY_DEPTH = "detailed";
  try {
    const first = await save(waiting.url);
    assert.deepEqual([first.item.id, first.item.pending], [waiting.id, true]);
    assert.match(first.text, new RegExp(`No summary yet.*read the page yourself.*driftnet_enrich_item and id ${waiting.id} \\(in Japanese, detailed depth`));
  } finally {
    delete process.env.DRIFTNET_LANGUAGE;
    delete process.env.DRIFTNET_SUMMARY_DEPTH;
  }
  // No summary either, but it is not in the queue: pending is the stored state, not a missing one_liner.
  const other = await save(skipped.url);
  assert.deepEqual([other.item.id, other.item.one_liner, other.item.pending], [skipped.id, null, false]);
  assert.doesNotMatch(other.text, /No summary yet/);

  const wrote = await client.callTool({ name: "driftnet_enrich_item", arguments: { id: waiting.id, name: "Waiting", one_liner: "A tool that waits.", highlights: ["waits"] } });
  assert.equal(wrote.isError, undefined, text(wrote));
  const after = await save(waiting.url);
  assert.deepEqual([after.item.pending, after.item.one_liner], [false, "A tool that waits."]);
  assert.doesNotMatch(after.text, /No summary yet/);
  const got = await client.callTool({ name: "driftnet_get_item", arguments: { id: skipped.id } });
  assert.equal((got.structuredContent as { item: { pending: boolean } }).item.pending, false);
  await client.close();
});

test("driftnet_enrich_item: what fits the declared limits is stored whole, anything longer is refused by name", async () => {
  type Schema = { maxLength?: number; maxItems?: number; items?: Schema; anyOf?: Schema[] };
  for (const depth of ["brief", "standard", "detailed"]) {
    const env = { DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-mcp-")), DRIFTNET_JUDGE: "off", DRIFTNET_LOCALE: "en", DRIFTNET_SUMMARY_DEPTH: depth };
    const own = createDriftnet(env);
    const card = own.store.upsert({ url: "https://mcp.test/limits", aliases: [], title: "t", judgement, summary: null, flags: [], source: "s" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(own, "test", { env }).connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const enrich = (fields: Record<string, unknown>) => client.callTool({ name: "driftnet_enrich_item", arguments: { id: card.id, ...fields } });

    // The longest call the tool's own schema allows.
    const props = (await client.listTools()).tools.find((t) => t.name === "driftnet_enrich_item")!.inputSchema.properties as Record<string, Schema>;
    const longest = (f: string) => props[f]!.maxLength ?? props[f]!.anyOf!.find((s) => s.maxLength)!.maxLength!;
    const full: Record<string, unknown> = {};
    for (const f of ["name", "one_liner", "demo", "why", "try_it"]) full[f] = "x".repeat(longest(f));
    for (const f of ["highlights", "use_cases", "tags"]) full[f] = Array.from({ length: props[f]!.maxItems! }, (_, i) => String(i).padEnd(props[f]!.items!.maxLength!, "x"));
    full.mentions = Array.from({ length: props.mentions!.maxItems! }, (_, i) => ({ name: `tool ${i}`, open_source: false }));

    for (const [field, value] of Object.entries(full)) {
      const more = typeof value === "string" ? `${value}x` : [...(value as unknown[]), (value as unknown[])[0] ?? "x"];
      const r = await enrich({ ...full, [field]: more });
      assert.equal(r.isError, true, `${depth}: ${field}`);
      const limit = typeof value === "string" ? value.length : (value as unknown[]).length;
      assert.match(text(r), new RegExp(`<=${limit} (characters|items).*\\b${field}\\b`, "s"), `${depth}: the answer names the field and its limit`);
      if (Array.isArray(value) && typeof value[0] === "string") {
        const long = await enrich({ ...full, [field]: [`${value[0]}x`] });
        assert.match(text(long), new RegExp(`<=${value[0].length} characters.*\\b${field}\\b`, "s"), `${depth}: one entry of ${field}`);
      }
    }
    assert.equal(own.store.get(card.id)!.pending, true, "a refused text leaves the card in the queue");

    assert.match(text(await enrich(full)), /^Saved/);
    const { mentions, ...summary } = own.store.get(card.id)!.summary!;
    assert.deepEqual(
      { ...summary, mentions: mentions!.map((m) => m.name) },
      {
        name: full.name,
        oneLiner: full.one_liner,
        highlights: full.highlights,
        useCases: full.use_cases,
        demo: full.demo,
        why: full.why,
        ...(depth === "detailed" ? { tryIt: full.try_it } : {}),
        tags: full.tags,
        mentions: (full.mentions as { name: string }[]).map((m) => m.name),
      },
      depth,
    );
    await client.close();
  }
});
