import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { extractWeb, hackerNewsComment } from "../src/extractors/web.ts";

test("web pages ask for Markdown first and use it when the server sends it", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(String(req.headers.accept));
    if (req.url === "/md") {
      return res
        .writeHead(200, { "content-type": "text/markdown; charset=utf-8" })
        .end(
          "# Agent Friendly Page\n\nThis paragraph is long enough to be kept in the digest of the page.\n\n## Part two\n\nAnother paragraph that is long enough to be kept as well, with a link to https://example.org/more.\n",
        );
    }
    res
      .writeHead(200, { "content-type": "text/html" })
      .end("<html><head><title>Plain HTML</title><meta property='og:title' content='Plain HTML'></head><body><p>hello world this is a body</p></body></html>");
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
    assert.ok(
      seen.every((a) => a.startsWith("text/markdown, text/html;q=0.9")),
      seen.join("|"),
    );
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
  } finally {
    server.close();
  }
});

test("Hacker News comments exclude navigation and other comments but retain links in the requested comment", () => {
  const html = `<a href="https://ycombinator.com/apply">Apply</a>
    <tr id="123" class="athing"><td><div class="comment"><div class="commtext c00">
      Is <a href="https://example.org/tool">this tool</a> useful? <div>More &amp; details.</div>
    </div></div></td></tr>
    <tr id="456"><td><div class="commtext">Unrelated <a href="https://other.example/">reply</a></div></td></tr>`;
  assert.deepEqual(hackerNewsComment(html, "https://news.ycombinator.com/item?id=123"), {
    text: "Is this tool useful? More & details.",
    links: ["https://example.org/tool"],
  });
  assert.equal(hackerNewsComment(html, "https://news.ycombinator.com/item?id=789"), null);
  assert.equal(hackerNewsComment(html, "https://example.com/item?id=123"), null);
  assert.equal(hackerNewsComment(`<tr id="123"><td>Story</td></tr>${html}`, "https://news.ycombinator.com/item?id=123"), null);
});
