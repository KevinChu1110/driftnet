import { strict as assert } from "node:assert";
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createDriftnet } from "@driftnet/core";
import { addSubscription, encryptPayload, endpointAllowed, pushToAll, removeSubscription, subscriptions, vapidAuthorization, vapidKeys } from "../src/push.ts";

const u = (s: string) => Buffer.from(s, "base64url");

test("push: encryption matches RFC 8291's worked example", () => {
  const body = encryptPayload(
    Buffer.from("When I grow up, I want to be a watermelon"),
    {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    { salt: u("DGv6ra1nlYgDCS1FRnbzlw"), asPrivate: u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") },
  );
  assert.equal(
    body.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

/** What the browser does: decrypt with its own private key. */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const uaPublic = ecdh.getPublicKey();
  const h = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
  const ikm = h(h(auth, ecdh.computeSecret(asPublic)), Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = h(salt, ikm);
  const cek = h(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = h(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
  const data = body.subarray(21 + idlen);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  assert.equal(plain.at(-1), 2, "last-record delimiter");
  return plain.subarray(0, -1).toString("utf8");
}

test("push: subscriptions, VAPID and delivery to the device", async () => {
  const dn = createDriftnet({ DRIFTNET_DB: ":memory:", DRIFTNET_LLM_PROVIDER: "off", DRIFTNET_JUDGE: "off" });
  try {
    const keys = vapidKeys(dn.store);
    assert.deepEqual(vapidKeys(dn.store), keys, "kept, not made again");
    assert.equal(u(keys.publicKey).length, 65);

    // Only the browsers' push services: anything else would make this server post wherever it's told.
    for (const bad of [
      "http://fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://evil.test/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://google.com.evil.test/fcm/send/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user@fcm.googleapis.com/x",
    ]) {
      assert.equal(endpointAllowed(bad), false, bad);
    }
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://jmt17.google.com/fcm/send/abc",
      "https://web.push.apple.com/QG",
      "https://updates.push.services.mozilla.com/wpush/v2/x",
      "https://wns2-par02p.notify.windows.com/w/?token=x",
    ]) {
      assert.equal(endpointAllowed(ok), true, ok);
    }

    const device = createECDH("prime256v1");
    device.generateKeys();
    const auth = Buffer.alloc(16, 7);
    const raw = (endpoint: string) => ({ endpoint, keys: { p256dh: device.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } });
    assert.throws(() => addSubscription(dn.store, raw("https://169.254.169.254/latest"), "x"), /push service/);
    assert.throws(() => addSubscription(dn.store, { endpoint: "https://fcm.googleapis.com/a", keys: { p256dh: "AAAA", auth: "BBBB" } }, "x"), /malformed/);
    addSubscription(dn.store, raw("https://fcm.googleapis.com/fcm/send/phone"), "Phone");
    addSubscription(dn.store, raw("https://web.push.apple.com/gone"), "Old iPad");
    addSubscription(dn.store, raw("https://fcm.googleapis.com/fcm/send/phone"), "Phone again");
    assert.deepEqual(
      subscriptions(dn.store).map((s) => s.label),
      ["Old iPad", "Phone again"],
      "same device refreshed, not doubled",
    );

    // Delivery: the push service gets an encrypted body only the device can read, signed with our VAPID key.
    const seen: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) });
      return new Response(null, { status: url.includes("gone") ? 410 : 201 });
    }) as typeof fetch;
    try {
      const results = await pushToAll(dn.store, { title: "driftnet", body: "8 new this week", url: "/", tag: "digest" });
      assert.deepEqual(
        results.map((r) => [r.label, r.ok]),
        [
          ["Old iPad", false],
          ["Phone again", true],
        ],
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(
      subscriptions(dn.store).map((s) => s.label),
      ["Phone again"],
      "a gone device is forgotten",
    );
    const phone = seen.find((s) => s.url.includes("phone"))!;
    assert.equal(phone.headers["content-encoding"], "aes128gcm");
    assert.deepEqual(JSON.parse(decrypt(phone.body, device.getPrivateKey(), auth)), { title: "driftnet", body: "8 new this week", url: "/", tag: "digest" });
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(phone.headers.authorization!)!;
    assert.equal(m[4], keys.publicKey);
    assert.equal(JSON.parse(u(m[2]!).toString()).aud, "https://fcm.googleapis.com");
    const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: keys.privateJwk.x, y: keys.privateJwk.y }, format: "jwk" });
    assert.ok(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, u(m[3]!)), "VAPID signature checks out");
    assert.equal(vapidAuthorization("https://web.push.apple.com/x", keys).startsWith("vapid t="), true);

    assert.equal(removeSubscription(dn.store, "https://fcm.googleapis.com/fcm/send/phone"), true);
    assert.equal(subscriptions(dn.store).length, 0);
  } finally {
    dn.store.close();
  }
});

