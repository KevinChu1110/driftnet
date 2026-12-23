import assert from "node:assert/strict";
import { test } from "node:test";
import { createDriftnet, type Driftnet, type LlmProvider } from "@driftnet/core";
import { buildToolkit } from "../src/toolkit.ts";

test("toolkit proposes only unique clean catalogue cards and does not change them", async () => {
  const dn = createDriftnet({ DRIFTNET_DB: ":memory:", DRIFTNET_JUDGE: "off" });
  const judgement = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "rules" as const, confidence: 1 };
  const item = dn.store.upsert({ url: "https://example.com/tool", title: "Tool", aliases: [], judgement, summary: null, flags: [], source: "example.com" });
  let calls = 0;
  const llm: LlmProvider = {
    label: "test",
    async complete(req) {
      calls++;
      assert.match(req.user, /Tool/);
      return req.schema.parse({
        steps: [
          { itemId: item.id, role: "Search", reason: "Useful", limitation: "Unknown" },
          { itemId: item.id, role: "Duplicate", reason: "Duplicate", limitation: "Unknown" },
          { itemId: 9999, role: "Invented", reason: "No", limitation: "Unknown" },
        ],
      });
    },
  };
  const withModel: Driftnet = { ...dn, llm };
  const result = await buildToolkit(withModel, "find documents", "English");
  assert.equal(calls, 1);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0]!.url, item.url);
  assert.equal(dn.store.get(item.id)?.title, "Tool");
  dn.store.close();
});

test("toolkit requires a model and an eligible card", async () => {
  const dn = createDriftnet({ DRIFTNET_DB: ":memory:", DRIFTNET_JUDGE: "off" });
  await assert.rejects(() => buildToolkit(dn, "task", "English"), /needs an AI model/);
  dn.store.close();
});
