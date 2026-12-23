import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.ts";
import { cjkSubstrings, editDistance } from "../src/search-index.ts";

const j = { isAiTool: 1, category: "coding", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
const sum = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  oneLiner: `${name} one-liner`,
  highlights: [],
  useCases: [],
  tags: [],
  primaryUrl: "https://x.test",
  category: "coding",
  worth: "normal" as const,
  ...extra,
});
function add(store: Store, url: string, title: string, summary: ReturnType<typeof sum> | null, worth: "low" | "normal" | "must-see" = "normal") {
  return store.upsert({ url, aliases: [], title, judgement: { ...j, worth }, summary, flags: [], source: "s" });
}
const ids = (s: Store, q: string, rest = {}) => s.list({ q, ...rest }).map((i) => i.id);

test("multi-word queries AND their terms, case-insensitively, across summary fields", () => {
  const s = new Store(":memory:");
  const a = add(s, "https://a.test/1", "Doc tool", sum("Docling", { highlights: ["Parses tables"], tags: ["Extraction"] }));
  add(s, "https://a.test/2", "Other", sum("Other", { highlights: ["Parses tables"] }));
  assert.equal(ids(s, "parses tables").length, 2);
  assert.deepEqual(ids(s, "PARSES extraction"), [a.id]);
  assert.deepEqual(ids(s, "parses nothingthere"), []);
});

test("Chinese text matches by substring; short terms fall back to LIKE", () => {
  const s = new Store(":memory:");
  const a = add(s, "https://zh.test/1", "文件工具", sum("Marker", { oneLiner: "把 PDF 轉成 Markdown，支援掃描檔", tags: ["文件轉換"] }));
  add(s, "https://zh.test/2", "Unrelated", sum("Unrelated"));
  assert.deepEqual(ids(s, "轉成"), [a.id], "2 characters: LIKE path");
  assert.deepEqual(ids(s, "pdf"), [a.id], "3 characters: trigram, case-insensitive");
  assert.deepEqual(ids(s, "掃描檔"), [a.id]);
  assert.deepEqual(ids(s, "文件轉換 pdf"), [a.id], "index term and LIKE-free term together");
  assert.deepEqual(ids(s, "轉成 pdf"), [a.id], "short and long terms combine with AND");
  assert.deepEqual(ids(s, "轉成 nomatch"), []);
});

test("a name match outranks a chat-note match; worth breaks ties", () => {
  const s = new Store(":memory:");
  const chatOnly = add(s, "https://r.test/1", "Something", sum("Something"), "must-see");
  s.recordShare(chatOnly.id, { platform: "tg", chatId: "c", note: "tried playwright yesterday, it was fine" });
  const named = add(s, "https://r.test/2", "Playwright", sum("Playwright"), "low");
  assert.deepEqual(ids(s, "playwright"), [named.id, chatOnly.id]);
  assert.deepEqual(
    ids(s, "playwright", { sort: "newest" }),
    [named.id, chatOnly.id].sort((a, b) => b - a),
    "other sorts keep their order",
  );
});

test("the reader's note and chat notes are searchable; driftnet's own bookkeeping is not", () => {
  const s = new Store(":memory:");
  const a = add(s, "https://n.test/1", "A", sum("A"));
  const b = add(s, "https://n.test/2", "B", sum("B"));
  s.setNote(a.id, "remember for quarterly budgeting");
  s.recordShare(b.id, { platform: "tg", chatId: "c", note: "sent by Alice about sprockets" });
  s.recordShare(b.id, { platform: "tg", chatId: "c", note: "Mentioned in https://n.test/1" });
  assert.deepEqual(ids(s, "budgeting"), [a.id]);
  assert.deepEqual(ids(s, "sprockets"), [b.id]);
  assert.deepEqual(ids(s, "Mentioned in"), [], "synthetic notes are excluded");
  assert.deepEqual(ids(s, "Mentioned"), []);
});