test("digest: the slot is counted in DRIFTNET_TIMEZONE", async () => {
  const { lastSlot, digestDue } = await import("../src/digest.ts");
  // 09:00 in Taipei (UTC+8) is 01:00 UTC.
  const env = { DRIFTNET_DIGEST: "daily", DRIFTNET_DIGEST_AT: "09:00", DRIFTNET_TIMEZONE: "Asia/Taipei" };
  assert.equal(lastSlot(new Date("2026-12-09T03:00:00Z"), env).toISOString(), "2026-12-09T01:00:00.000Z");
  assert.equal(lastSlot(new Date("2026-12-09T00:30:00Z"), env).toISOString(), "2026-12-08T01:00:00.000Z", "before 09:00 Taipei: yesterday's");
  // Weekly on Monday 09:00 Taipei; 2026-12-07 is a Monday.
  const weekly = { ...env, DRIFTNET_DIGEST: "weekly", DRIFTNET_DIGEST_DAY: "mon" };
  assert.equal(lastSlot(new Date("2026-12-09T03:00:00Z"), weekly).toISOString(), "2026-12-07T01:00:00.000Z");
  // A zone with summer time: 09:00 in New York is 14:00 UTC in winter, 13:00 in summer.
  const ny = { ...env, DRIFTNET_TIMEZONE: "America/New_York" };
  assert.equal(lastSlot(new Date("2026-12-09T20:00:00Z"), ny).toISOString(), "2026-12-09T14:00:00.000Z");
  assert.equal(lastSlot(new Date("2026-07-09T20:00:00Z"), ny).toISOString(), "2026-07-09T13:00:00.000Z");
  assert.equal(digestDue(new Date("2026-12-09T01:05:00Z"), env, new Date("2026-12-08T01:00:30Z")), true);
  assert.equal(digestDue(new Date("2026-12-09T00:55:00Z"), env, new Date("2026-12-08T01:00:30Z")), false);
});

test("digest: goes to devices with notifications on, even with no chat target", async () => {
  const { runDigest } = await import("../src/digest.ts");
  const dn = createDriftnet({ DRIFTNET_DB: ":memory:", DRIFTNET_LLM_PROVIDER: "off", DRIFTNET_JUDGE: "off" });
  const device = createECDH("prime256v1");
  device.generateKeys();
  const auth = Buffer.alloc(16, 3);
  const realFetch = globalThis.fetch;
  const bodies: Buffer[] = [];
  try {
    const env = { DRIFTNET_DIGEST: "weekly" };
    assert.equal((await runDigest(dn, env)).reason, "empty");
    dn.store.upsert({
      url: "https://example.com/tool",
      aliases: [],
      title: "Toolio",
      judgement: { isAiTool: 1, category: "other", kind: "repo", worth: "must-see", engine: "llm", confidence: 1 },
      summary: { name: "Toolio", oneLiner: "does a thing", highlights: [], useCases: [], tags: [], primaryUrl: "https://toolio.dev" },
      flags: [],
      source: "example.com",
    } as never);
    addSubscription(dn.store, { endpoint: "https://fcm.googleapis.com/fcm/send/p", keys: { p256dh: device.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } }, "Phone");
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(Buffer.from(init.body as Uint8Array));
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    const run = await runDigest(dn, env);
    assert.deepEqual(run.results, [{ target: "push:Phone", ok: true }]);
    const msg = JSON.parse(decrypt(bodies[0]!, device.getPrivateKey(), auth));
    assert.equal(msg.tag, "digest");
    assert.equal(msg.url, "/");
    assert.match(msg.body, /Toolio/);
  } finally {
    globalThis.fetch = realFetch;
    dn.store.close();
  }
});

test("push: the page replaces a browser subscription made with another key, and keeps one made with this key", async () => {
  // subscribeWith lives in the single-file UI; pull it out between its markers and run it on its own.
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const src = html.slice(html.indexOf("// <push-sub>"), html.indexOf("// </push-sub>"));
  const subscribeWith = new Function(`${src}\nreturn subscribeWith;`)() as (manager: unknown, key: Uint8Array) => Promise<{ made: string }>;
  const browser = (made: Uint8Array | null | undefined) => {
    const log: string[] = [];
    const old = made === undefined ? null : { made: "before", options: { applicationServerKey: made && made.buffer }, unsubscribe: async () => log.push("unsubscribe") };
    const manager = { getSubscription: async () => old, subscribe: async (o: { applicationServerKey: Uint8Array }) => (log.push(`subscribe ${o.applicationServerKey.join()}`), { made: "now" }) };
    return { log, manager };
  };
  const key = Uint8Array.from([4, 1, 2]);
  const cases: [string, Uint8Array | null | undefined, string, string[]][] = [
    ["the same key", Uint8Array.from([4, 1, 2]), "before", []],
    ["another key", Uint8Array.from([4, 9, 9]), "now", ["unsubscribe", "subscribe 4,1,2"]],
    ["a browser that doesn't say", null, "now", ["unsubscribe", "subscribe 4,1,2"]],
    ["none yet", undefined, "now", ["subscribe 4,1,2"]],
  ];
  for (const [what, made, want, calls] of cases) {
    const { log, manager } = browser(made);
    assert.equal((await subscribeWith(manager, key)).made, want, what);
    assert.deepEqual(log, calls, what);
  }
});
