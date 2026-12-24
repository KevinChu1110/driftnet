import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { test } from "node:test";
import { Agent } from "undici";
import { extractWeb } from "../src/extractors/web.ts";
import { extractYoutube } from "../src/extractors/youtube.ts";

/** Runs `fn` with a site on this computer that answers with `listener`. */
async function withSite(listener: RequestListener, fn: (base: string) => Promise<void>) {
  const server = createServer(listener);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.DRIFTNET_ALLOW_PRIVATE_URLS = "1";
  try {
    await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    delete process.env.DRIFTNET_ALLOW_PRIVATE_URLS;
    server.close();
  }
}

test("an entity with a number no character has stays as written, and the page keeps its title and text", async () => {
  const body = "This paragraph is long enough to be kept in the outline of the page.";
  const pages: Record<string, string> = {
    "/title": `<title>Good &#1114112; &#233;</title><body><p>${body}</p></body>`,
    "/body": `<title>Good</title><body><p>${body} &#99999999; &#xFFFFFFFF; &#x4F60;</p></body>`,
    "/description": `<title>Good</title><meta name="description" content="About &#1114112; it"><body><p>${body}</p></body>`,
  };
  await withSite(
    (req, res) => res.writeHead(200, { "content-type": "text/html" }).end(pages[req.url!]),
    async (base) => {
      const title = await extractWeb(`${base}/title`);
      assert.equal(title?.title, "Good &#1114112; é");
      assert.ok(title?.text.includes(body));
      const text = await extractWeb(`${base}/body`);
      assert.equal(text?.title, "Good");
      assert.ok(text?.text.includes(`${body} &#99999999; &#xFFFFFFFF; 你`), text?.text);
      const description = await extractWeb(`${base}/description`);
      assert.equal(description?.title, "Good");
      assert.ok(description?.text.startsWith("About &#1114112; it"), description?.text);
    },
  );
});

test("a file whose name has a broken percent sign is named after the file all the same", async () => {
  await withSite(
    (_req, res) => res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.7"),
    async (base) => {
      assert.deepEqual([(await extractWeb(`${base}/a/report%E0.pdf`))?.title, (await extractWeb(`${base}/a/r%C3%A9sum%C3%A9.pdf`))?.title], ["report%E0.pdf", "résumé.pdf"]);
      assert.equal((await extractWeb(`${base}/a/100%.pdf`))?.kind, "article");
    },
  );
});

test("YouTube: only links back to YouTube are left out, not every address that mentions it", async (t) => {
  const kept = ["https://github.com/acme/youtube.com-clone", "https://acme.dev/?via=youtube.com", "https://notyoutube.com/x", "https://youtube.com.evil.test/x", "https://github.com/acme/tool"];
  const own = ["https://www.youtube.com/@acme", "https://youtu.be/abcdefghijk", "https://music.youtube.com/watch?v=abcdefghijk"];
  await withSite(
    (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<title>Demo</title><script>var p = {"shortDescription":"${[...own, ...kept].join("\\n")}"}</script>`),
    async (base) => {
      // The address is fixed in the extractor, so the connection is what goes to the local page.
      const dispatch = Agent.prototype.dispatch;
      const asked: string[] = [];
      t.mock.method(Agent.prototype, "dispatch", function (this: Agent, opts: Agent.DispatchOptions, handler: never) {
        asked.push(`${String(opts.origin)}${opts.path}`);
        return dispatch.call(this, { ...opts, origin: base }, handler);
      });
      const digest = await extractYoutube("https://youtube.com/watch?v=abcdefghijk");
      assert.deepEqual(asked, ["https://www.youtube.com/watch?v=abcdefghijk"]);
      assert.deepEqual(digest?.outlinks, kept);
    },
  );
});

test("YouTube: a video that is gone has no title, so the one it was saved under can stand", async (t) => {
  const pages: Record<string, string> = {
    gonegonegon: '<meta name="title" content=""><title> - YouTube</title>',
    plainplain1: "<title>How to bake - YouTube</title>",
    ogogogogog1: '<meta property="og:title" content="Best of - YouTube"><title>Best of - YouTube - YouTube</title>',
  };
  await withSite(
    (req, res) => res.writeHead(200, { "content-type": "text/html" }).end(pages[new URL(req.url!, "http://x").searchParams.get("v")!]),
    async (base) => {
      const dispatch = Agent.prototype.dispatch;
      t.mock.method(Agent.prototype, "dispatch", function (this: Agent, opts: Agent.DispatchOptions, handler: never) {
        return dispatch.call(this, { ...opts, origin: base }, handler);
      });
      const titles = [];
      for (const id of Object.keys(pages)) titles.push((await extractYoutube(`https://youtube.com/watch?v=${id}`))!.title);
      assert.deepEqual(titles, ["https://youtube.com/watch?v=gonegonegon", "How to bake", "Best of - YouTube"]);
    },
  );
});
