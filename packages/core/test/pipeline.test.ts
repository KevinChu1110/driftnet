import assert from "node:assert/strict";
import { test } from "node:test";
import { Pipeline, registerExtractor, Store, Summarizer, type LlmProvider } from "../src/index.ts";
import { DEFAULT_CATEGORIES } from "../src/categories.ts";

// Offline fixtures: an article that links a real repo, and one that links nothing.
registerExtractor({
  name: "fixture",
  matches: (u) => u.startsWith("https://fixture.test/"),
  extract: async (url) => ({
    url,
    kind: "article",
    title: "A tool",
    meta: {},
    text: url.endsWith("/linked") ? "Try it: https://github.com/real/tool" : "A tool called tool, no link.",
    outlinks: url.endsWith("/linked") ? ["https://github.com/real/tool"] : [],
  }),
});

function pipelineAnswering(primaryUrl: string) {
  const llm: LlmProvider = {
    label: "fixture",
    complete: async () =>
      ({
        name: "tool",
        one_liner: "x",
        highlights: [],
        use_cases: [],
        tags: [],
        primary_url: primaryUrl,
        mentions: [],
        ai_tool: true,
        category: "other",
        kind: "article",
        worth: "normal",
      }) as any,
  };
  return new Pipeline({ store: new Store(":memory:"), categories: DEFAULT_CATEGORIES, summarizer: new Summarizer(llm, "English") });
}

test("a link the model invented is dropped", async () => {
  const r = await pipelineAnswering("https://github.com/made-up/tool").ingest("https://fixture.test/unlinked", { platform: "t", chatId: "c" });
  assert.equal(r.item.summary?.primaryUrl, undefined);
  assert.equal(r.item.summary?.name, "tool");
});

test("a link that appears in the content is kept", async () => {
  const r = await pipelineAnswering("https://github.com/real/tool").ingest("https://fixture.test/linked", { platform: "t", chatId: "c" });
  assert.equal(r.item.summary?.primaryUrl, "https://github.com/real/tool");
});

test("page content from a logged-in browser is used and can rescue an unsummarised item", async () => {
  const prompts: string[] = [];
  let answer = true;
  const llm: LlmProvider = {
    label: "fixture",
    complete: async (req) => {
      prompts.push(req.user);
      if (!answer) throw new Error("HTTP 401");
      return {
        name: "tool",
        one_liner: "x",
        highlights: [],
        use_cases: [],
        tags: [],
        primary_url: "",
        mentions: [],
        ai_tool: true,
        category: "other",
        kind: "post",
        worth: "normal",
      } as any;
    },
  };
  const p = new Pipeline({ store: new Store(":memory:"), categories: DEFAULT_CATEGORIES, summarizer: new Summarizer(llm, "English") });
  const ctx = { platform: "chrome", chatId: "c" };

  answer = false; // first pass: login wall, model unavailable → stored without a summary
  const first = await p.ingest("https://fixture.test/unlinked", ctx);
  assert.equal(first.item.summary, null);

  answer = true;
  const page = { text: "The real post text, only visible when logged in. Repo in comments:", links: ["https://tool.example/docs", "https://fixture.test/other"] };
  const second = await p.ingest("https://fixture.test/unlinked", ctx, 0, page);
  assert.equal(second.cached, false);
  assert.equal(second.item.summary?.name, "tool");
  const prompt = prompts.at(-1)!;
  assert.match(prompt, /only visible when logged in/);
  assert.match(prompt, /https:\/\/tool\.example\/docs/);
  assert.doesNotMatch(prompt, /fixture\.test\/other/); // same-site links are dropped

  // Once summarised, the same link is a cache hit even with page content.
  assert.equal((await p.ingest("https://fixture.test/unlinked", ctx, 0, page)).cached, true);
});

test("a repo seen only by the browser is catalogued even when the post is already known", async () => {
  registerExtractor({
    name: "fixture-repo",
    matches: (u) => u === "https://github.com/acme/skills",
    extract: async (url) => ({ url, kind: "repo", title: "acme/skills", text: "Skills", outlinks: [], meta: {} }),
  });
  const p = pipelineAnswering("");
  const ctx = { platform: "chrome", chatId: "c" };
  await p.ingest("https://fixture.test/unlinked", ctx);
  const again = await p.ingest("https://fixture.test/unlinked", ctx, 0, {
    text: "post",
    links: ["https://l.example/redirect", "https://github.com/acme/skills?fbclid=abc"],
  });
  assert.equal(again.cached, true);
  assert.equal(again.related?.[0]?.item.url, "https://github.com/acme/skills");
});

