import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { extractWeb } from "../src/extractors/web.ts";

test("web pages ask for Markdown first and use it when the server sends it", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(String(req.headers.accept));
    if (req.url === "/md") {
      return res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" })
        .end("# Agent Friendly Page\n\nThis paragraph is long enough to be kept in the digest of the page.\n\n## Part two\n\nAnother paragraph that is long enough to be kept as well, with a link to https://example.org/more.\n");
    }
    res.writeHead(200, { "content-type": "text/html" }).end("<html><head><title>Plain HTML</title><meta property='og:title' content='Plain HTML'></head><body><p>hello world this is a body</p></body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  process.env.DRIFTNET_ALLOW_PRIVATE_URLS = "1";
  try {
    const md = await extractWeb(`http://127.0.0.1:${port}/md`);
    assert.equal(md?.title, "Agent Friendly Page");
    assert.equal(md?.kind, "article");
    assert.match(md!.text, /long enough to be kept/);
    assert.deepEqual(md?.outlinks, ["https://example.org/more"]);
    const html = await extractWeb(`http://127.0.0.1:${port}/html`);
    assert.equal(html?.title, "Plain HTML");
    assert.ok(seen.every((a) => a.startsWith("text/markdown, text/html;q=0.9")), seen.join("|"));
  } finally {
    delete process.env.DRIFTNET_ALLOW_PRIVATE_URLS;
    server.close();
  }
});

test("a loopback address is still refused without the private-URL override (safeFetch is not bypassed)", async () => {
  const server = createServer((_, res) => res.writeHead(200, { "content-type": "text/markdown" }).end("# x"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    await assert.rejects(() => extractWeb(`http://127.0.0.1:${port}/`));
  } finally { server.close(); }
});
