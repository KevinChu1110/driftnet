import assert from "node:assert/strict";
import { test } from "node:test";
import { contextualEmbedding, embedText, Semantic, Store } from "../src/index.ts";

const j = { isAiTool: 1, category: "coding", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
const sum = (name: string, oneLiner: string) => ({ name, oneLiner, highlights: [], useCases: [], tags: ["oauth"], primaryUrl: "https://x.test", category: "coding", worth: "normal" as const });
const add = (store: Store, url: string, name: string, oneLiner: string, category = "coding") =>
  store.upsert({ url, aliases: [], title: name, judgement: { ...j, category }, summary: sum(name, oneLiner), flags: [], source: "s" });

/** An OpenAI-style embeddings endpoint that records every text it is asked to embed. */
function stub(texts: string[]) {
  return async (_url: string, init: RequestInit) => {
    const input = (JSON.parse(init.body as string) as { input: string[] }).input;
    texts.push(...input);
    return Response.json({ data: input.map((t, i) => ({ index: i, embedding: [1, t.length % 7, 0.5] })) });
  };
}
const env = (extra: Record<string, string> = {}) => ({
  DRIFTNET_EMBED_PROVIDER: "openai",
  DRIFTNET_EMBED_API_KEY: "k",
  DRIFTNET_EMBED_MODEL: "m",
  DRIFTNET_LOCALE: "en",
  DRIFTNET_EMBED_CONTEXT: "on",
  ...extra,
});

test("embedText: no folder given = the plain text; with one, folder and one-liner lead and the one-liner is not repeated", () => {
  const store = new Store(":memory:");
  const item = add(store, "https://c.test/1", "OAuth kit", "Drop-in login for apps");
  const plain = embedText(item, { includeNote: false });
  assert.match(plain, /^OAuth kit\. Drop-in login for apps\./);
  const ctx = embedText(item, { includeNote: false, folder: "Coding › Auth" });
  assert.match(ctx, /^Coding › Auth: Drop-in login for apps\. OAuth kit\./);
  assert.equal(ctx.split("Drop-in login for apps").length - 1, 1);
  assert.match(embedText(item, { includeNote: false, folder: "" }), /^Drop-in login for apps\. OAuth kit\./, "no folder name, no dangling colon");
  assert.ok(ctx.length <= 400);
});

test("DRIFTNET_EMBED_CONTEXT is opt-in", () => {
  assert.equal(contextualEmbedding({}), false);
  for (const v of ["off", "0", "false", "No", ""]) assert.equal(contextualEmbedding({ DRIFTNET_EMBED_CONTEXT: v }), false, v);
  for (const v of ["on", "1", "true", "Yes"]) assert.equal(contextualEmbedding({ DRIFTNET_EMBED_CONTEXT: v }), true, v);
});

test("when turned on the prefix is used, and a setting change re-embeds every card while the old vectors stay usable meanwhile", async () => {
  const texts: string[] = [];
  const store = new Store(":memory:");
  const dev = store.createFolder({ name: "Dev tools", parent: null });
  const a = add(store, "https://c.test/a", "OAuth kit", "Drop-in login for apps", dev.id);
  // Vectors made the old way (no recipe recorded): plain text.
  const sem = new Semantic(store, { fetch: stub(texts) as never });
  await sem.configure(env({ DRIFTNET_EMBED_CONTEXT: "off" }));
  await sem.idle();
  assert.equal(texts.length, 1);
  assert.ok(!/Coding|coding/.test(texts[0]!) || !texts[0]!.includes(": Drop-in"), "plain text has no folder prefix");
  const plainHash = store.vectors.meta(a.id)!.hash;
  assert.equal(store.getState("embed_recipe"), undefined, "the plain recipe is the baseline and records nothing");

  // Turn the prefix on: the card is queued again and embedded from the new text.
  texts.length = 0;
  await sem.configure(env());
  assert.equal(store.vectors.count(), 1, "the old vector is still there while the new one is computed");
  await sem.idle();
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /^Dev tools: Drop-in login for apps\./, "folder label then the one-liner");
  assert.notEqual(store.vectors.meta(a.id)!.hash, plainHash);
  assert.equal(store.getState("embed_recipe"), "context1");

  // The same setting saved again: nothing is embedded.
  texts.length = 0;
  await sem.configure(env());
  await sem.idle();
  assert.equal(texts.length, 0);

  // Back off: the plain text again.
  await sem.configure(env({ DRIFTNET_EMBED_CONTEXT: "off" }));
  await sem.idle();
  assert.equal(texts.length, 1);
  assert.equal(store.vectors.meta(a.id)!.hash, plainHash);
});

test("a restart with the same recipe re-embeds nothing; moving a card to another folder does", async () => {
  const texts: string[] = [];
  const store = new Store(":memory:");
  const a = add(store, "https://c.test/m", "SQLite viewer", "Browse a database file");
  const first = new Semantic(store, { fetch: stub(texts) as never });
  await first.configure(env());
  await first.idle();
  assert.equal(texts.length, 1);
  const folder = store.createFolder({ name: "Data tools", parent: null });

  texts.length = 0;
  const second = new Semantic(store, { fetch: stub(texts) as never }); // a restart
  await second.configure(env());
  await second.idle();
  assert.equal(texts.length, 0, "same recipe, same text: vectors are kept");

  store.moveItems([a.id], folder.id);
  await second.idle();
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /^Data tools: Browse a database file\./);
});

test("embeddinggemma gets its own query and document prompts through Ollama; other models are untouched", async () => {
  const { ollamaEmbedder } = await import("../src/llm/embed.ts");
  const seen: string[][] = [];
  const f = (async (_u: string, init: RequestInit) => {
    const input = (JSON.parse(init.body as string) as { input: string[] }).input;
    seen.push(input);
    return Response.json({ embeddings: input.map(() => [1, 0, 0]) });
  }) as never;
  const gemma = ollamaEmbedder({ baseUrl: "http://127.0.0.1:11434", model: "embeddinggemma", fetch: f });
  await gemma.embed(["login kit"], "query");
  await gemma.embed(["A login kit"], "document");
  assert.deepEqual(seen, [["task: search result | query: login kit"], ["title: none | text: A login kit"]]);
  seen.length = 0;
  await ollamaEmbedder({ baseUrl: "http://127.0.0.1:11434", model: "bge-m3", fetch: f }).embed(["x"], "query");
  assert.deepEqual(seen, [["x"]]);
});

test("turning the prefix on is finished after a restart halfway", async () => {
  const texts: string[] = [];
  const store = new Store(":memory:");
  for (let i = 0; i < 5; i++) add(store, `https://c.test/${i}`, `Kit ${i}`, "Drop-in login");
  const first = new Semantic(store, { fetch: stub(texts) as never });
  await first.configure(env({ DRIFTNET_EMBED_CONTEXT: "off" }));
  await first.idle();
  let n = 0;
  const failing = async (url: string, init: RequestInit) => (++n > 1 ? new Response("busy", { status: 429 }) : stub(texts)(url, init));
  const second = new Semantic(store, { fetch: failing as never, batch: 2 });
  await second.configure(env());
  await second.idle();
  texts.length = 0;
  const third = new Semantic(store, { fetch: stub(texts) as never });
  await third.configure(env());
  await third.idle();
  assert.equal(texts.length, 3, "the ones not done yet, and only those");
  assert.deepEqual(store.vectors.missing(9), []);
});
