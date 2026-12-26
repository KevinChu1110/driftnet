// node --test apps/chrome-extension/test/app.test.mjs
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import test from "node:test";
import { connect, derive, normalizeCode, seal, sendToApp } from "../app.js";

const CODE = "ABCDEFGHJKMNPQRSTUVW";
const ID = "0190a000-0000-7000-8000-000000000001";

test("the code as people type it", () => {
  assert.equal(normalizeCode(" abcd-efgh jkmn–pqrs-tuvw "), CODE);
  assert.equal(normalizeCode("０BCD-EFGH-JKMN-PQRS-TUV1"), "OBCDEFGHJKMNPQRSTUVI");
  for (const bad of ["", "ABCD", `${CODE}A`, "ABCDEFGHJKMNPQRSTUV9"]) assert.equal(normalizeCode(bad), null);
});

test("same token, key and envelope as the app and the server", async () => {
  const { token, key } = await derive(CODE);
  assert.equal(token, "Ob1DqXlA9PVyvgqgqjE0kipY1r02Rd4gR3KsS9rbmjk");
  assert.equal(Buffer.from(key, "base64").toString("hex"), "666b84df6cef290b15feaaed4de7ec9645bb124f608ad7ad34cd14849aeed8d3");
  const sealed = await seal({ url: "https://example.com/海?a=1", title: "標題 🌊" }, ID, key);
  if (process.env.PRINT_VECTOR) console.log(`VECTOR ${sealed}`);
  const raw = Buffer.from(sealed, "base64");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), raw.subarray(0, 12));
  d.setAAD(Buffer.from(`driftnet-browser-v1:${ID}`)).setAuthTag(raw.subarray(-16));
  assert.equal(JSON.parse(Buffer.concat([d.update(raw.subarray(12, -16)), d.final()])).title, "標題 🌊");
});

test("what is sent, and every answer", async (t) => {
  const calls = [];
  let answers = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, ...init });
    const next = answers.shift();
    if (next === "down") throw new TypeError("Failed to fetch");
    return new Response("{}", { status: next });
  });
  answers = [200];
  const { app } = await connect(CODE, "https://x.test");
  answers = ["down", 200];
  assert.equal(await sendToApp(app, { url: "https://a.example/secret", title: "T" }, "https://x.test"), null);
  assert.equal(calls[1].body, calls[2].body, "tried again as the same link");
  assert.ok(!calls[1].body.includes("a.example"));
  for (const [status, error] of [
    [401, "appDisconnected"],
    [409, "appFull"],
    [429, "appSlowDown"],
    [500, "appUnreachable"],
  ]) {
    answers = [status];
    assert.equal(await sendToApp(app, { url: "https://a.example" }, "https://x.test"), error);
  }
  const before = calls.length;
  assert.equal(await sendToApp(app, { url: "chrome://settings" }), "appCantSend");
  assert.deepEqual(await connect("nope"), { error: "appBadCode" });
  assert.equal(calls.length, before, "nothing left the browser");
});
