import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(root + path, "utf8");
const PAGES = ["site/index.html", "site/privacy.html", "site/terms.html"];

test("the extension is versioned with the server (the store package refuses to build otherwise)", () => {
  const manifest = JSON.parse(read("apps/chrome-extension/manifest.json")) as { version: string };
  const server = JSON.parse(read("apps/server/package.json")) as { version: string };
  assert.equal(manifest.version, server.version, "bump apps/chrome-extension/manifest.json with apps/server/package.json");
});

test("the website loads nothing from another host, and everything it names is published", () => {
  const build = read("scripts/build-site.mjs");
  for (const page of PAGES) {
    const html = read(page);
    assert.doesNotMatch(html, /<(?:link|script|img|source)\b[^>]*\b(?:href|src)="https?:\/\/[^"]*\.(?:css|js|woff2?|png|jpe?g|gif|svg)"/i, `${page} loads a file from another host`);
    assert.doesNotMatch(html, /@import|url\(\s*["']?https?:/i, `${page} pulls a stylesheet or font from another host`);
    for (const [, asset] of html.matchAll(/\b(?:href|src|content)="(assets\/[^"#?]+)"/g)) {
      const name = asset!.slice("assets/".length);
      assert.ok(existsSync(`${root}site/${asset}`) || build.includes(`"${name}"`) || build.includes(`assets/${name}"`), `${page}: ${asset} is not copied by scripts/build-site.mjs`);
    }
    assert.match(html, /<link rel="stylesheet" href="fonts\/fonts\.css">/, `${page} uses the site's own fonts`);
  }
  const css = read("site/fonts/fonts.css");
  const files = [...css.matchAll(/url\(\.\/(files\/[^)]+)\)/g)].map((m) => m[1]!);
  assert.equal(files.length, 4);
  for (const file of files) assert.ok(existsSync(`${root}site/fonts/${file}`), `${file} is missing`);
  assert.ok(existsSync(`${root}site/fonts/LICENSE-bricolage-grotesque.txt`) && existsSync(`${root}site/fonts/LICENSE-jetbrains-mono.txt`), "the fonts ship with their licences");
  assert.match(build, /"site\/fonts"/, "the build publishes the fonts");
  assert.match(build, /"site\/assets"/, "the build publishes the landing page's own icons");
});
