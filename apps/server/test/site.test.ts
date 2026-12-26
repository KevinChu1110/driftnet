import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(root + path, "utf8");
const PAGES = ["site/layout.html", "site/index.html", "site/privacy.html", "site/terms.html", "site/zh-TW/privacy.html", "site/zh-TW/terms.html"];

test("the extension is versioned with the server (the store package refuses to build otherwise)", () => {
  const manifest = JSON.parse(read("apps/chrome-extension/manifest.json")) as { version: string };
  const server = JSON.parse(read("apps/server/package.json")) as { version: string };
  // A fourth number is a store update of the extension alone (2.1.3.1).
  assert.equal(manifest.version.split(".").slice(0, 3).join("."), server.version, "bump apps/chrome-extension/manifest.json with apps/server/package.json");
});

test("the website loads nothing from another host, as its privacy policy says", () => {
  for (const page of PAGES) {
    assert.doesNotMatch(
      read(page),
      /<(?:script|img|source|iframe)\b[^>]*\b(?:src|srcset)="https?:\/\/|<link\b[^>]*\brel="(?:stylesheet|preload|preconnect|icon)"[^>]*\bhref="https?:\/\//i,
      `${page} loads a file from another host`,
    );
  }
  assert.doesNotMatch(read("site/site.css"), /@import|url\(\s*["']?https?:/i, "site.css pulls a file from another host");
});