test("the index follows setNote, refreshItem and enrich", () => {
  const s = new Store(":memory:");
  const a = add(s, "https://s.test/1", "A", null);
  s.setNote(a.id, "zebrafish lab");
  assert.deepEqual(ids(s, "zebrafish"), [a.id]);
  s.setNote(a.id, "");
  assert.deepEqual(ids(s, "zebrafish"), [], "a cleared note leaves the index");
  s.enrich(a.id, sum("Quokka", { tags: ["marsupial"] }) as never, "agent:1");
  assert.deepEqual(ids(s, "quokka"), [a.id]);
  assert.deepEqual(ids(s, "marsupial"), [a.id]);
  s.refreshItem(a.id, { title: "A", judgement: j, summary: sum("Wombat"), flags: [], source: "s" });
  assert.deepEqual(ids(s, "quokka"), [], "old summary text is gone");
  assert.deepEqual(ids(s, "wombat"), [a.id]);
  add(s, "https://s.test/1", "A2", sum("Numbat"));
  assert.deepEqual(ids(s, "numbat"), [a.id], "upsert on an existing URL reindexes");
  assert.deepEqual(ids(s, "wombat"), []);
});

test("filters still apply: trash, kind, category subtree, worth, limit", () => {
  const s = new Store(":memory:");
  s.seedFolders({ coding: "c", news: "n" });
  const a = add(s, "https://f.test/1", "Alpha search tool", sum("Alpha"), "must-see");
  const b = add(s, "https://f.test/2", "Beta search tool", sum("Beta"), "low");
  s.setTrashed(b.id, true);
  assert.deepEqual(ids(s, "search"), [a.id]);
  assert.deepEqual(ids(s, "search", { view: "trash" }), [b.id]);
  assert.deepEqual(ids(s, "search", { minWorth: "must-see" }), [a.id]);
  assert.deepEqual(ids(s, "search", { kind: "article" }), []);
  assert.deepEqual(ids(s, "search", { category: "news" }), []);
  assert.deepEqual(ids(s, "search", { category: "coding" }), [a.id]);
  assert.equal(s.list({ q: "search", view: "trash", limit: 1 }).length, 1);
});

test("quotes, wildcards, dashes and parentheses are plain text, never syntax", () => {
  const s = new Store(":memory:");
  const a = add(s, "https://q.test/1", "C++ (fast) tool-kit", sum("Kit", { oneLiner: 'say "hello" to *wildcards*' }));
  for (const q of ['"', '""', "*", "foo*", "-bar", "(", ")", "a AND", "OR NOT", "NEAR(a b)", '"unbalanced', "col:val", "^x", "tool-kit", "'; DROP TABLE items; --"]) {
    assert.doesNotThrow(() => s.list({ q }), q);
  }
  assert.deepEqual(ids(s, "tool-kit"), [a.id]);
  assert.deepEqual(ids(s, '"hello"'), [a.id]);
  assert.deepEqual(ids(s, "*wildcards*"), [a.id]);
  assert.deepEqual(ids(s, "(fast)"), [a.id]);
  assert.equal(s.itemCount(), 1);
});

test("“#47” finds card 47 by its number; a bare number is still a text search", () => {
  const s = new Store(":memory:");
  add(s, "https://n.test/1", "First", sum("First"));
  const b = add(s, "https://n.test/2", "Tool 1", sum("Tool 1"));
  assert.deepEqual(ids(s, `#${b.id}`), [b.id]);
  assert.deepEqual(ids(s, " #999 "), []);
  assert.deepEqual(ids(s, "#2", { view: "trash" }), [], "filters still apply");
});

function shelves() {
  const s = new Store(":memory:");
  s.seedFolders({ "coding-agent": "agents that write code", news: "n" });
  const inFolder = (url: string, name: string, category: string, worth: "low" | "normal" | "must-see" = "normal", extra = {}) =>
    s.upsert({ url, aliases: [], title: name, judgement: { ...j, category, worth }, summary: sum(name, { category, ...extra }), flags: [], source: "s" }).id;
  return { s, inFolder };
}
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

test("a card is found by the names on its folder path, in every language, below what it's called", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://fo.test/1", "Aider", "coding-agent");
  const b = inFolder("https://fo.test/2", "Cline", "coding-agent");
  const named = inFolder("https://fo.test/3", "Coding agents roundup", "news");
  inFolder("https://fo.test/4", "Unrelated", "news");
  const hits = ids(s, "Coding agents");
  assert.equal(hits[0], named, "the card named so ranks first");
  assert.deepEqual(sorted(hits), sorted([named, a, b]));
  assert.deepEqual(sorted(ids(s, "寫程式")), sorted([a, b]), "the zh-TW label (trigram path)");
  assert.deepEqual(sorted(ids(s, "AI 寫程式")), sorted([a, b]), "with a 2-letter term (LIKE path)");
  const sub = s.createFolder({ name: "Terminal tools", parent: "coding-agent" });
  s.moveItem(a, sub.id);
  assert.deepEqual(ids(s, "terminal"), [a], "a reader-made folder by its own name");
  assert.deepEqual(sorted(ids(s, "coding agents")), sorted([named, a, b]), "a card in a sub-folder still matches its parent's name");
});

