import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPack, categoryLabel, importFolder, parseImport, runPackImport, Store, type Locale, type Summary } from "../src/index.ts";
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
