import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.ts";

test("source groups enforce the 50-card limit and unlink when a card is purged", () => {
  const store = new Store(":memory:");
  const judgement = { isAiTool: 1, category: "other", kind: "post" as const, worth: "normal" as const, engine: "rules" as const, confidence: 1 };
  const ids = Array.from({ length: 51 }, (_, n) =>
    store.upsert({ url: `https://source.example/${n}`, aliases: [], title: String(n), judgement, summary: null, flags: [], source: "s" }).id);
  const first = ids[0]!;
  for (const id of ids.slice(1, 50)) store.linkSources(first, id);
  assert.equal(store.sourceGroupIds(first).length, 50);
  assert.throws(() => store.linkSources(first, ids[50]!), /50 cards/);
  assert.equal(store.sourceGroupIds(first).length, 50);
  const removed = ids[1]!;
  store.setTrashed(removed, true);
  assert.equal(store.purgeItem(removed), true);
  assert.equal(store.sourceGroupIds(first).length, 49);
  assert.equal(store.get(ids[2]!)?.title, "2");
  store.close();
});
