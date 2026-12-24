import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { test } from "node:test";
import { extractWeb } from "../src/extractors/web.ts";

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
