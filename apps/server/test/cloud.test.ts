import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDb, handleProblem } from "../src/cloud/control.ts";
import { COOKIE, blockedInCloud, createFront } from "../src/cloud/front.ts";
import type { Mailer } from "../src/cloud/mail.ts";
import { checkPlatformEnv, CLOUD_SETTINGS, tenantEnv, TenantPool } from "../src/cloud/tenants.ts";

const DOMAIN = "cloud.test";
const APEX = `https://${DOMAIN}`;

const call = (port: number, method: string, host: string, path: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((ok, fail) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers: { host, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("error", fail);
    r.end(body);
  });

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded", origin: APEX };

async function start(opts: { maxOpen?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "driftnet-cloud-"));
  const control = new ControlDb(":memory:");
  const pool = new TenantPool({
    dataDir,
    platformEnv: { PATH: process.env.PATH, DRIFTNET_LLM_PROVIDER: "", DRIFTNET_JUDGE: "off", DRIFTNET_PLUGINS: "/tmp/evil.js" },
    maxOpen: opts.maxOpen ?? 50,
    minIdleMs: 0,
    signOutUrl: `${APEX}/logout`,
    signInUrl: `${APEX}/`,
  });
  const sent: { to: string; text: string }[] = [];
  const mailer: Mailer = { async send(to, _s, text) { sent.push({ to, text }); } };
  const server: Server = createServer(createFront({ control, pool, mailer, domain: DOMAIN, scheme: "https" }));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const stop = () => new Promise<void>((ok) => { pool.closeAll(); control.close(); server.close(() => ok()); });
  return { port, control, pool, sent, dataDir, stop };
}

/** Sign up through the real pages; returns the session cookie. */
async function signUp(port: number, sent: { to: string; text: string }[], email: string, handle: string): Promise<string> {
  const login = await call(port, "POST", DOMAIN, "/login", FORM, form({ email, handle }));
  assert.equal(login.status, 200, login.body);
  const code = decodeURIComponent(/code=([^\s]+)/.exec(sent.at(-1)!.text)![1]!);
  const auth = await call(port, "POST", DOMAIN, "/auth", FORM, form({ code }));
  assert.equal(auth.status, 303);
  assert.equal(auth.headers.location, `https://${handle}.${DOMAIN}`);
  const cookie = String(auth.headers["set-cookie"]);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, new RegExp(`Domain=${DOMAIN}`));
  return `${COOKIE}=${/dn_session=([^;]+)/.exec(cookie)![1]}`;
}

test("cloud: sign-up link works once, only by POST, only from the sign-in page", async () => {
  const c = await start();
  try {
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", { "content-type": "application/x-www-form-urlencoded" }, form({ email: "a@x.io", handle: "alice" }))).status, 403, "no Origin: refused");
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "a@x.io" }))).status, 400, "new account needs a name");
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "a@x.io", handle: "www" }))).status, 400, "reserved name");
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "a@x.io", handle: "alice" }))).status, 200);
    const code = decodeURIComponent(/code=([^\s]+)/.exec(c.sent.at(-1)!.text)![1]!);

    // A mail scanner opening the link must not use it up.
    const peek = await call(c.port, "GET", DOMAIN, `/auth?code=${encodeURIComponent(code)}`);
    assert.equal(peek.status, 200);
    assert.ok(!peek.headers["set-cookie"]);
    assert.match(String(peek.headers["content-security-policy"]), /default-src 'none'/);
    // Browsers send "Origin: null" on form posts under no-referrer, which sameApex() would refuse.
    assert.equal(peek.headers["referrer-policy"], "same-origin");
    // Chrome checks form-action against the redirect after signing in, which lands on <handle>.<domain>.
    assert.match(String(peek.headers["content-security-policy"]), new RegExp(`form-action 'self' https://\\*\\.${DOMAIN.replace(".", "\\.")}`));

    assert.equal((await call(c.port, "POST", DOMAIN, "/auth", { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" }, form({ code }))).status, 403, "login CSRF refused");
    assert.equal((await call(c.port, "POST", DOMAIN, "/auth", FORM, form({ code }))).status, 303);
    assert.equal((await call(c.port, "POST", DOMAIN, "/auth", FORM, form({ code }))).status, 400, "second use refused");
    assert.equal(c.control.userByHandle("alice")?.email, "a@x.io");

    // Signing in again needs no name; the name is not up for grabs.
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "A@X.io" }))).status, 200);
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "b@x.io", handle: "alice" }))).status, 409);
  } finally {
    await c.stop();
  }
});