test("renaming, moving, merging or deleting a folder updates the cards it holds", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://re.test/1", "Aider", "coding-agent");
  const b = inFolder("https://re.test/2", "Ticker", "news");
  s.updateFolder("coding-agent", { name: "Pair programmers" });
  assert.deepEqual(ids(s, "pair programmers"), [a]);
  assert.deepEqual(ids(s, "coding agents"), [], "the built-in label is gone once renamed");
  assert.deepEqual(ids(s, "寫程式"), []);
  const top = s.createFolder({ name: "Zettelkasten" });
  s.updateFolder("coding-agent", { parent: top.id });
  assert.deepEqual(ids(s, "zettelkasten"), [a], "moving a folder carries its cards along");
  s.mergeFolders("news", "coding-agent");
  assert.deepEqual(sorted(ids(s, "pair programmers")), sorted([a, b]), "merged cards take the new path");
  assert.deepEqual(ids(s, "新聞動態"), []);
  s.deleteFolder("coding-agent");
  assert.deepEqual(ids(s, "pair programmers"), [], "deleted: the cards sit in the parent now");
  assert.deepEqual(sorted(ids(s, "zettelkasten")), sorted([a, b]));
  s.moveItems([a], "other");
  assert.deepEqual(ids(s, "zettelkasten"), [b], "a moved card leaves the old folder's name behind");
  assert.deepEqual(ids(s, "其他"), [a]);
  const snap = s.snapshotFolders();
  s.updateFolder(top.id, { name: "Renamed" });
  s.restoreFolders(snap);
  assert.deepEqual(ids(s, "zettelkasten"), [b], "an undone rename is searchable again");
});

test("must-see cards are found by “must-see” and “必看”", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://ms.test/1", "Gem", "news", "must-see");
  inFolder("https://ms.test/2", "Plain", "news", "normal");
  assert.deepEqual(ids(s, "must-see"), [a]);
  assert.deepEqual(ids(s, "Must-See"), [a]);
  assert.deepEqual(ids(s, "必看"), [a]);
  s.refreshItem(a, { title: "Gem", judgement: { ...j, category: "news", worth: "low" }, summary: sum("Gem"), flags: [], source: "s" });
  assert.deepEqual(ids(s, "必看"), [], "follows a change of worth");
});

test("a misspelt word that matches nothing is corrected, and the correction is reported", () => {
  const { s, inFolder } = shelves();
  const d = inFolder("https://ty.test/1", "Figma kit", "news", "normal", { oneLiner: "design system starter" });
  const a = inFolder("https://ty.test/2", "Aider", "coding-agent");
  inFolder("https://ty.test/3", "Unrelated", "news");
  const out: { total?: number; corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "desgin" }, out).map((i) => i.id),
    [d],
    "a swap of two letters",
  );
  assert.equal(out.corrected, "design");
  assert.equal(out.total, 1);
  const o2: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "codng agnets" }, o2).map((i) => i.id),
    [a],
    "folder names are part of the vocabulary",
  );
  assert.equal(o2.corrected, "coding agents");
  const o3: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "Figma desgin" }, o3).map((i) => i.id),
    [d],
    "a word that matches stays as typed",
  );
  assert.equal(o3.corrected, "Figma design");
  assert.deepEqual(ids(s, "desgin", { fuzzy: false }), [], "off when asked");
  assert.deepEqual(ids(s, "xqzvbn"), [], "nothing close: still nothing");
  const o4: { corrected?: string } = {};
  assert.deepEqual(s.list({ q: "desgin", offset: 5 }, o4), [], "a page past the end of the corrected results");
  assert.equal(o4.corrected, "design");
});

test("no correction when the typed query has results", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://nf.test/1", "Desing", "news");
  inFolder("https://nf.test/2", "Design kit", "news");
  const out: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "desing" }, out).map((i) => i.id),
    [typo],
    "what was typed is what is searched",
  );
  assert.equal(out.corrected, undefined);
});

