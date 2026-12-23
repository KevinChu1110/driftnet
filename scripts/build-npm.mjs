// Builds the `driftnet` npm package into dist/npm: one bundled file plus the
// web page's assets. Runtime libraries stay as normal dependencies.
//   node scripts/build-npm.mjs && (cd dist/npm && npm pack)   # try it: npx ./driftnet-x.y.z.tgz
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist/npm");
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));
const rootPkg = read("package.json");
const server = read("apps/server/package.json");
const core = read("packages/core/package.json");
const version = process.env.VERSION ?? server.version;

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const dependencies = Object.fromEntries(Object.entries({ ...core.dependencies, ...server.dependencies }).filter(([name]) => !name.startsWith("@driftnet/")));
await build({
  entryPoints: [join(root, "apps/server/src/cli.ts")],
  outfile: join(out, "dist/driftnet.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: Object.keys(dependencies),
  define: { "process.env.DRIFTNET_VERSION": JSON.stringify(version) },
  // Preserve copyright attribution & require shim in the distributed bundle.
  banner: {
    js: `/*! driftnet v${version} | Copyright (c) 2026 Kevin Chu (KevinChu1110) | https://github.com/KevinChu1110/driftnet | SPDX-License-Identifier: MIT */\nimport { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);`,
  },
  logLevel: "warning",
});
// The bin is a plain-JS shim that checks Node before loading the bundle (which needs node:sqlite).
writeFileSync(
  join(out, "dist/cli.mjs"),
  `#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
  console.error(\`driftnet needs Node 22.19 or newer (you have \${process.versions.node}). Install it with nvm install 22 or from nodejs.org.\`);
  process.exit(1);
}
await import("./driftnet.mjs");
`,
  { mode: 0o755 },
);
cpSync(join(root, "apps/server/public"), join(out, "public"), { recursive: true });
for (const f of ["LICENSE", "NOTICE", ".env.example"]) cpSync(join(root, f), join(out, f));
// npmjs.com can't see the repo's assets/ folder: point images and links at GitHub. Only one README goes in: with
// README.zh-TW.md also in the package, npm showed that one on the package page.
writeFileSync(
  join(out, "README.md"),
  readFileSync(join(root, "README.md"), "utf8")
    .replace(/(src|srcset|href)="(assets\/[^"]+)"/g, '$1="https://raw.githubusercontent.com/KevinChu1110/driftnet/main/$2"')
    .replace(/\]\((?!https?:|#)([^)]+)\)/g, "](https://github.com/KevinChu1110/driftnet/blob/main/$1)"),
);
cpSync(join(root, "examples"), join(out, "examples"), { recursive: true });
// `driftnet init` copies this into ~/.claude/skills/.
cpSync(join(root, "skills/driftnet"), join(out, "skills/driftnet"), { recursive: true });
writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: "driftnet",
      version,
      // The official MCP Registry checks this against server.json.
      mcpName: "io.github.KevinChu1110/driftnet",
      description: rootPkg.description,
      license: rootPkg.license,
      type: "module",
      bin: { driftnet: "dist/cli.mjs" },
      files: ["dist", "public", "examples", "skills", "LICENSE", "NOTICE", ".env.example"],
      engines: rootPkg.engines,
      repository: { type: "git", url: "git+https://github.com/KevinChu1110/driftnet.git" },
      homepage: "https://github.com/KevinChu1110/driftnet#readme",
      bugs: { url: "https://github.com/KevinChu1110/driftnet/issues" },
      keywords: [
        "ai",
        "links",
        "bookmarks",
        "chatbot",
        "discord",
        "telegram",
        "slack",
        "line",
        "mcp",
        "agents",
        "mcp-server",
        "model-context-protocol",
        "claude",
        "llm",
        "self-hosted",
        "sqlite",
        "knowledge-base",
        "read-later",
        "chrome-extension",
      ],
      dependencies,
    },
    null,
    2,
  ) + "\n",
);
console.log(`dist/npm: driftnet@${version}`);
