import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createDriftnet } from "@driftnet/core";

// `driftnet mcp` as an agent starts it: its own process, next to a driftnet that keeps the vectors.
const inputs: string[] = [];
const axes = [["oauth", "login", "sso"], ["pdf"]];
const ollama = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { input } = JSON.parse(body || "{}") as { input?: string[] };
    inputs.push(...(input ?? []));
    const embeddings = (input ?? []).map((t) => [...axes.map((w) => w.reduce((n, x) => n + t.toLowerCase().split(x).length - 1, 0)), 0.05]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ embeddings }));
  });
});
await new Promise<void>((ok) => ollama.listen(0, "127.0.0.1", ok));
after(() => ollama.close());

const home = mkdtempSync(join(tmpdir(), "driftnet-stdio-"));
const base = { DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off", DRIFTNET_LOCALE: "en" };
const embed = { DRIFTNET_EMBED_PROVIDER: "ollama", DRIFTNET_EMBED_BASE_URL: `http://127.0.0.1:${(ollama.address() as { port: number }).port}` };
/** What ⚙ Settings does: write the file, then use it. Returns the settings the server now runs with. */
const save = (settings: Record<string, string>) => {
  writeFileSync(
    join(home, ".env"),
    Object.entries(settings)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
  );
  return { ...base, ...settings };
};
const j = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "jev" as const, confidence: 1 };
const sum = (name: string, oneLiner: string) => ({ name, oneLiner, highlights: [], useCases: [], tags: [], primaryUrl: "https://x.test", category: "other", worth: "normal" as const });

test("driftnet mcp finds a card by meaning and sends only the query to the embedder", async () => {
  const dn = createDriftnet(base);
  dn.store.upsert({ url: "https://s.test/1", aliases: [], title: "OAuth kit", judgement: j, summary: sum("OAuth kit", "oauth flows"), flags: [], source: "s" });
  dn.store.upsert({ url: "https://s.test/2", aliases: [], title: "PDF tool", judgement: j, summary: sum("PDF tool", "pdf pages"), flags: [], source: "s" });
  await dn.semantic.configure(save(embed));
  await dn.semantic.idle();
  assert.equal(inputs.length, 2);

  const client = new Client({ name: "t", version: "0" });
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", cli, "mcp"], env: { PATH: process.env.PATH ?? "", HOME: home, ...base }, stderr: "ignore" }));
  const search = async (query: string) => {
    const r = (await client.callTool({ name: "driftnet_search_items", arguments: { query } })) as { structuredContent?: { items: { id: number }[] } };
    return r.structuredContent?.items.map((i) => i.id);
  };
  try {
    assert.deepEqual(await search("login"), [1]);
    assert.deepEqual(
      inputs.slice(2).map((t) => /login/.test(t)),
      [true],
      "one call, for the query",
    );
    assert.equal(dn.store.vectors.count(), 2);

    // Turned off on the settings page while the agent keeps running: nothing is sent any more.
    await dn.semantic.configure(save({ ...embed, DRIFTNET_EMBED: "off" }));
    assert.deepEqual(await search("sso login"), []);
    assert.equal(inputs.length, 3);

    // Another model: the agent follows without a restart.
    await dn.semantic.configure(save({ ...embed, DRIFTNET_EMBED_MODEL: "other" }));
    await dn.semantic.idle();
    assert.deepEqual(await search("login"), [1]);
  } finally {
    await client.close();
  }
});