test("a search with results still suggests a far more common near-word", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://sg.test/1", "Desing", "news");
  inFolder("https://sg.test/2", "Design kit", "news");
  inFolder("https://sg.test/3", "Design guide", "news");
  inFolder("https://sg.test/4", "Design tokens", "news");
  inFolder("https://sg.test/5", "Design docs", "news");
  const out: { total?: number; suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "desing" }, out).map((i) => i.id),
    [typo],
    "the typed results are returned unchanged",
  );
  assert.equal(out.suggested, "design");
  const o2: { suggested?: string } = {};
  s.list({ q: "design" }, o2);
  assert.equal(o2.suggested, undefined, "the common word itself gets no suggestion");
  const o3: { suggested?: string } = {};
  s.list({ q: "desing", fuzzy: false }, o3);
  assert.equal(o3.suggested, undefined, "off when asked");
});

test("a suggestion can fix one word of a multi-word query", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://sm.test/1", "Figma desing", "news");
  inFolder("https://sm.test/2", "Figma design kit", "news");
  inFolder("https://sm.test/3", "Figma design guide", "news");
  inFolder("https://sm.test/4", "Figma design tokens", "news");
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "Figma desing" }, out).map((i) => i.id),
    [typo],
    "the typed results are returned unchanged",
  );
  assert.equal(out.suggested, "Figma design");
});

test("a suggestion is only offered when searching it returns cards", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://sv.test/1", "Figma desing", "news");
  inFolder("https://sv.test/2", "Design kit", "news");
  inFolder("https://sv.test/3", "Design guide", "news");
  inFolder("https://sv.test/4", "Design tokens", "news");
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "Figma desing" }, out).map((i) => i.id),
    [typo],
  );
  assert.equal(out.suggested, undefined, "“Figma design” matches nothing, so nothing is suggested");
});

test("no suggestion when the near word is no more common than the typed word", () => {
  const { s, inFolder } = shelves();
  inFolder("https://eq.test/1", "Alpha", "news");
  inFolder("https://eq.test/2", "Alpha", "news");
  const c = inFolder("https://eq.test/3", "Alpah", "news");
  const d = inFolder("https://eq.test/4", "Alpah", "news");
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s
      .list({ q: "alpah" }, out)
      .map((i) => i.id)
      .sort((a, b) => a - b),
    [c, d].sort((a, b) => a - b),
  );
  assert.equal(out.suggested, undefined, "2 cards each: too close to call");
});

test("a prefix of a far more common word is suggested, but the common word is not second-guessed by its prefix", () => {
  const { s, inFolder } = shelves();
  for (let i = 0; i < 10; i++) inFolder(`https://pf.test/${i}`, `Tool ${String.fromCharCode(65 + i)}`, "news", "normal", { oneLiner: "A handy tool for work" });
  for (let i = 0; i < 40; i++) inFolder(`https://pf.test/t${i}`, `Best AI tools ${i}`, "news", "normal", { oneLiner: "One more tool in this set of tools" });
  const out: { suggested?: string } = {};
  s.list({ q: "tool" }, out);
  assert.equal(out.suggested, "tools", "the typed word also appears in the tools cards, so only its standalone cards count");
  const o2: { suggested?: string } = {};
  s.list({ q: "tools" }, o2);
  assert.equal(o2.suggested, undefined, "“tools” is the common word; “tool” would only broaden the search");
});

test("a rare longer word still suggests its shorter correction", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://dl.test/1", "Designn", "news", "normal", { oneLiner: "Designn system" });
  inFolder("https://dl.test/2", "Design kit", "news");
  inFolder("https://dl.test/3", "Design guide", "news");
  inFolder("https://dl.test/4", "Design tokens", "news");
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "designn" }, out).map((i) => i.id),
    [typo],
    "the typed results are returned unchanged",
  );
  assert.equal(out.suggested, "design", "one card with an extra letter is still a typo");
});