test("different posts about a known repo keep each source and preserve the reader's card", async () => {
  registerExtractor({
    name: "cross-platform-post",
    matches: (u) => u.startsWith("https://social-fixture.test/"),
    extract: async (url) => ({
      url,
      kind: "post",
      title: "post",
      text: "A useful tool",
      meta: {},
      outlinks: ["https://github.com/acme/skills"],
    }),
  });
  registerExtractor({
    name: "cross-platform-repo",
    matches: (u) => u === "https://github.com/acme/skills",
    extract: async (url) => ({ url, kind: "repo", title: "acme/skills", text: "Skills", outlinks: [], meta: {} }),
  });
  const store = new Store(":memory:");
  store.seedFolders(DEFAULT_CATEGORIES);
  const original = store.upsert({
    url: "https://github.com/acme/skills",
    aliases: [],
    title: "My edited title",
    judgement: { isAiTool: 1, category: "other", kind: "repo", worth: "must-see", engine: "rules", confidence: 1 },
    summary: null,
    flags: [],
    source: "acme",
  });
  store.setFavorite(original.id, true);
  const pipeline = new Pipeline({ store, categories: DEFAULT_CATEGORIES });
  for (const [platform, url] of [
    ["telegram", "https://social-fixture.test/one"],
    ["discord", "https://social-fixture.test/two"],
  ] as const) {
    const result = await pipeline.ingest(url, { platform, chatId: "room", note: `from ${platform}` });
    assert.equal(result.item.id, original.id);
    assert.equal(store.findByUrl(url)?.id, original.id);
  }
  assert.equal(store.get(original.id)?.title, "My edited title");
  assert.equal(store.get(original.id)?.worth, "must-see");
  assert.equal(store.get(original.id)?.favorite, true);
  assert.deepEqual(
    store.shareTimeline(original.id).map((s) => s.sourceUrl),
    ["https://social-fixture.test/two", "https://social-fixture.test/one"],
  );
  store.close();
});

test("concurrent posts about the same repo retain both shares without replacing the first summary", async () => {
  registerExtractor({
    name: "concurrent-post",
    matches: (u) => u.startsWith("https://concurrent-fixture.test/"),
    extract: async (url) => ({ url, kind: "post", title: "post", text: "A useful tool", meta: {}, outlinks: ["https://github.com/acme/concurrent"] }),
  });
  registerExtractor({
    name: "concurrent-repo",
    matches: (u) => u === "https://github.com/acme/concurrent",
    extract: async (url) => ({ url, kind: "repo", title: "repo", text: "A useful tool", meta: {}, outlinks: [] }),
  });
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const llm: LlmProvider = {
    label: "fixture",
    async complete() {
      const number = ++arrived;
      if (number === 2) release();
      await gate;
      return {
        name: `summary ${number}`,
        one_liner: "x",
        highlights: [],
        use_cases: [],
        tags: [],
        primary_url: "",
        mentions: [],
        ai_tool: true,
        category: "other",
        kind: "repo",
        worth: "normal",
      } as any;
    },
  };
  const store = new Store(":memory:");
  store.seedFolders(DEFAULT_CATEGORIES);
  const pipeline = new Pipeline({ store, categories: DEFAULT_CATEGORIES, summarizer: new Summarizer(llm, "English") });
  const urls = ["https://concurrent-fixture.test/one", "https://concurrent-fixture.test/two"];
  const results = await Promise.all(urls.map((url) => pipeline.ingest(url, { platform: "test", chatId: "room" })));
  assert.equal(results[0]!.item.id, results[1]!.item.id);
  assert.equal(results[0]!.item.summary?.name, results[1]!.item.summary?.name);
  assert.deepEqual(new Set(store.shareTimeline(results[0]!.item.id).map((s) => s.sourceUrl)), new Set(urls));
  store.close();
});

test("blocked domains are refused, and rules reach the model's instructions", async () => {
  const { createDriftnet, BlockedUrl } = await import("../src/index.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const env: NodeJS.ProcessEnv = { DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-rules-")), DRIFTNET_JUDGE: "off", DRIFTNET_BLOCK_DOMAINS: "*.spam.test, Bad.test" };
  const dn = createDriftnet(env);
  await assert.rejects(dn.pipeline.ingest("https://bad.test/x", { platform: "http", chatId: "t" }), BlockedUrl);
  await assert.rejects(dn.pipeline.ingest("https://www.spam.test/x", { platform: "http", chatId: "t" }), BlockedUrl);
  assert.deepEqual(await dn.pipeline.ingestMessage("see https://bad.test/y", { platform: "http", chatId: "t" }), [], "a chat message just skips it");
  // Settings change at runtime: the block list goes away without a restart.
  env.DRIFTNET_BLOCK_DOMAINS = "";
  dn.reconfigure(env);
  await assert.doesNotReject(
    dn.pipeline.ingest("https://bad.test/x", { platform: "http", chatId: "t" }).catch((e) => {
      if (e instanceof BlockedUrl && /settings/.test(e.message)) throw e;
    }),
  );
});
