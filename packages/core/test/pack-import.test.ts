import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPack, categoryLabel, importFolder, parseImport, planImport, runPackImport, Store, type Locale, type Summary } from "../src/index.ts";
import { DEFAULT_CATEGORIES } from "../src/categories.ts";

const catalogue = () => {
  const store = new Store(":memory:");
  store.seedFolders(DEFAULT_CATEGORIES);
  return store;
};
const summary = (name: string, extra: Partial<Summary> = {}): Summary => ({ name, oneLiner: `${name} does things`, highlights: ["fast"], useCases: [], tags: ["t"], ...extra });
/** A card the model filed into `folder`: not placed by hand. */
const card = (store: Store, url: string, folder: string, extra: Partial<Summary> = {}) => {
  const name = url.split("/").at(-1)!;
  const judgement = { isAiTool: 1, category: folder, kind: "repo" as const, worth: "normal" as const, engine: "llm", confidence: 1 };
  return store.upsert({ url, aliases: [], title: name, judgement, summary: summary(name, extra), flags: [], source: "x" });
};
const exported = (store: Store, folder: string, locale: Locale = "en", name?: string) =>
  JSON.stringify(buildPack(store, folder, { label: (id) => store.folders().find((f) => f.id === id)?.name ?? categoryLabel(id, locale), ...(name ? { name } : {}) }));
const imported = (store: Store, text: string) => {
  const p = runPackImport(store, parseImport(text).pack!, { total: 0, done: 0, added: 0, already: 0, failed: 0, errors: [] });
  return [p.added, p.already, p.failed];
};
/** Everything an import could disturb: folders (with counts and uses), and where each card is and was. */
const state = (store: Store) => ({ folders: store.folders(), cards: store.list({ limit: 50 }).map((i) => ({ ...i, history: store.history(i.id) })) });

test("a pack made from a built-in folder goes into that folder, whatever language it was named in", () => {
  for (const locale of ["en", "zh-TW", "es"] as const) {
    const from = catalogue();
    const sub = from.createFolder({ name: "Editors", parent: "coding-agent" });
    card(from, "https://github.com/o/alpha", "coding-agent");
    card(from, "https://github.com/o/gamma", sub.id);
    const text = exported(from, "coding-agent", locale);
    assert.equal(JSON.parse(text).name, categoryLabel("coding-agent", locale));

    const to = catalogue();
    const before = to.folders().length;
    assert.deepEqual(imported(to, text), [2, 0, 0]);
    assert.equal(to.findByUrl("https://github.com/o/alpha")!.category, "coding-agent", locale);
    const editors = to.folders().find((f) => f.name === "Editors")!;
    assert.equal(editors.parent, "coding-agent");
    assert.equal(to.findByUrl("https://github.com/o/gamma")!.category, editors.id);
    assert.equal(to.folders().length, before + 1);
    const once = state(to);
    assert.deepEqual(imported(to, text), [0, 2, 0]);
    assert.deepEqual(state(to), once, "a second time changes nothing");
  }
});

test("a pack imported into the catalogue it came from changes nothing", () => {
  const store = catalogue();
  const editors = store.createFolder({ name: "Editors", parent: "coding-agent" });
  const vim = store.createFolder({ name: "Vim", parent: editors.id });
  const tools = store.createFolder({ name: "My tools", description: "mine" });
  for (const [url, folder] of [
    ["https://github.com/o/alpha", "coding-agent"],
    ["https://github.com/o/beta", editors.id],
    ["https://github.com/o/gamma", vim.id],
    ["https://github.com/o/delta", tools.id],
  ] as const)
    card(store, url, folder);
  store.moveItem(card(store, "https://github.com/o/epsilon", "news").id, tools.id);
  const before = state(store);
  for (const [folder, cards, name] of [
    ["coding-agent", 3],
    [editors.id, 2], // a sub-folder: its pack must not make a second Editors at the top
    [tools.id, 2],
    [tools.id, 2, "Tools for friends"],
    ["coding-agent", 3, "Für dich"],
  ] as const) {
    assert.deepEqual(imported(store, exported(store, folder, "en", name)), [0, cards, 0]);
    assert.deepEqual(state(store), before, `${folder} ${name ?? ""}`);
  }
});

test("a pack still files the cards you have but never filed, and its folders come along when it has no cards", () => {
  const from = catalogue();
  const mine = from.createFolder({ name: "Mine", description: "d" });
  from.createFolder({ name: "Sub", parent: mine.id });
  const empty = exported(from, mine.id);
  card(from, "https://github.com/o/alpha", mine.id);
  const to = catalogue();
  const known = card(to, "https://github.com/o/alpha", "news");
  assert.deepEqual(imported(to, exported(from, mine.id)), [0, 1, 0]);
  assert.deepEqual([to.get(known.id)!.category, to.get(known.id)!.placed], ["mine", true]);
  const bare = catalogue();
  assert.deepEqual(imported(bare, empty), [0, 0, 0]);
  assert.deepEqual(
    bare
      .folders()
      .filter((f) => !f.builtin)
      .map((f) => [f.name, f.parent])
      .sort(),
    [
      ["Mine", null],
      ["Sub", "mine"],
    ],
  );
});

