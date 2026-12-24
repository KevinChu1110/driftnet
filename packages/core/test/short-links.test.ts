import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { canonicalize, type LlmProvider, Pipeline, Store, Summarizer } from "../src/index.ts";
import { runPackImport } from "../src/import.ts";
import { buildPack, parsePack } from "../src/pack.ts";
import { fetchText } from "../src/extractors/http.ts";
import { isSocial } from "../src/extractors/web.ts";

test("share short links are followed to the final page, which then canonicalises without tracking", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/xhs") return res.writeHead(302, { location: "/explore/66aa?xsec_token=ABC&xsec_source=pc_share&apptime=1&share_id=9" }).end();
    if (req.url === "/dy") return res.writeHead(301, { location: "/video/7300?_r=1&u_code=x&utm_source=copy" }).end();
    res.setHeader("content-type", "text/html").end("<title>post</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  process.env.DRIFTNET_ALLOW_PRIVATE_URLS = "1";
  try {
    const xhs = await fetchText(`http://127.0.0.1:${port}/xhs`);
    assert.equal(new URL(xhs.url).pathname, "/explore/66aa", "redirect followed to the final URL");
    assert.equal(canonicalize(xhs.url.replace("127.0.0.1", "www.xiaohongshu.com")), `https://xiaohongshu.com:${port}/explore/66aa?xsec_source=pc_share&xsec_token=ABC`);
    const dy = await fetchText(`http://127.0.0.1:${port}/dy`);
    assert.equal(new URL(dy.url).pathname, "/video/7300");
  } finally {
    delete process.env.DRIFTNET_ALLOW_PRIVATE_URLS;
    server.close();
  }
});

test("Xiaohongshu and Douyin are login-walled social hosts", () => {
  for (const u of ["https://www.xiaohongshu.com/explore/1", "https://xhslink.com/a/b", "https://v.douyin.com/abc/", "https://vm.tiktok.com/Z1/", "https://vt.tiktok.com/Z2/"]) {
    assert.equal(isSocial(u), true, u);
  }
});

test("a page that only answers over http opens at its http address, and is still one card", async () => {
  // Plain http on this port: the https attempt fails in the handshake, as on a router or an old site.
  const server = createServer((_req, res) => res.setHeader("content-type", "text/html").end("<title>My router</title><p>Zebra status page of the router at home</p>"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = new Store(":memory:");
  store.seedFolders({ other: "o" });
  const answer = {
    name: "Router",
    one_liner: "status",
    highlights: [],
    use_cases: [],
    tags: [],
    primary_url: `https://${at}/status`,
    mentions: [],
    ai_tool: true,
    category: "other",
    kind: "product",
    worth: "normal",
  };
  const llm: LlmProvider = { label: "fixture", complete: async () => answer as any };
  const p = new Pipeline({ store, categories: { other: "o" }, summarizer: new Summarizer(llm, "English") });
  process.env.DRIFTNET_ALLOW_PRIVATE_URLS = "1";
  try {
    const { item } = (await p.ingestMessage(`http://${at}/status`, { platform: "t", chatId: "c" }))[0]!;
    assert.equal(item.url, `http://${at}/status`);
    assert.equal(item.summary!.primaryUrl, `http://${at}/status`, "the model is told the https form; the link shown is the one that works");
    for (const same of [`https://${at}/status`, `http://${at}/status/`]) assert.equal((await p.ingestMessage(same, { platform: "t", chatId: "c" }))[0]!.item.id, item.id);
    assert.equal(store.itemCount(), 1);
    assert.equal(store.findByUrl(item.url)!.id, item.id, "by the address on the card");
    assert.deepEqual(
      store.list({ q: `http://${at}` }).map((i) => i.id),
      [item.id],
    );
    // An unread page says nothing about http or https; a page read over https does.
    const again = {
      title: "r",
      judgement: { isAiTool: 1, category: "other", kind: "product" as const, worth: "normal" as const, engine: "llm" as const, confidence: 1 },
      summary: null,
      flags: [],
      source: "s",
    };
    assert.equal(store.refreshItem(item.id, again)!.url, `http://${at}/status`);
    assert.equal((await p.refresh(item.id))!.url, `http://${at}/status`);
    assert.equal(store.refreshItem(item.id, { ...again, httpOnly: false })!.url, `https://${at}/status`);
  } finally {
    delete process.env.DRIFTNET_ALLOW_PRIVATE_URLS;
    server.close();
  }
});

test("a shared pack keeps an http address", () => {
  const judgement = { isAiTool: 1, category: "other", kind: "product" as const, worth: "normal" as const, engine: "llm" as const, confidence: 1 };
  const from = new Store(":memory:");
  from.seedFolders({ other: "o" });
  from.upsert({ url: "https://plain.example/", aliases: [], title: "Plain", judgement, summary: null, flags: [], source: "s", httpOnly: true });
  from.upsert({ url: "https://tls.example/", aliases: [], title: "Tls", judgement, summary: null, flags: [], source: "s", httpOnly: false });
  const parsed = parsePack(JSON.stringify(buildPack(from, "other", { label: (id) => id })));
  assert.deepEqual(
    parsed.pack.items.map((i) => i.url),
    ["http://plain.example/", "https://tls.example/"],
  );
  const to = new Store(":memory:");
  to.seedFolders({ other: "o" });
  runPackImport(to, parsed, { total: 2, done: 0, added: 0, already: 0, failed: 0, errors: [] } as never);
  assert.equal(to.findByUrl("https://plain.example/")!.url, "http://plain.example/");
  assert.equal(to.findByUrl("https://tls.example/")!.url, "https://tls.example/");
});
