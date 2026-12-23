import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { FOLDER_TEMPLATES, parseRules } from "@driftnet/core";
import { Settings, SETTINGS } from "../src/settings.ts";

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

// The settings help repeats facts that live in the code; every language has to repeat them right.
const everyLanguage = async () => [["en", inlineEnglish()] as const, ...(await Promise.all(LOCALES.map(async (c) => [c, await load(c)] as const)))];
const helpOf = (l: Flat, key: string) => (l[`st.labels.${key}`] as string[])[1]!;
const passwordMin = SETTINGS.find((s) => s.key === "DRIFTNET_TOKEN")!.min!;

test("the password help names the server's minimum length in every language", async () => {
  for (const [code, l] of await everyLanguage()) assert.deepEqual((l["st.passwordHelp"] as string).match(/\d+/g), [String(passwordMin)], code);
});

test("the rules-file example files into a folder the default template has", async () => {
  for (const [code, l] of await everyLanguage()) {
    const example = /\S+ -> \S+$/.exec(helpOf(l, "DRIFTNET_JUDGE_RULES"))?.[0] ?? "";
    const { rules, errors } = parseRules(example);
    assert.deepEqual([rules.length, errors], [1, []], `${code}: "${example}" is a rule`);
    assert.ok(rules[0]!.folder in FOLDER_TEMPLATES.ai, `${code}: no default folder "${rules[0]!.folder}"`);
  }
});

test("the webhook secret help says the timestamp header is signed too", async () => {
  for (const [code, l] of await everyLanguage()) assert.match(helpOf(l, "DRIFTNET_WEBHOOK_SECRET"), /sha256=<.*"<X-Driftnet-Timestamp>\.<[^<>]+>".*>/, code);
});

test("the password hint never approves what the server refuses", () => {
  const html = fs.readFileSync(new URL("index.html", PUBLIC), "utf8");
  const src = html.slice(html.indexOf("// <pw-strength>"), html.indexOf("// </pw-strength>"));
  const { pwRefused, pwStrength } = new Function(`${src}\nreturn { pwRefused, pwStrength };`)() as { pwRefused: (pw: string) => boolean; pwStrength: (pw: string) => string };
  const refusedByServer = (pw: string) => {
    const env = { DRIFTNET_HOME: fs.mkdtempSync(join(tmpdir(), "driftnet-pw-")) };
    try {
      return !new Settings(env, new Set()).update({ DRIFTNET_TOKEN: pw }).length;
    } catch {
      return true;
    }
  };
  const mixed = "aB3-".repeat(60);
  for (const pw of ["12345678", mixed.slice(0, passwordMin - 1), "correct horse battery 9", "correct`Horse`9", mixed.slice(0, 201)]) {
    assert.ok(refusedByServer(pw), pw);
    assert.ok(pwRefused(pw), pw);
    assert.equal(pwStrength(pw), "weak", pw);
  }
  for (const [pw, hint] of [
    ["a".repeat(passwordMin), "weak"],
    ["hunter2hunter", "ok"],
    [mixed.slice(0, passwordMin), "strong"],
    [mixed.slice(0, 200), "strong"],
  ] as const) {
    assert.ok(!refusedByServer(pw), pw);
    assert.ok(!pwRefused(pw), pw);
    assert.equal(pwStrength(pw), hint, pw);
  }
});
