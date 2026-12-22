import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectJsRuntime, readVideo, videoTools, ytdlpReason, type RunResult, type SpawnFn } from "../src/extractors/video.ts";

function binDir(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "dn-bin-"));
  for (const n of names) {
    writeFileSync(join(dir, n), "#!/bin/sh\n");
    chmodSync(join(dir, n), 0o755);
  }
  return dir;
}

test("js runtime: deno is yt-dlp's default (no flag); node and bun are named explicitly", () => {
  assert.deepEqual(detectJsRuntime({ PATH: binDir("deno", "node") }, null), { name: "deno" });
  assert.deepEqual(detectJsRuntime({ PATH: binDir("node", "bun") }, null), { name: "node", flag: "node" });
  assert.deepEqual(detectJsRuntime({ PATH: binDir("bun") }, null), { name: "bun", flag: "bun" });
  assert.equal(detectJsRuntime({ PATH: binDir() }, null), undefined);
  // No node on PATH, but driftnet itself runs on one.
  assert.deepEqual(detectJsRuntime({ PATH: binDir() }, "/opt/n/bin/node"), { name: "node", flag: "node:/opt/n/bin/node" });
  assert.equal(detectJsRuntime({ PATH: binDir() }, "/usr/bin/bun"), undefined);
});

test("js runtime: DRIFTNET_YTDLP_JS_RUNTIME overrides or turns it off", () => {
  const PATH = binDir("deno");
  assert.equal(detectJsRuntime({ PATH, DRIFTNET_YTDLP_JS_RUNTIME: "off" }, "/x/node"), undefined);
  assert.deepEqual(detectJsRuntime({ PATH, DRIFTNET_YTDLP_JS_RUNTIME: "node:/custom/node" }), { name: "node", flag: "node:/custom/node" });
  assert.deepEqual(detectJsRuntime({ PATH, DRIFTNET_YTDLP_JS_RUNTIME: "bun" }), { name: "bun", flag: "bun" });
  assert.equal(detectJsRuntime({ PATH, DRIFTNET_YTDLP_JS_RUNTIME: "ruby" }), undefined);
});

test("videoTools reports the runtime only next to yt-dlp", () => {
  const withYt = videoTools({ PATH: binDir("yt-dlp", "node") });
  assert.deepEqual(withYt.jsRuntime, { name: "node", flag: "node" });
  assert.equal(videoTools({ PATH: binDir("node") }).jsRuntime, undefined);
});

test("yt-dlp is started with --js-runtimes node, and a missing-runtime failure reads clearly", async () => {
  const calls: string[][] = [];
  const spawn: SpawnFn = async (_bin, args): Promise<RunResult> => {
    calls.push(args);
    return { code: 1, stdout: "", stderr: "ERROR: [youtube] abc: n challenge solving failed", timedOut: false };
  };
  const dir = mkdtempSync(join(tmpdir(), "dn-vid-"));
  const reading = await readVideo("https://www.youtube.com/watch?v=abcdefghijk", "", dir, {
    spawn,
    env: {},
    tools: { ytdlp: "/t/yt-dlp", jsRuntime: { name: "node", flag: "node" } },
  });
  const i = calls[0]!.indexOf("--js-runtimes");
  assert.ok(i >= 0 && calls[0]![i + 1] === "node");
  assert.match(reading.reason ?? "", /could not solve YouTube's player challenge with node/);
  assert.equal(reading.sections.length, 0, "degrades to the existing no-transcript flow");

  calls.length = 0;
  await readVideo("https://www.youtube.com/watch?v=abcdefghijk", "", dir, { spawn, env: {}, tools: { ytdlp: "/t/yt-dlp", jsRuntime: { name: "deno" } } });
  assert.ok(!calls[0]!.includes("--js-runtimes"), "deno needs no flag");
});

test("ytdlpReason leaves unrelated lines alone", () => {
  assert.equal(ytdlpReason("HTTP Error 429", undefined), "HTTP Error 429");
  assert.match(ytdlpReason("No supported JavaScript runtime could be found", undefined), /needs a JavaScript runtime/);
});
