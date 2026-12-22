import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { videoLine } from "../src/cli/commands.ts";

function binDir(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "dn-bin-"));
  for (const n of names) {
    writeFileSync(join(dir, n), "#!/bin/sh\n");
    chmodSync(join(dir, n), 0o755);
  }
  return dir;
}

test("status shows yt-dlp's version and JS runtime, and nothing when yt-dlp is absent", async () => {
  assert.equal(await videoLine({ PATH: binDir("node") }), "");
  const line = await videoLine({ PATH: binDir("yt-dlp", "node") }, async () => "2026.10.26");
  assert.equal(line, "video: yt-dlp 2026.10.26, JS runtime node");
  const none = await videoLine({ PATH: binDir("yt-dlp"), DRIFTNET_YTDLP_JS_RUNTIME: "off" }, async () => "");
  assert.match(none, /yt-dlp \(version unknown\), no JS runtime/);
});