test("cloud: each catalogue is its owner's alone", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    const A = `alice.${DOMAIN}`;
    const B = `bob.${DOMAIN}`;
    const json = { "content-type": "application/json" };

    const made = await call(c.port, "POST", A, "/api/folders", { ...json, cookie: alice }, JSON.stringify({ name: "Alice secret shelf" }));
    assert.equal(made.status, 200, made.body);

    const mine = await call(c.port, "GET", A, "/api/folders", { cookie: alice });
    assert.equal(mine.status, 200);
    assert.match(mine.body, /Alice secret shelf/);

    assert.equal((await call(c.port, "GET", A, "/api/folders")).status, 401, "anonymous");
    assert.equal((await call(c.port, "GET", A, "/api/folders", { cookie: bob })).status, 401, "another account's session");
    assert.equal((await call(c.port, "POST", A, "/api/folders", { ...json, cookie: bob }, JSON.stringify({ name: "x" }))).status, 401, "another account cannot write");
    assert.equal((await call(c.port, "GET", A, "/api/folders", { authorization: "Bearer guessed-password" })).status, 401, "a guessed password");
    assert.equal((await call(c.port, "GET", A, "/api/folders", { cookie: `${COOKIE}=forged` })).status, 401, "a forged session");

    const theirs = await call(c.port, "GET", B, "/api/folders", { cookie: bob });
    assert.equal(theirs.status, 200);
    assert.doesNotMatch(theirs.body, /Alice secret shelf/, "bob's catalogue is a different file");

    // Separate files on disk.
    const a = c.control.userByHandle("alice")!;
    const b = c.control.userByHandle("bob")!;
    assert.ok(existsSync(join(c.pool.homeOf(a.id), "driftnet.db")));
    assert.ok(existsSync(join(c.pool.homeOf(b.id), "driftnet.db")));
    assert.notEqual(c.pool.homeOf(a.id), c.pool.homeOf(b.id));

    // Signing out ends the session everywhere.
    const out = await call(c.port, "POST", DOMAIN, "/logout", { cookie: alice, origin: APEX });
    assert.equal(out.status, 303);
    assert.equal((await call(c.port, "GET", A, "/api/folders", { cookie: alice })).status, 401);
  } finally {
    await c.stop();
  }
});

test("cloud: only <handle>.<domain> reaches a catalogue, and never as this machine", async () => {
  const c = await start();
  try {
    await signUp(c.port, c.sent, "a@x.io", "alice");
    for (const host of ["localhost", "127.0.0.1", `nobody.${DOMAIN}`, `x.alice.${DOMAIN}`, "alice.evil.test", `alice.${DOMAIN}.evil.test`]) {
      const r = await call(c.port, "GET", host, "/api/folders");
      assert.equal(r.status, 404, `${host} must not reach a catalogue`);
    }
    // The request comes from 127.0.0.1, yet the catalogue does not treat it as its own machine.
    assert.equal((await call(c.port, "POST", `alice.${DOMAIN}`, "/api/folders", { "content-type": "application/json" }, JSON.stringify({ name: "x" }))).status, 401);
  } finally {
    await c.stop();
  }
});

test("cloud: server-changing routes are closed even to the owner", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const A = `alice.${DOMAIN}`;
    for (const [method, path] of [["POST", "/api/settings/test-ai"], ["POST", "/api/backup/restore"], ["POST", "/api/tunnel"], ["POST", "/webhooks/line"]] as const) {
      const r = await call(c.port, method, A, path, { cookie: alice, "content-type": "application/json" }, "{}");
      assert.equal(r.status, 403, `${method} ${path}`);
    }
    assert.equal((await call(c.port, "GET", A, "/api/settings/detect-ai", { cookie: alice })).status, 403, "GET detect-ai");
    assert.equal(blockedInCloud("GET", "/api/settings"), false);
  } finally {
    await c.stop();
  }
});