test("a bookmark path finds a built-in folder the reader moved under Imported", () => {
  const store = catalogue();
  const top = store.createFolder({ name: "Imported" });
  store.updateFolder("news", { parent: top.id });
  assert.equal(importFolder(store, ["Noticias"]), "news");
  const sub = importFolder(store, ["news", "2024"]);
  assert.equal(store.folders().find((f) => f.id === sub)!.parent, "news");
});

test("a pack lists a card under the link it recommends, and both cards when two recommend the same one", () => {
  const from = catalogue();
  const f = from.createFolder({ name: "Mine" });
  const post = "https://social.example/p/1?token=abc",
    video = "https://video.example/widget-review",
    gadget = "https://github.com/acme/gadget",
    repo = "https://github.com/acme/widget";
  card(from, post, f.id, { primaryUrl: gadget });
  card(from, video, f.id, { primaryUrl: repo });
  card(from, repo, f.id, { primaryUrl: repo });
  card(from, "https://blog.example/widget-too", f.id, { primaryUrl: repo });
  card(from, "https://blog.example/plain", f.id);
  const text = exported(from, f.id);
  assert.ok(!text.includes("social.example"), "where it was found is not passed on");
  const links = (JSON.parse(text).items as { url: string; primary_url?: string }[]).map((i) => [i.url, i.primary_url]).sort();
  assert.deepEqual(links, [
    ["https://blog.example/plain", undefined],
    ["https://blog.example/widget-too", repo],
    [gadget, undefined],
    [repo, undefined],
    [video, repo],
  ]);

  const to = catalogue();
  assert.equal(planImport(to, parseImport(text).entries).entries.length, 5, "the preview counts all five");
  assert.deepEqual(imported(to, text), [5, 0, 0]);
  assert.equal(to.findByUrl(video)!.summary!.primaryUrl, repo);
  assert.equal(to.findByUrl(repo)!.summary!.name, "widget");
  assert.equal("primaryUrl" in to.findByUrl(repo)!.summary!, false);
  for (const store of [to, from]) {
    const before = state(store);
    assert.equal(planImport(store, parseImport(text).entries).entries.length, 0);
    assert.deepEqual(imported(store, text), [0, 5, 0], "again, or where it came from: nothing new");
    assert.deepEqual(state(store), before);
  }
});

test("two cards that recommend one link both arrive when neither is the link's own card, also with the same name", () => {
  const from = catalogue();
  const [a, b, repo] = ["https://a.example/widget", "https://b.example/widget", "https://github.com/acme/widget"];
  card(from, a, "news", { primaryUrl: repo, oneLiner: "a review" });
  card(from, b, "news", { primaryUrl: repo, oneLiner: "a tutorial" });
  const to = catalogue();
  assert.deepEqual(imported(to, exported(from, "news")), [2, 0, 0]);
  assert.deepEqual(imported(from, exported(from, "news")), [0, 2, 0]);
});

test("a pack taken in with 2.1.3 and again from a newer driftnet: the cards that arrived then are not doubled", () => {
  const from = catalogue();
  const [video, post] = ["https://video.example/review", "https://blog.example/gadget"];
  const [repo, gadget] = ["https://github.com/acme/widget", "https://github.com/acme/gadget"];
  card(from, video, "news", { primaryUrl: repo });
  card(from, post, "news", { primaryUrl: gadget });
  card(from, repo, "news");
  const text = exported(from, "news");
  // 2.1.3 listed every card under the link it recommends, and the second one with a link was lost.
  const old = JSON.parse(text) as { items: { url: string; primary_url?: string }[] };
  for (const i of old.items) if (i.primary_url) [i.url, i.primary_url] = [i.primary_url, undefined];
  old.items.sort((x, y) => Number(x.url === repo && (x as { name?: string }).name === "widget") - Number(y.url === repo && (y as { name?: string }).name === "widget"));
  const to = catalogue();
  assert.deepEqual(imported(to, JSON.stringify(old)), [2, 1, 0]);
  assert.deepEqual(imported(to, text), [0, 3, 0]);
  // A card of the reader's own about the same tool is another card.
  const other = catalogue();
  card(other, "https://mine.example/gadget", "news", { primaryUrl: gadget, oneLiner: "in my own words" });
  assert.deepEqual(imported(other, text), [3, 0, 0]);
});

test("a folder whose name has invisible characters (Persian spelling) is the same folder in its own pack", () => {
  const store = catalogue();
  const f = store.createFolder({ name: "\u06a9\u062a\u0627\u0628\u200c\u0647\u0627" });
  card(store, "https://github.com/o/alpha", f.id);
  const before = state(store);
  assert.deepEqual(imported(store, exported(store, f.id)), [0, 1, 0]);
  assert.deepEqual(state(store), before);
});