test("a CJK typo with results suggests the far more common word", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://cj3.test/1", "工貝", "news", "normal", { oneLiner: "工貝使用手冊" });
  inFolder("https://cj3.test/2", "工具 A", "news", "normal", { oneLiner: "設計系統工具" });
  inFolder("https://cj3.test/3", "工具 B", "news", "normal", { oneLiner: "設計系統工具" });
  inFolder("https://cj3.test/4", "工具 C", "news", "normal", { oneLiner: "設計系統工具" });
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "工貝" }, out).map((i) => i.id),
    [typo],
    "the typed results are returned unchanged",
  );
  assert.equal(out.suggested, "工具");
  const o2: { suggested?: string } = {};
  s.list({ q: "工具" }, o2);
  assert.equal(o2.suggested, undefined, "the common word itself gets no suggestion");
});

test("a CJK prefix of a far more common word is suggested, but the common word is not second-guessed by its prefix", () => {
  const { s, inFolder } = shelves();
  for (let i = 0; i < 3; i++) inFolder(`https://cp.test/${i}`, `工具 ${i}`, "news", "normal", { oneLiner: "好用的工具" });
  for (let i = 0; i < 40; i++) inFolder(`https://cp.test/b${i}`, `工具箱 ${i}`, "news", "normal", { oneLiner: "收納工具的箱子" });
  const out: { suggested?: string } = {};
  s.list({ q: "工具" }, out);
  assert.equal(out.suggested, "工具箱", "the typed word also appears in the 工具箱 cards, so only its standalone cards count");
  const o2: { suggested?: string } = {};
  s.list({ q: "工具箱" }, o2);
  assert.equal(o2.suggested, undefined, "“工具箱” is the common word; “工具” would only broaden the search");
});

test("a CJK suggestion can fix one word of a multi-word query", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://cj4.test/1", "工貝手冊", "news", "normal", { oneLiner: "設計工貝" });
  inFolder("https://cj4.test/2", "設計工具 A", "news", "normal", { oneLiner: "設計系統工具" });
  inFolder("https://cj4.test/3", "設計工具 B", "news", "normal", { oneLiner: "設計系統工具" });
  inFolder("https://cj4.test/4", "設計工具 C", "news", "normal", { oneLiner: "設計系統工具" });
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "設計 工貝" }, out).map((i) => i.id),
    [typo],
  );
  assert.equal(out.suggested, "設計 工具");
});

test("a CJK suggestion is only offered when searching it returns cards", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://cj5.test/1", "工貝", "news", "normal", { oneLiner: "工貝使用手冊" });
  const buried = [
    inFolder("https://cj5.test/2", "工具 A", "news", "normal", { oneLiner: "設計系統工具" }),
    inFolder("https://cj5.test/3", "工具 B", "news", "normal", { oneLiner: "設計系統工具" }),
    inFolder("https://cj5.test/4", "工具 C", "news", "normal", { oneLiner: "設計系統工具" }),
  ];
  for (const id of buried) s.setTrashed(id, true);
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "工貝" }, out).map((i) => i.id),
    [typo],
  );
  assert.equal(out.suggested, undefined, "“工具” is only in the trash, so nothing is suggested");
});

test("a CJK typo that matches nothing is corrected, and the correction is reported", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://cj6.test/1", "工具", "news", "normal", { oneLiner: "設計系統工具" });
  const out: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "設計系統工貝" }, out).map((i) => i.id),
    [a],
    "one wrong character in a longer term",
  );
  assert.equal(out.corrected, "設計系統工具");
  const o2: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "工貝" }, o2).map((i) => i.id),
    [a],
    "a two-character term",
  );
  assert.equal(o2.corrected, "工具");
  const o3: { corrected?: string } = {};
  s.list({ q: "工貝", fuzzy: false }, o3);
  assert.equal(o3.corrected, undefined, "off when asked");
});

test("a CJK term two edits away from everything gets neither a suggestion nor a correction", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://cj7.test/1", "甲乙", "news", "normal", { oneLiner: "甲乙手冊" });
  inFolder("https://cj7.test/2", "工具 A", "news", "normal", { oneLiner: "設計系統工具" });
  inFolder("https://cj7.test/3", "工具 B", "news", "normal", { oneLiner: "設計系統工具" });
  inFolder("https://cj7.test/4", "工具 C", "news", "normal", { oneLiner: "設計系統工具" });
  const out: { suggested?: string; corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "甲乙" }, out).map((i) => i.id),
    [a],
    "the typed results are returned unchanged",
  );
  assert.equal(out.suggested, undefined, "two edits from “工具”: too far to suggest");
  const o2: { suggested?: string; corrected?: string } = {};
  assert.deepEqual(s.list({ q: "丁戊" }, o2), [], "matches nothing, and nothing is close enough to correct towards");
  assert.equal(o2.corrected, undefined);
});