test("cloud: an account changes only its own settings, and they survive a reopen", async () => {
  const c = await start({ maxOpen: 1 });
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    const A = `alice.${DOMAIN}`;
    const json = { cookie: alice, "content-type": "application/json" };
    const put = (values: Record<string, unknown>) => call(c.port, "PUT", A, "/api/settings", json, JSON.stringify({ values }));

    const view = JSON.parse((await call(c.port, "GET", A, "/api/settings", { cookie: alice })).body) as { settings: { key: string }[]; access: { tunnel: { available: boolean } } };
    assert.deepEqual(view.settings.map((x) => x.key).sort(), [...CLOUD_SETTINGS].sort(), "only the account's own settings are shown");
    assert.equal(view.access.tunnel.available, false);

    for (const key of ["DRIFTNET_LLM_PROVIDER", "DRIFTNET_LLM_BASE_URL", "DRIFTNET_TOKEN", "DRIFTNET_ACCESS", "DRIFTNET_ALLOW_PRIVATE_URLS", "DRIFTNET_YTDLP", "TELEGRAM_BOT_TOKEN", "DRIFTNET_LINKS_PER_HOUR"]) {
      const r = await put({ [key]: "x" });
      assert.equal(r.status, 400, `${key} must be refused`);
    }
    assert.equal((await put({ DRIFTNET_LANGUAGE: "Traditional Chinese" })).status, 200);
    assert.equal((await call(c.port, "POST", A, "/api/read-key", json, "{}")).status, 200);
    const readKey = JSON.parse((await call(c.port, "GET", A, "/api/settings", { cookie: alice })).body).access.readKey as string;
    assert.ok(readKey);

    // A hand-edited settings file can't reach past the allowed keys.
    const home = c.pool.homeOf(c.control.userByHandle("alice")!.id);
    writeFileSync(join(home, ".env"), `DRIFTNET_LANGUAGE="Traditional Chinese"\nDRIFTNET_READ_KEY=${readKey}\nDRIFTNET_TOKEN=hijacked-password\nDRIFTNET_ACCESS=public\nDRIFTNET_PLUGINS=/tmp/evil.js\n`);

    // Bob's visit closes Alice's catalogue (one open at a time); hers reopens from disk.
    assert.equal((await call(c.port, "GET", `bob.${DOMAIN}`, "/api/folders", { cookie: bob })).status, 200);
    const again = JSON.parse((await call(c.port, "GET", A, "/api/settings", { cookie: alice })).body) as { settings: { key: string; value?: string }[]; access: { readKey: string; private: boolean } };
    assert.equal(again.settings.find((x) => x.key === "DRIFTNET_LANGUAGE")?.value, "Traditional Chinese");
    assert.equal(again.access.readKey, readKey, "the share key survives");
    assert.equal(again.access.private, true, "DRIFTNET_ACCESS in the file is ignored");
    assert.equal((await call(c.port, "GET", A, "/api/folders", { authorization: "Bearer hijacked-password" })).status, 401, "DRIFTNET_TOKEN in the file is ignored");
    assert.equal((await call(c.port, "GET", A, `/api/folders?key=${readKey}`)).status, 200, "the share key works");
  } finally {
    await c.stop();
  }
});

test("cloud: the page learns it is hosted, skips first-run setup, and can sign out", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const ui = JSON.parse((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/ui", { cookie: alice })).body) as { setup: boolean; hosted?: { signOut: string } };
    assert.equal(ui.setup, false);
    assert.ok(ui.hosted?.signOut);
    // Signed out, the page can't ask /api/ui: it finds the way back in on itself.
    const anon = await call(c.port, "GET", `alice.${DOMAIN}`, "/");
    assert.equal(anon.status, 200);
    assert.match(anon.body, new RegExp(`<meta name="driftnet-sign-in" content="https://${DOMAIN.replace(".", "\\.")}/">`));
    const out = await call(c.port, "GET", DOMAIN, "/logout");
    assert.equal(out.status, 200);
    assert.match(out.body, /action="\/logout"/);
  } finally {
    await c.stop();
  }
});

test("cloud: idle catalogues close to make room", async () => {
  const c = await start({ maxOpen: 1 });
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    assert.equal((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/folders", { cookie: alice })).status, 200);
    assert.equal((await call(c.port, "GET", `bob.${DOMAIN}`, "/api/folders", { cookie: bob })).status, 200);
    assert.equal(c.pool.size, 1);
    // Reopened from disk on the next visit.
    assert.equal((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/folders", { cookie: alice })).status, 200);
  } finally {
    await c.stop();
  }
});

test("cloud: a catalogue inherits the platform's model settings, never ones that reach this machine", () => {
  const env = tenantEnv(
    {
      PATH: "/bin", HOME: "/root", ANTHROPIC_API_KEY: "k", DRIFTNET_LLM_MODEL: "m", DRIFTNET_PLUGINS: "/x.js",
      DRIFTNET_ALLOW_PRIVATE_URLS: "1", DRIFTNET_YTDLP_COOKIES: "/c.txt", DRIFTNET_TOKEN: "platform", DRIFTNET_CLOUD_MEDIA_SECRET: "s",
      TELEGRAM_BOT_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "aws",
    },
    { home: "/data/tenants/u", secret: "tenant", publicUrl: "https://u.cloud.test" },
  );
  assert.equal(env.ANTHROPIC_API_KEY, "k");
  assert.equal(env.DRIFTNET_LLM_MODEL, "m");
  for (const k of ["HOME", "DRIFTNET_PLUGINS", "DRIFTNET_ALLOW_PRIVATE_URLS", "DRIFTNET_YTDLP_COOKIES", "DRIFTNET_CLOUD_MEDIA_SECRET", "TELEGRAM_BOT_TOKEN", "AWS_SECRET_ACCESS_KEY"]) {
    assert.equal(env[k], undefined, k);
  }
  assert.equal(env.DRIFTNET_TOKEN, "tenant");
  assert.equal(env.DRIFTNET_ACCESS, "private");
  assert.equal(env.DRIFTNET_DB, "/data/tenants/u/driftnet.db");
  assert.throws(() => checkPlatformEnv({ DRIFTNET_LLM_PROVIDER: "claude-cli" }), /CLI/);
});

test("cloud: names", () => {
  assert.equal(handleProblem("alice"), null);
  assert.equal(handleProblem("a-b-c"), null);
  for (const bad of ["ab", "Alice", "-ab", "ab-", "a--b", "a.b", "www", "x".repeat(31)]) assert.ok(handleProblem(bad), bad);
});