test("a card saved from an intranet page goes into a pack under the link it recommends", () => {
  const from = catalogue();
  card(from, "https://wiki.internal/widget", "news", { primaryUrl: "https://github.com/acme/widget" });
  const text = exported(from, "news");
  assert.ok(!text.includes("wiki.internal"));
  assert.deepEqual(imported(catalogue(), text), [1, 0, 0]);
});

test("a pack uses a public recommendation instead of leaking a private, credentialled or overlong address", () => {
  const from = catalogue();
  const folder = from.createFolder({ name: "Mine" });
  const links = [
    ["http://wiki/x", "https://github.com/o/wiki"],
    ["http://intranet.corp.example/p/1", "https://github.com/o/intranet"],
    ["https://share.example.net/f?access_token=SECRET123", "https://github.com/o/share"],
    ["https://reader:SECRET789@docs.example.net/page", "https://github.com/o/docs"],
    ["https://cdn.example.net/image?X-API-Key=SECRET321", "https://github.com/o/image"],
    [`https://blog.example.net/${"x".repeat(2100)}`, "https://github.com/o/long"],
  ] as const;
  for (const [own, primaryUrl] of links) card(from, own, folder.id, { name: primaryUrl.split("/").at(-1)!, oneLiner: "A public tool", primaryUrl });

  const text = exported(from, folder.id);
  const pack = JSON.parse(text) as { items: { url: string; primary_url?: string }[] };
  assert.deepEqual(pack.items.map((i) => i.url).sort(), links.map(([, primary]) => primary).sort());
  assert.ok(!text.includes("wiki/x"));
  assert.ok(!text.includes("intranet.corp.example"));
  assert.ok(!text.includes("SECRET123"));
  assert.ok(!text.includes("SECRET789"));
  assert.ok(!text.includes("SECRET321"));
  assert.ok(!text.includes("x".repeat(100)));

  const noAlternative = catalogue();
  const other = noAlternative.createFolder({ name: "Mine" });
  card(noAlternative, "https://share.example.net/f?token=SECRET456", other.id, { name: "Share item", oneLiner: "A private link" });
  assert.throws(() => exported(noAlternative, other.id), /no safe public link to share/);
});

test("importing a pack into its source keeps a card deeper than the pack's eight saved folder names", () => {
  const store = catalogue();
  const root = store.createFolder({ name: "L0" });
  let parent = root.id;
  for (let i = 1; i <= 9; i++) parent = store.createFolder({ name: `L${i}`, parent }).id;
  card(store, "https://github.com/o/deep", parent);
  const text = exported(store, root.id);
  assert.equal(parseImport(text).pack!.pack.items[0]!.folder.length, 8);
  const before = state(store);
  assert.deepEqual(imported(store, text), [0, 1, 0]);
  assert.deepEqual(state(store), before);
});

test("a pack from 2.1.3, with no primary_url, imports as before", () => {
  const to = catalogue();
  const item = { url: "https://github.com/acme/widget", name: "Widget", one_liner: "does things", highlights: [], tags: [], kind: "video", worth: "normal", folder: [] };
  assert.deepEqual(imported(to, JSON.stringify({ driftnet_pack: 1, name: "Old", folders: { name: "Old", description: "", children: [] }, items: [item] })), [1, 0, 0]);
  assert.deepEqual(to.findByUrl(item.url)!.summary, { name: "Widget", oneLiner: "does things", highlights: [], useCases: [], tags: [] });
});

test("the recommended link of a pack's card passes the same checks as its own; a bad one is left out, the card stays", () => {
  const to = catalogue();
  const bad = [
    "javascript:alert(1)",
    "ftp://x.example/a",
    "not a link",
    7,
    "http://127.0.0.1/admin",
    "http://192.168.1.5/x",
    "http://nas.local/x",
    `https://x.example/${"a".repeat(2000)}`,
    "https://ok.example/7/",
  ];
  const item = (primary_url: unknown, i: number) => ({ url: `https://ok.example/${i === 8 ? 7 : i + 100}`, name: `Card ${i}`, one_liner: "fine", primary_url });
  const items = [...bad.map(item), { url: "https://ok.example/good", name: "Good", one_liner: "fine", primary_url: "http://www.tool.example/a/?utm_source=x" }];
  assert.deepEqual(imported(to, JSON.stringify({ driftnet_pack: 1, name: "Mixed", items })), [items.length, 0, 0]);
  const cards = to.list({ limit: 50 });
  assert.deepEqual(
    cards.filter((c) => c.summary!.primaryUrl).map((c) => [c.title, c.summary!.primaryUrl]),
    [["Good", "https://tool.example/a"]],
  );
});
