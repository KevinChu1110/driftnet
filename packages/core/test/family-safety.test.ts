import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { checkFamilySafety, type FamilySafetyList } from "../src/family-safety.ts";

const list: FamilySafetyList = {
  version: "test-1",
  updatedAt: 100,
  expiresAt: 200,
  adultDomains: ["Adult.Example."],
  scamDomains: ["詐騙.example"],
};

test("family safety checks only provided inputs and never declares a link safe", () => {
  const result = checkFamilySafety({ url: "https://example.com/", now: 150 });
  assert.deepEqual(result.adult, { status: "unknown", signals: [] });
  assert.deepEqual(result.scam, { status: "unknown", signals: [] });
  assert.deepEqual(result.list, { status: "unavailable", version: null });
  assert.deepEqual(result.coverage, {
    textProvided: false,
    textTruncated: false,
    pageFetched: false,
    redirectsChecked: false,
    imagesChecked: false,
  });
});

test("fresh caller-provided lists match domains and subdomains, not suffix lookalikes", () => {
  const adult = checkFamilySafety({ url: "https://sub.adult.example./", list, now: 150 });
  assert.deepEqual(adult.adult, { status: "review", signals: ["adult_domain"] });
  assert.equal(adult.list.status, "active");
  const scam = checkFamilySafety({ url: "https://詐騙.example/", list, now: 150 });
  assert.ok(scam.scam.signals.includes("scam_domain"));
  const lookalike = checkFamilySafety({ url: "https://notadult.example/", list, now: 150 });
  assert.equal(lookalike.adult.status, "unknown");
});

test("expired and future lists do not produce domain matches", () => {
  for (const [now, status] of [
    [99, "not_yet_valid"],
    [200, "expired"],
  ] as const) {
    const result = checkFamilySafety({ url: "https://adult.example/", list, now });
    assert.equal(result.list.status, status);
    assert.equal(result.adult.status, "unknown");
  }
});

test("URL and text signals are reasons to review, not verdicts", () => {
  const result = checkFamilySafety({
    url: "http://user:pass@0x7f000001/",
    title: "Adults only",
    now: 150,
  });
  assert.deepEqual(result.adult, { status: "review", signals: ["adult_phrase"] });
  assert.deepEqual(result.scam.signals, ["url_credentials", "unencrypted_http", "ip_address"]);
  assert.equal(result.coverage.textProvided, true);
  assert.ok(!JSON.stringify(result).includes("user:pass"));
  assert.ok(checkFamilySafety({ url: "https://bit.ly/x" }).scam.signals.includes("shortened_url"));
  assert.ok(checkFamilySafety({ url: "https://例子.example/" }).scam.signals.includes("internationalized_domain"));
  assert.equal(checkFamilySafety({ url: "https://example.com/", title: "x".repeat(10_001) }).coverage.textTruncated, true);
});

test("malformed URLs and lists fail explicitly", () => {
  for (const url of ["not a url", "javascript:alert(1)", "file:///tmp/x"]) {
    assert.throws(() => checkFamilySafety({ url }), TypeError);
  }
  assert.throws(() => checkFamilySafety({ url: "https://example.com", now: NaN }), TypeError);
  assert.throws(
    () =>
      checkFamilySafety({
        url: "https://adult.example",
        now: 150,
        list: { ...list, adultDomains: ["adult.example", "https://bad.example"] },
      }),
    TypeError,
  );
});

test("the browser checker matches the core source", () => {
  const source = fileURLToPath(new URL("../src/family-safety.ts", import.meta.url));
  const output = fileURLToPath(new URL("../../../apps/server/public/family-safety.js", import.meta.url));
  const generated = buildSync({
    entryPoints: [source],
    outfile: output,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
  });
  assert.equal(readFileSync(output, "utf8"), generated.outputFiles[0]!.text, "run pnpm build:family-safety");
});
