// One version, many files. apps/server/package.json is the source of truth.
//   node scripts/version.mjs --check    # fail if any file disagrees (CI runs this)
//   node scripts/version.mjs 2.2.0      # write the new version everywhere
// Edits are textual so each file keeps its own formatting.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const JSON_VERSION = /("version":\s*")[^"]+(")/g;

/** Each file, the pattern that finds its version(s), and how many it must hold. */
const FILES = [
  { path: "apps/server/package.json", pattern: JSON_VERSION, count: 1 },
  { path: "server.json", pattern: JSON_VERSION, count: 2 },
  { path: ".claude-plugin/plugin.json", pattern: JSON_VERSION, count: 1 },
  { path: ".claude-plugin/marketplace.json", pattern: JSON_VERSION, count: 1 },
  { path: "apps/chrome-extension/manifest.json", pattern: JSON_VERSION, count: 1 },
  { path: "apps/desktop/src-tauri/tauri.conf.json", pattern: JSON_VERSION, count: 1 },
  // Only the [package] version: dependency versions sit inside inline tables, never at line start.
  { path: "apps/desktop/src-tauri/Cargo.toml", pattern: /^(version = ")[^"]+(")/gm, count: 1 },
];

const arg = process.argv[2];
if (!arg || (arg !== "--check" && !/^\d+\.\d+\.\d+$/.test(arg))) {
  console.error("usage: node scripts/version.mjs --check | <major.minor.patch>");
  process.exit(2);
}

const read = (path) => readFileSync(join(root, path), "utf8");
const found = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[0].slice(m[1].length, -m[2].length));
const target = arg === "--check" ? JSON.parse(read("apps/server/package.json")).version : arg;

const problems = [];
const texts = new Map();
for (const { path, pattern, count } of FILES) {
  const text = read(path);
  texts.set(path, text);
  const versions = found(text, pattern);
  if (versions.length !== count) problems.push(`${path}: expected ${count} version field(s), found ${versions.length}`);
  // The extension may add a fourth number for a store update of its own between releases (2.1.3.1).
  else if (arg === "--check")
    for (const v of versions) if (v !== target && !(path.startsWith("apps/chrome-extension/") && v.startsWith(`${target}.`))) problems.push(`${path}: ${v}, expected ${target}`);
}

// Nothing is written unless every file has the fields it should.
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
if (arg !== "--check") for (const { path, pattern } of FILES) writeFileSync(join(root, path), texts.get(path).replace(pattern, `$1${target}$2`));
console.log(arg === "--check" ? `all version fields are ${target}` : `version set to ${target} in ${FILES.length} files`);
