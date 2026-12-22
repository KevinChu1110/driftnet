import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Every locale must carry the same keys as zh-TW (the reference) and as the inline English table in index.html,
// otherwise the page silently falls back to English for the missing strings (security help included).
const PUBLIC = new URL("../public/", import.meta.url);
const LOCALES = ["zh-TW", "zh-CN", "ja", "ko", "es"] as const;
// Keys that intentionally exist in only some locales. Empty on purpose: add a key here with a reason, don't just skip.
const ALLOWED_MISSING: Record<string, string[]> = {};

type Flat = Record<string, unknown>;
function flat(o: Record<string, unknown>, prefix = "", out: Flat = {}): Flat {
  for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === "object" && !Array.isArray(v)) flat(v as Record<string, unknown>, `${prefix}${k}.`, out);
    else out[`${prefix}${k}`] = v;
  }
  return out;
}

function inlineEnglish(): Flat {
  const html = fs.readFileSync(new URL("index.html", PUBLIC), "utf8");
  const start = html.indexOf("  const STRINGS = {");
  const open = html.indexOf("{", html.indexOf("    en: {", start));
  let depth = 0,
    end = open;
  for (; end < html.length; end++) {
    if (html[end] === "{") depth++;
    else if (html[end] === "}" && --depth === 0) break;
  }
  return flat(vm.runInNewContext(`(${html.slice(open, end + 1)})`) as Record<string, unknown>);
}

const load = async (code: string) => flat((await import(new URL(`locales/${code}.js`, PUBLIC).href)).default as Record<string, unknown>);
const placeholders = (v: unknown) =>
  typeof v === "string"
    ? [...v.matchAll(/\{(\w+)\}/g)]
        .map((m) => m[1]!)
        .sort()
        .join(",")
    : "";

test("every locale has the same keys as zh-TW and the inline English table", async () => {
  const en = inlineEnglish();
  const ref = await load("zh-TW");
  const missingEn = Object.keys(en).filter((k) => !(k in ref));
  const extraEn = Object.keys(ref).filter((k) => !(k in en));
  assert.deepEqual(missingEn, [], "zh-TW lacks keys the English table has");
  assert.deepEqual(extraEn, [], "zh-TW has keys the English table lacks");
  for (const code of LOCALES.filter((c) => c !== "zh-TW")) {
    const l = await load(code);
    const allowed = new Set(ALLOWED_MISSING[code] ?? []);
    const missing = Object.keys(ref).filter((k) => !(k in l) && !allowed.has(k));
    const extra = Object.keys(l).filter((k) => !(k in ref));
    assert.deepEqual(missing, [], `${code} is missing keys (translate them or whitelist with a reason)`);
    assert.deepEqual(extra, [], `${code} has keys zh-TW does not`);
    // Same kind of value, and the same {placeholders} / function arity, so a translation can't break a template.
    for (const k of Object.keys(ref)) {
      if (!(k in l)) continue;
      assert.equal(typeof l[k], typeof ref[k], `${code}: ${k} changed type`);
      if (typeof ref[k] === "function") assert.equal((l[k] as Function).length, (ref[k] as Function).length, `${code}: ${k} arity`);
      else assert.equal(placeholders(l[k]), placeholders(ref[k]), `${code}: ${k} placeholders`);
    }
  }
});