test("a mixed term suggests the common spelling when its CJK part is mistyped", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://mx1.test/1", "PDF轉煥", "news", "normal", { oneLiner: "PDF轉煥工具" });
  inFolder("https://mx1.test/2", "PDF轉換 A", "news", "normal", { oneLiner: "PDF轉換工具" });
  inFolder("https://mx1.test/3", "PDF轉換 B", "news", "normal", { oneLiner: "PDF轉換工具" });
  inFolder("https://mx1.test/4", "PDF轉換 C", "news", "normal", { oneLiner: "PDF轉換工具" });
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "PDF轉煥" }, out).map((i) => i.id),
    [typo],
    "the typed results are returned unchanged",
  );
  assert.equal(out.suggested, "PDF轉換", "only the CJK run is fixed; the PDF stays");
});

test("a mixed term suggests the common spelling when its Latin part is mistyped", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://mx2.test/1", "desing工具", "news", "normal", { oneLiner: "desing system" });
  inFolder("https://mx2.test/2", "design工具 A", "news", "normal", { oneLiner: "design system" });
  inFolder("https://mx2.test/3", "design工具 B", "news", "normal", { oneLiner: "design system" });
  inFolder("https://mx2.test/4", "design工具 C", "news", "normal", { oneLiner: "design system" });
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "desing工具" }, out).map((i) => i.id),
    [typo],
  );
  assert.equal(out.suggested, "design工具", "only the Latin run is fixed; the 工具 stays");
});

test("a mixed term suggests the common spelling when its Latin part is a prefix of it", () => {
  const { s, inFolder } = shelves();
  for (let i = 0; i < 10; i++) inFolder(`https://mp.test/${i}`, `tool工具 ${String.fromCharCode(65 + i)}`, "news", "normal", { oneLiner: "tool for work 工具" });
  for (let i = 0; i < 40; i++) inFolder(`https://mp.test/t${i}`, `tools工具 ${i}`, "news", "normal", { oneLiner: "tools for work 工具" });
  const out: { suggested?: string } = {};
  s.list({ q: "tool工具" }, out);
  assert.equal(out.suggested, "tools工具", "only the Latin run is fixed; the 工具 stays");
});

test("a mixed term that matches nothing is corrected, and the correction is reported", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://mx3.test/1", "PDF轉換", "news", "normal", { oneLiner: "PDF轉換工具" });
  const b = inFolder("https://mx3.test/2", "PDF轉換 B", "news", "normal", { oneLiner: "PDF轉換工具" });
  const c = inFolder("https://mx3.test/3", "PDF轉換 C", "news", "normal", { oneLiner: "PDF轉換工具" });
  const out: { corrected?: string } = {};
  assert.deepEqual(
    s
      .list({ q: "PDF轉煥" }, out)
      .map((i) => i.id)
      .sort((x, y) => x - y),
    [a, b, c].sort((x, y) => x - y),
    "the corrected query finds the cards",
  );
  assert.equal(out.corrected, "PDF轉換");
  const o2: { suggested?: string } = {};
  s.list({ q: "PDF轉換" }, o2);
  assert.equal(o2.suggested, undefined, "the correct mixed spelling gets no suggestion");
  const o3: { suggested?: string; corrected?: string } = {};
  assert.equal(s.list({ q: "PDF轉" }, o3).length, 3, "a one-character CJK run is left alone, and still matches");
  assert.equal(o3.suggested, undefined);
  assert.equal(o3.corrected, undefined);
});

test("a mixed correction retries the next-best run when the common word never joins into a phrase", () => {
  const { s, inFolder } = shelves();
  // "轉成" is far more common than "轉換", but the catalogue holds "PDF轉換", not "PDF轉成".
  inFolder("https://mx4.test/1", "PDF 轉成 A", "news", "normal", { oneLiner: "把 PDF 轉成 Markdown" });
  inFolder("https://mx4.test/2", "PDF 轉成 B", "news", "normal", { oneLiner: "把 PDF 轉成 Markdown" });
  inFolder("https://mx4.test/3", "PDF 轉成 C", "news", "normal", { oneLiner: "把 PDF 轉成 Markdown" });
  const mix = inFolder("https://mx4.test/4", "PDF轉換", "news", "normal", { oneLiner: "PDF轉換工具" });
  const out: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "PDF轉煥" }, out).map((i) => i.id),
    [mix],
  );
  assert.equal(out.corrected, "PDF轉換", "not the more common 轉成: that phrase is nowhere in the catalogue");
});

test("a mixed suggestion retries the next-best run the same way", () => {
  const { s, inFolder } = shelves();
  const typo = inFolder("https://mx5.test/1", "PDF轉煥", "news", "normal", { oneLiner: "PDF轉煥工具" });
  inFolder("https://mx5.test/2", "PDF 轉成 A", "news", "normal", { oneLiner: "把 PDF 轉成 Markdown" });
  inFolder("https://mx5.test/3", "PDF 轉成 B", "news", "normal", { oneLiner: "把 PDF 轉成 Markdown" });
  inFolder("https://mx5.test/4", "PDF 轉成 C", "news", "normal", { oneLiner: "把 PDF 轉成 Markdown" });
  inFolder("https://mx5.test/5", "PDF轉換 A", "news", "normal", { oneLiner: "PDF轉換工具" });
  inFolder("https://mx5.test/6", "PDF轉換 B", "news", "normal", { oneLiner: "PDF轉換工具" });
  inFolder("https://mx5.test/7", "PDF轉換 C", "news", "normal", { oneLiner: "PDF轉換工具" });
  const out: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "PDF轉煥" }, out).map((i) => i.id),
    [typo],
  );
  assert.equal(out.suggested, "PDF轉換");
});

test("a long CJK phrase corrects and suggests; past twelve characters it is left alone", () => {
  const { s, inFolder } = shelves();
  const a = inFolder("https://cj9.test/1", "中文全文搜尋引擎優化指南", "news", "normal", { oneLiner: "中文全文搜尋引擎優化指南" });
  const out: { corrected?: string } = {};
  assert.deepEqual(
    s.list({ q: "中文全文搜尋引擎優話指南" }, out).map((i) => i.id),
    [a],
    "one wrong character in a twelve-character term",
  );
  assert.equal(out.corrected, "中文全文搜尋引擎優化指南");
  const typo = inFolder("https://cj9.test/2", "人工智慧應用程試", "news", "normal", { oneLiner: "人工智慧應用程試指南" });
  inFolder("https://cj9.test/3", "人工智慧應用程式 A", "news", "normal", { oneLiner: "人工智慧應用程式" });
  inFolder("https://cj9.test/4", "人工智慧應用程式 B", "news", "normal", { oneLiner: "人工智慧應用程式" });
  inFolder("https://cj9.test/5", "人工智慧應用程式 C", "news", "normal", { oneLiner: "人工智慧應用程式" });
  const o2: { suggested?: string } = {};
  assert.deepEqual(
    s.list({ q: "人工智慧應用程試" }, o2).map((i) => i.id),
    [typo],
  );
  assert.equal(o2.suggested, "人工智慧應用程式", "a nine-character term suggests too");
  const b = inFolder("https://cj9.test/6", "設計系統工具箱使用手冊大全", "news", "normal", { oneLiner: "設計系統工具箱使用手冊大全" });
  const o3: { corrected?: string } = {};
  assert.deepEqual(s.list({ q: "設計系統工具箱使用手冊大金" }, o3), [], "thirteen characters: past the vocabulary, left alone");
  assert.equal(o3.corrected, undefined);
  assert.deepEqual(
    s.list({ q: "設計系統工具箱使用手冊大全" }).map((i) => i.id),
    [b],
    "the thirteen-character phrase itself still matches",
  );
});

test("short Latin words are never fuzzed", () => {
  const { s, inFolder } = shelves();
  inFolder("https://cj8.test/1", "tool", "news", "normal", { oneLiner: "abcd" });
  const out: { corrected?: string } = {};
  assert.deepEqual(s.list({ q: "tol" }, out), [], "3 letters: left alone");
  assert.equal(out.corrected, undefined);
});

test("many re-indexes in a row never trip over FTS5's own huge page rowids", () => {
  const { s, inFolder } = shelves();
  const all = Array.from({ length: 40 }, (_, i) => inFolder(`https://bi.test/${i}`, `Card ${i}`, "news"));
  assert.doesNotThrow(() => {
    for (let k = 0; k < 600; k++) s.setNote(all[k % all.length]!, `note number ${k}`);
  });
  assert.doesNotThrow(() => {
    for (let k = 0; k < 300; k++) {
      s.moveItem(all[k % all.length]!, k % 2 ? "news" : "coding-agent");
      s.updateFolder("news", { name: `News ${k}` });
    }
  });
  assert.doesNotThrow(() => {
    for (const id of all.slice(0, 20)) {
      s.setTrashed(id, true);
      s.purgeItem(id);
    }
  });
  assert.equal(ids(s, "note number 599").length, 1);
});

test("editDistance counts a swap as one and gives up past the limit", () => {
  assert.equal(editDistance("desgin", "design", 2), 1);
  assert.equal(editDistance("agnet", "agent", 1), 1);
  assert.equal(editDistance("kitten", "sitting", 2), 3, "3 edits: past the limit of 2");
  assert.equal(editDistance("same", "same", 1), 0);
});

test("cjkSubstrings cuts CJK runs into 2–12 character pieces, nothing else", () => {
  const subs = cjkSubstrings(["把 PDF 轉成 Markdown，設計系統工具", "中文全文搜尋引擎優化指南", "plain ascii only"]);
  assert.ok(subs.has("工具"), "a word inside a sentence");
  assert.ok(subs.has("設計系統"), "a longer piece of the same run");
  assert.ok(subs.has("轉成"), "a two-character piece");
  assert.ok(subs.has("中文全文搜尋引擎優化指南"), "a twelve-character piece");
  assert.ok(!subs.has("PDF"), "Latin is not a CJK substring");
  assert.ok(!subs.has("設"), "single characters are not kept");
  assert.ok(![...subs].some((s) => [...s].length > 12), "nothing longer than 12 characters");
});

test("benchmark: a corrected search on 10,000 cards with a large vocabulary", { skip: process.env.DRIFTNET_BENCH !== "1" }, () => {
  const s = new Store(":memory:");
  s.seedFolders({ "coding-agent": "a", "design-frontend": "d", news: "n" });
  let seed = 3;
  const r = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const word = () => Array.from({ length: 4 + Math.floor(r() * 8) }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(r() * 26)]).join("");
  const pool = Array.from({ length: 60000 }, word).concat(["design", "agent", "browser", "memory", "search"]);
  const pick = () => pool[Math.floor(r() * pool.length)]!;
  const cats = ["coding-agent", "design-frontend", "news"];
  const t0 = performance.now();
  s.transaction(() => {
    for (let i = 0; i < 10000; i++) {
      const category = cats[i % 3]!;
      s.upsert({
        url: `https://bench.test/${i}`,
        aliases: [],
        title: `Tool ${i}`,
        judgement: { ...j, category },
        summary: sum(`Tool ${i} ${pick()}`, { oneLiner: Array.from({ length: 12 }, pick).join(" "), tags: [pick(), pick()], highlights: [Array.from({ length: 10 }, pick).join(" ")] }),
        flags: [],
        source: "s",
      });
    }
  });
  const buildMs = performance.now() - t0;
  const time = (fn: () => void, reps = 10) => {
    fn();
    const t = performance.now();
    for (let k = 0; k < reps; k++) fn();
    return (performance.now() - t) / reps;
  };
  const out: { corrected?: string; total?: number } = {};
  const exact = time(() => s.list({ q: "design" }));
  const fuzzy = time(() => s.list({ q: "desgin" }, out));
  const long = time(() => s.list({ q: "brwoserzz" }));
  const none = time(() => s.list({ q: "qqqqzzzz" }));
  const rename = time(() => s.updateFolder("design-frontend", { name: `Design ${Math.random()}` }), 3);
  console.log(
    `bench 10k: build ${buildMs.toFixed(0)} ms; exact ${exact.toFixed(2)} ms, corrected ${fuzzy.toFixed(2)} ms (→ ${out.corrected}, ${out.total}), ` +
      `9-letter typo ${long.toFixed(2)} ms, nothing close ${none.toFixed(2)} ms, rename a 3,333-card folder ${rename.toFixed(1)} ms`,
  );
  assert.equal(out.corrected, "design");
  assert.ok(fuzzy < 50, `corrected search took ${fuzzy} ms`);
});
