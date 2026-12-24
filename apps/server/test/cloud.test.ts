import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createDriftnet, mediaSigOk, publicMedia, setMediaSecret, withMediaScope } from "@driftnet/core";
import { contained, createHandler } from "../src/app.ts";
import { test } from "node:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDb, handleProblem } from "../src/cloud/control.ts";
import { COOKIE, addressKey, blockedInCloud, createFront, safeNext } from "../src/cloud/front.ts";
import type { Mailer } from "../src/cloud/mail.ts";
import { startCloudTelegram } from "../src/cloud/telegram.ts";
import { challengeOf, socialProviders, type SocialProvider } from "../src/cloud/social.ts";
import { Paddle } from "../src/cloud/billing.ts";
import { createHmac } from "node:crypto";
import { checkPlatformEnv, CLOUD_SETTINGS, createShell, PoolFull, takePlatformEnv, tenantEnv, TenantPool } from "../src/cloud/tenants.ts";
import { startReleaseSweep } from "../src/cloud/releases.ts";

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

async function start(
  opts: {
    maxOpen?: number;
    platformEnv?: NodeJS.ProcessEnv;
    aiDaily?: number;
    telegram?: { readonly username: string | undefined };
    social?: SocialProvider[];
    billing?: NonNullable<Parameters<typeof createFront>[0]["billing"]>;
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "driftnet-cloud-"));
  const control = new ControlDb(":memory:");
  const platformEnv = opts.platformEnv ?? { PATH: process.env.PATH, DRIFTNET_LLM_PROVIDER: "", DRIFTNET_JUDGE: "off", DRIFTNET_PLUGINS: "/tmp/evil.js" };
  const hosted = { signOut: `${APEX}/logout`, signIn: `${APEX}/` };
  const pool = new TenantPool({
    dataDir,
    platformEnv,
    maxOpen: opts.maxOpen ?? 50,
    minIdleMs: 0,
    signOutUrl: hosted.signOut,
    signInUrl: hosted.signIn,
    aiGate: (userId) => () => {
      if (!control.useAi(userId)) throw new Error("allowance used up");
    },
  });
  const shell = createShell(dataDir, platformEnv, hosted);
  const sent: { to: string; text: string }[] = [];
  const mailer: Mailer = {
    async send(to, _s, text) {
      sent.push({ to, text });
    },
  };
  const onSignUp = (u: { id: string }) => {
    if (opts.aiDaily) control.setAiDaily(u.id, opts.aiDaily);
  };
  const server: Server = createServer(
    contained(
      createFront({
        control,
        pool,
        mailer,
        domain: DOMAIN,
        scheme: "https",
        shell,
        env: {},
        onSignUp,
        ...(opts.telegram ? { telegram: opts.telegram } : {}),
        ...(opts.social ? { social: opts.social } : {}),
        ...(opts.billing ? { billing: opts.billing } : {}),
      }),
    ),
  );
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const stop = () =>
    new Promise<void>((ok) => {
      pool.closeAll();
      shell.dn.store.close();
      control.close();
      server.close(() => ok());
    });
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
    // A new address without a name: the page reads like any other, the email says to pick one.
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "a@x.io" }))).status, 200);
    assert.doesNotMatch(c.sent.at(-1)!.text, /code=/, "no link for an account that doesn't exist");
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

    assert.equal(
      (await call(c.port, "POST", DOMAIN, "/auth", { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" }, form({ code }))).status,
      403,
      "login CSRF refused",
    );
    assert.equal((await call(c.port, "POST", DOMAIN, "/auth", FORM, form({ code }))).status, 303);
    assert.equal((await call(c.port, "POST", DOMAIN, "/auth", FORM, form({ code }))).status, 400, "second use refused");
    assert.equal(c.control.userByHandle("alice")?.email, "a@x.io");

    // Signing in again needs no name; the name is not up for grabs, and the page doesn't say so.
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "A@X.io" }))).status, 200);
    assert.match(c.sent.at(-1)!.text, /code=/);
    const known = await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "a@x.io", handle: "zed" }));
    const taken = await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "b@x.io", handle: "alice" }));
    const fresh = await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "c@x.io" }));
    assert.equal(taken.status, 200);
    assert.match(c.sent.at(-2)!.text, /taken/);
    const strip = (b: string) => b.replace(/nonce-[^']+|nonce="[^"]+"/g, "").replace(/[abc]@x\.io/g, "");
    assert.equal(strip(known.body), strip(taken.body), "known and unknown addresses look the same");
    assert.equal(strip(taken.body), strip(fresh.body));
    assert.equal(c.control.userByHandle("alice")?.email, "a@x.io");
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

test("cloud release sweep opens only opted-in idle catalogues", async () => {
  const c = await start();
  let stopSweep: (() => void) | undefined;
  try {
    const cookie = await signUp(c.port, c.sent, "release-a@x.io", "releasea");
    await signUp(c.port, c.sent, "release-b@x.io", "releaseb");
    const a = c.control.userByHandle("releasea")!;
    const b = c.control.userByHandle("releaseb")!;
    const tenant = c.pool.get(a.id, c.control.tenantSecret(a.id)!, `https://releasea.${DOMAIN}`);
    const item = tenant.dn.store.upsert({
      url: "https://github.com/acme/project",
      aliases: [],
      title: "repo",
      summary: null,
      flags: [],
      source: "s",
      judgement: { isAiTool: 1, category: "other", kind: "repo", worth: "normal", engine: "rules", confidence: 1 },
    });
    tenant.dn.store.setReleaseWatch(item.id, "acme/project");
    assert.equal((await call(c.port, "GET", `releasea.${DOMAIN}`, `/api/items/${item.id}/releases`, { cookie })).status, 200);
    assert.equal((await call(c.port, "GET", `releasea.${DOMAIN}`, `/api/items/${item.id}/releases`)).status, 401);
    const now = Date.now(),
      watch = tenant.dn.store.claimReleaseWatch(now, 60_000)!;
    tenant.dn.store.finishReleaseWatch(watch, { now, nextCheck: now + 86_400_000, latestId: null });
    c.pool.close(a.id);
    c.pool.close(b.id);
    stopSweep = startReleaseSweep(c.control, c.pool, (handle) => `https://${handle}.${DOMAIN}`, 60_000);
    await new Promise((ok) => setTimeout(ok, 30));
    assert.equal(c.pool.isOpen(a.id), true);
    assert.equal(c.pool.isOpen(b.id), false);
  } finally {
    stopSweep?.();
    await c.stop();
  }
});

test("cloud: only <handle>.<domain> reaches a catalogue, and never as this machine", async () => {
  const c = await start();
  try {
    await signUp(c.port, c.sent, "a@x.io", "alice");
    for (const host of ["localhost", "127.0.0.1", `x.alice.${DOMAIN}`, "alice.evil.test", `alice.${DOMAIN}.evil.test`]) {
      const r = await call(c.port, "GET", host, "/api/folders");
      assert.equal(r.status, 404, `${host} must not reach a catalogue`);
    }
    // A name nobody has answers exactly like a private catalogue answers a stranger: names can't be probed.
    for (const path of ["/", "/api/folders", "/favicon.svg", "/api/folders?key=nope"]) {
      const a = await call(c.port, "GET", `alice.${DOMAIN}`, path);
      const n = await call(c.port, "GET", `nobody.${DOMAIN}`, path);
      assert.equal(n.status, a.status, path);
      if (path !== "/") assert.equal(n.body, a.body, path);
    }
    const ca = await call(c.port, "POST", `alice.${DOMAIN}`, "/api/pair/claim", { "content-type": "application/json" }, JSON.stringify({ code: "123456" }));
    const cn = await call(c.port, "POST", `nobody.${DOMAIN}`, "/api/pair/claim", { "content-type": "application/json" }, JSON.stringify({ code: "123456" }));
    assert.deepEqual([cn.status, cn.body], [ca.status, ca.body]);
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
    for (const [method, path] of [
      ["POST", "/api/settings/test-ai"],
      ["POST", "/api/backup/restore"],
      ["POST", "/api/tunnel"],
      ["POST", "/webhooks/line"],
    ] as const) {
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

    for (const key of [
      "DRIFTNET_LLM_PROVIDER",
      "DRIFTNET_LLM_BASE_URL",
      "DRIFTNET_TOKEN",
      "DRIFTNET_ACCESS",
      "DRIFTNET_ALLOW_PRIVATE_URLS",
      "DRIFTNET_YTDLP",
      "TELEGRAM_BOT_TOKEN",
      "DRIFTNET_LINKS_PER_HOUR",
    ]) {
      const r = await put({ [key]: "x" });
      assert.equal(r.status, 400, `${key} must be refused`);
    }
    assert.equal((await put({ DRIFTNET_LANGUAGE: "Traditional Chinese" })).status, 200);
    assert.equal((await call(c.port, "POST", A, "/api/read-key", json, "{}")).status, 200);
    const readKey = JSON.parse((await call(c.port, "GET", A, "/api/settings", { cookie: alice })).body).access.readKey as string;
    assert.ok(readKey);

    // A hand-edited settings file can't reach past the allowed keys.
    const home = c.pool.homeOf(c.control.userByHandle("alice")!.id);
    writeFileSync(
      join(home, ".env"),
      `DRIFTNET_LANGUAGE="Traditional Chinese"\nDRIFTNET_READ_KEY=${readKey}\nDRIFTNET_TOKEN=hijacked-password\nDRIFTNET_ACCESS=public\nDRIFTNET_PLUGINS=/tmp/evil.js\n`,
    );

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
      PATH: "/bin",
      HOME: "/root",
      ANTHROPIC_API_KEY: "k",
      DRIFTNET_LLM_MODEL: "m",
      DRIFTNET_PLUGINS: "/x.js",
      DRIFTNET_ALLOW_PRIVATE_URLS: "1",
      DRIFTNET_YTDLP_COOKIES: "/c.txt",
      DRIFTNET_TOKEN: "platform",
      DRIFTNET_CLOUD_MEDIA_SECRET: "s",
      TELEGRAM_BOT_TOKEN: "t",
      AWS_SECRET_ACCESS_KEY: "aws",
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

test("cloud: a connector signs in with OAuth, approved by the owner's session", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    const A = `alice.${DOMAIN}`;
    const verifier = "w".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const redirect = "https://claude.ai/api/mcp/auth_callback";

    // Discovery names alice's own address, for a known name and an unknown one alike.
    const mcp401 = await call(c.port, "POST", A, "/mcp", { "content-type": "application/json" }, "{}");
    assert.equal(mcp401.status, 401);
    assert.equal(mcp401.headers["www-authenticate"], `Bearer resource_metadata="https://${A}/.well-known/oauth-protected-resource"`);
    const meta = JSON.parse((await call(c.port, "GET", A, "/.well-known/oauth-authorization-server")).body);
    assert.equal(meta.issuer, `https://${A}`);
    const ghost = JSON.parse((await call(c.port, "GET", `nobody.${DOMAIN}`, "/.well-known/oauth-authorization-server")).body);
    assert.equal(ghost.issuer, `https://nobody.${DOMAIN}`);

    const reg = JSON.parse((await call(c.port, "POST", A, "/oauth/register", { "content-type": "application/json" }, JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }))).body);
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s", scope: "write" });

    // Not signed in: sent to sign in, and back here afterwards.
    const anon = await call(c.port, "GET", A, `/oauth/authorize?${q}`);
    assert.match(anon.body, new RegExp(`href="${APEX.replace(/\./g, "\\.")}/\\?next=%2Foauth%2Fauthorize%3F`));
    assert.doesNotMatch(anon.body, /name="csrf"/);
    const viaLogin = await call(c.port, "GET", DOMAIN, `/?next=${encodeURIComponent(`/oauth/authorize?${q}`)}`, { cookie: alice });
    assert.equal(viaLogin.headers.location, `https://${A}/oauth/authorize?${q}`);

    // Signed in: no password asked.
    const consent = await call(c.port, "GET", A, `/oauth/authorize?${q}`, { cookie: alice });
    assert.match(consent.body, /Signed in as <strong>alice\.cloud\.test<\/strong>/);
    assert.doesNotMatch(consent.body, /type="password"/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)![1]!;
    const approve = (headers: Record<string, string>) =>
      call(c.port, "POST", A, "/oauth/authorize", { "content-type": "application/x-www-form-urlencoded", ...headers }, new URLSearchParams({ csrf, action: "approve", scope: "write" }).toString());
    assert.equal((await approve({ cookie: alice })).status, 401, "no Origin");
    assert.equal((await approve({ cookie: alice, origin: `https://bob.${DOMAIN}` })).status, 401, "a sibling subdomain's page");
    assert.equal((await approve({ cookie: bob, origin: `https://${A}` })).status, 401, "another account's session");
    assert.equal((await approve({ origin: `https://${A}` })).status, 401, "no session");
    const ok = await approve({ cookie: alice, origin: `https://${A}` });
    assert.equal(ok.status, 302, ok.body);
    const code = new URL(String(ok.headers.location)).searchParams.get("code")!;

    const tok = JSON.parse(
      (
        await call(
          c.port,
          "POST",
          A,
          "/oauth/token",
          { "content-type": "application/x-www-form-urlencoded" },
          new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }).toString(),
        )
      ).body,
    );
    assert.ok(tok.access_token, JSON.stringify(tok));
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const mcpH = { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    assert.equal((await call(c.port, "POST", A, "/mcp", mcpH, init)).status, 200);
    assert.equal((await call(c.port, "POST", `bob.${DOMAIN}`, "/mcp", mcpH, init)).status, 401, "alice's token is nothing at bob's");
    assert.equal(safeNext("https://evil.test/"), null);
    assert.equal(safeNext("//evil.test/oauth/authorize?x"), null);
    assert.equal(safeNext("/api/items"), null);
    assert.equal(safeNext("/oauth/authorize?a=1"), "/oauth/authorize?a=1");
  } finally {
    await c.stop();
  }

  // Under the hood too: two catalogues in one process (OAuth on) keep their codes apart.
  const verifier = "v".repeat(50);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const redirect = "https://claude.ai/api/mcp/auth_callback";
  const servers = ["a", "b"].map((n) => {
    const env = {
      DRIFTNET_HOME: mkdtempSync(join(tmpdir(), `driftnet-oauth-${n}-`)),
      DRIFTNET_JUDGE: "off",
      DRIFTNET_OAUTH: "1",
      DRIFTNET_TOKEN: `pw-${n}`,
      DRIFTNET_ACCESS: "private",
      DRIFTNET_PUBLIC_URL: `https://${n}.test`,
    };
    const dn = createDriftnet(env);
    return { dn, server: createServer(createHandler({ dn, env })) };
  });
  try {
    const [A, B] = await Promise.all(
      servers.map(async (s) => {
        await new Promise<void>((ok) => s.server.listen(0, "127.0.0.1", ok));
        return (s.server.address() as { port: number }).port;
      }),
    );
    const reg = JSON.parse((await call(A!, "POST", "a.test", "/oauth/register", { "content-type": "application/json" }, JSON.stringify({ client_name: "x", redirect_uris: [redirect] }))).body);
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s" });
    const consent = await call(A!, "GET", "a.test", `/oauth/authorize?${q}`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)![1]!;
    const ok = await call(
      A!,
      "POST",
      "a.test",
      "/oauth/authorize",
      { "content-type": "application/x-www-form-urlencoded" },
      new URLSearchParams({ csrf, action: "approve", scope: "write", password: "pw-a", confirm: "yes" }).toString(),
    );
    const code = new URL(String(ok.headers.location ?? /href="([^"]+)"/.exec(ok.body)?.[1])).searchParams.get("code")!;
    assert.ok(code, ok.body);
    const exchange = (port: number, host: string) =>
      call(
        port,
        "POST",
        host,
        "/oauth/token",
        { "content-type": "application/x-www-form-urlencoded" },
        new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }).toString(),
      );
    assert.equal((await exchange(B!, "b.test")).status, 400, "another catalogue's code");
    assert.equal((await exchange(A!, "a.test")).status, 200, "its own catalogue");
  } finally {
    for (const s of servers) {
      s.server.close();
      s.dn.store.close();
    }
  }
});

test("cloud: no AI without a plan; with one, the day's allowance is the limit", async () => {
  const platformEnv = { PATH: process.env.PATH, DRIFTNET_LLM_PROVIDER: "openai", DRIFTNET_LLM_API_KEY: "sk-test", DRIFTNET_LLM_MODEL: "m" };
  const free = tenantEnv(platformEnv, { home: "/h", secret: "s", publicUrl: "https://x", ai: false });
  assert.equal(free.DRIFTNET_LLM_PROVIDER, "off");
  assert.equal(free.DRIFTNET_JUDGE, "rules");
  assert.equal(free.DRIFTNET_VIDEO, "off");
  const paid = tenantEnv(platformEnv, { home: "/h", secret: "s", publicUrl: "https://x", ai: true });
  assert.equal(paid.DRIFTNET_LLM_PROVIDER, "openai");
  assert.equal(paid.DRIFTNET_JUDGE, "llm", "never an uncounted Jev call");

  const c = await start({ platformEnv });
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const a = c.control.userByHandle("alice")!;
    const engines = async () => JSON.parse((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/stats", { cookie: alice })).body).engines;
    assert.equal(a.aiDaily, 0, "no free allowance");
    assert.equal((await engines()).summarizer, "off");

    c.control.setAiDaily(a.id, 2);
    assert.notEqual((await engines()).summarizer, "off", "a plan turns the model on");
    assert.equal(c.control.useAi(a.id), true);
    assert.equal(c.control.useAi(a.id), true);
    assert.equal(c.control.useAi(a.id), false, "the third call of the day is refused");
    assert.equal(c.control.aiUsedToday(a.id), 2);
    assert.equal(c.control.useAi(a.id, Date.now() + 86_400_000), true, "a new day, a new allowance");
  } finally {
    await c.stop();
  }
});

test("cloud: strangers open no catalogue, and a full pool refuses instead of breaking work", async () => {
  const c = await start({ maxOpen: 1 });
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    await signUp(c.port, c.sent, "b@x.io", "bob");
    c.pool.closeAll();
    for (const path of ["/", "/favicon.svg", "/api/items", "/llms.txt"]) await call(c.port, "GET", `bob.${DOMAIN}`, path);
    assert.equal(c.pool.size, 0, "anonymous visits open nothing");

    // Alice's request is in flight: Bob's owner visit can't close her catalogue, it gets a 503.
    const t = c.pool.get(c.control.userByHandle("alice")!.id, c.control.tenantSecret(c.control.userByHandle("alice")!.id)!, `https://alice.${DOMAIN}`);
    t.inflight++;
    const bobId = c.control.userByHandle("bob")!.id;
    assert.throws(() => c.pool.get(bobId, c.control.tenantSecret(bobId)!, `https://bob.${DOMAIN}`), PoolFull);
    t.inflight--;
    assert.ok(c.pool.get(bobId, c.control.tenantSecret(bobId)!, `https://bob.${DOMAIN}`), "once she's done, there's room");
    assert.equal((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/folders", { cookie: alice })).status, 200);
  } finally {
    await c.stop();
  }
});

test("cloud: picture links are signed per account", async () => {
  setMediaSecret("shared-by-the-process");
  const url = "https://img.test/a.png";
  const sig = (scope: string) => new URL(withMediaScope(scope, () => publicMedia(1, [{ url, kind: "image", alt: "" }]))[0]!.src, "https://x").searchParams.get("s");
  assert.notEqual(sig("alice"), sig("bob"), "same item id and picture, different accounts");
  const bobs = sig("bob");
  assert.equal(
    withMediaScope("alice", () => mediaSigOk(1, 0, url, bobs)),
    false,
    "bob's link opens nothing at alice",
  );
  assert.equal(
    withMediaScope("bob", () => mediaSigOk(1, 0, url, bobs)),
    true,
  );
  setMediaSecret("");
});

test("cloud: the process keeps none of the platform's settings that would reach every account", () => {
  const proc: NodeJS.ProcessEnv = {
    DRIFTNET_LANGUAGE: "French",
    DRIFTNET_WEBHOOK_URL: "https://ops.test/hook",
    TELEGRAM_BOT_TOKEN: "t",
    DRIFTNET_LLM_PROVIDER: "openai",
    PATH: "/bin",
    DRIFTNET_CLOUD_TELEGRAM_TOKEN: "123:shared",
  };
  const platform = takePlatformEnv(proc);
  assert.equal(platform.DRIFTNET_CLOUD_TELEGRAM_TOKEN, "123:shared");
  assert.deepEqual(Object.keys(proc).sort(), ["DRIFTNET_LLM_PROVIDER", "PATH"]);
  assert.equal(platform.DRIFTNET_LANGUAGE, "French");
  const t = tenantEnv(platform, { home: "/h", secret: "s", publicUrl: "https://x", ai: true });
  assert.equal(t.DRIFTNET_LANGUAGE, undefined, "the account's own setting, not the platform's");
  assert.equal(t.DRIFTNET_WEBHOOK_URL, undefined);
  assert.equal(t.DRIFTNET_CLOUD_TELEGRAM_TOKEN, undefined, "the shared bot's token never reaches an account");
  for (const k of ["DRIFTNET_ALLOW_PRIVATE_URLS", "DRIFTNET_WEBHOOK_ALLOW_LOCAL", "DRIFTNET_PLUGINS"]) {
    assert.throws(() => checkPlatformEnv({ [k]: "1" }), new RegExp(k));
  }
});

test("cloud: sign-in limits follow the real client, and can't lock an owner out", async () => {
  const c = await start();
  try {
    await signUp(c.port, c.sent, "a@x.io", "alice");
    // Behind a proxy on this machine every socket is 127.0.0.1; X-Forwarded-For says who it is.
    for (let i = 0; i < 20; i++) await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": "203.0.113.9" }, form({ email: `spam${i}@x.io` }));
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": "203.0.113.9" }, form({ email: "z@x.io" }))).status, 429);
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": "198.51.100.7" }, form({ email: "a@x.io" }))).status, 200, "everyone else still signs in");

    // Someone asking for alice's link again and again: the page never says no, mail just pauses.
    for (let i = 0; i < 8; i++) assert.equal((await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": `192.0.2.${i}` }, form({ email: "a@x.io" }))).status, 200);
  } finally {
    await c.stop();
  }
});

test("cloud: a link opened in another browser says whose account it opens", async () => {
  const c = await start();
  try {
    const asked = await call(c.port, "POST", DOMAIN, "/login", FORM, form({ email: "a@x.io", handle: "alice" }));
    const browser = /dn_login=([^;]+)/.exec(String(asked.headers["set-cookie"]))![1]!;
    assert.match(String(asked.headers["set-cookie"]), /Path=\/auth/);
    assert.doesNotMatch(String(asked.headers["set-cookie"]), /Domain=/, "never sent to a catalogue's subdomain");
    const code = encodeURIComponent(decodeURIComponent(/code=([^\s]+)/.exec(c.sent.at(-1)!.text)![1]!));
    const here = await call(c.port, "GET", DOMAIN, `/auth?code=${code}`, { cookie: `dn_login=${browser}` });
    assert.doesNotMatch(here.body, /a@x\.io/);
    const elsewhere = await call(c.port, "GET", DOMAIN, `/auth?code=${code}`);
    assert.match(elsewhere.body, /alice\.cloud\.test/);
    assert.match(elsewhere.body, /a@x\.io/);
    // Sign-out only from the apex's own page.
    assert.equal((await call(c.port, "POST", DOMAIN, "/logout", { origin: `https://bob.${DOMAIN}` })).status, 403);
  } finally {
    await c.stop();
  }
});

test("cloud: settings don't show where the server keeps them", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const view = JSON.parse((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/settings", { cookie: alice })).body);
    assert.equal(view.file, undefined);
  } finally {
    await c.stop();
  }
});

test("cloud: junk keys can't fill the pool, evict anyone, or lock an owner out", async () => {
  const c = await start({ maxOpen: 5 });
  try {
    const names = ["alice", "bobby", "carol", "dave1", "erin1", "frank"];
    const cookies: Record<string, string> = {};
    for (const n of names) cookies[n] = await signUp(c.port, c.sent, `${n}@x.io`, n);
    c.pool.closeAll();
    const id = (n: string) => c.control.userByHandle(n)!.id;
    // Keyed strangers may only use the free slots, never the one in five kept for owners.
    for (const n of names.slice(0, 5)) {
      const r = await call(c.port, "GET", `${n}.${DOMAIN}`, "/api/folders?key=junk", { "x-forwarded-for": `203.0.113.${n.length}${n.charCodeAt(0)}` });
      assert.ok(r.status === 401 || r.status === 503, `${n}: ${r.status}`);
    }
    assert.equal(c.pool.size, 4, "one slot stays for owners");
    // Pinned by requests in flight, the owners' slot still lets frank in.
    for (const n of names.slice(0, 4)) c.pool.get(id(n), c.control.tenantSecret(id(n))!, `https://${n}.${DOMAIN}`).inflight++;
    assert.equal((await call(c.port, "GET", `frank.${DOMAIN}`, "/api/folders", { cookie: cookies.frank! })).status, 200);
    for (const n of names.slice(0, 4)) c.pool.get(id(n), c.control.tenantSecret(id(n))!, `https://${n}.${DOMAIN}`).inflight--;

    // Wrong keys from the owner's own address (a shared office, a carrier NAT) don't lock the owner out.
    for (let i = 0; i < 25; i++) await call(c.port, "GET", `alice.${DOMAIN}`, "/api/folders?key=bad", { "x-forwarded-for": "198.51.100.1" });
    assert.equal((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/folders?key=bad", { "x-forwarded-for": "198.51.100.1" })).status, 429);
    assert.equal((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/folders", { cookie: cookies.alice!, "x-forwarded-for": "198.51.100.1" })).status, 200);
  } finally {
    await c.stop();
  }
});

test("cloud: an unknown name locks out guessers exactly like a real one, and only at that name", async () => {
  const c = await start();
  try {
    await signUp(c.port, c.sent, "a@x.io", "alice");
    const guess = (host: string) => call(c.port, "GET", `${host}.${DOMAIN}`, "/api/folders?key=bad", { "x-forwarded-for": "198.51.100.2" });
    for (let i = 0; i < 20; i++) {
      await guess("alice");
      await guess("nobody");
    }
    assert.equal((await guess("alice")).status, 429);
    assert.equal((await guess("nobody")).status, 429);
    assert.equal((await guess("someone")).status, 401, "another unknown name is counted on its own, as another catalogue would be");
  } finally {
    await c.stop();
  }
});

test("cloud: sign-in answers set the same cookie for every address, and strangers can't stop the owner's mail", async () => {
  const c = await start();
  try {
    await signUp(c.port, c.sent, "a@x.io", "alice");
    for (const f of [{ email: "a@x.io" }, { email: "new@x.io" }, { email: "new@x.io", handle: "alice" }, { email: "new2@x.io", handle: "freename" }] as Record<string, string>[]) {
      const r = await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": "192.0.2.50" }, form(f));
      assert.match(String(r.headers["set-cookie"]), /dn_login=/, JSON.stringify(f));
    }
    for (let i = 0; i < 10; i++) await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": "203.0.113.66" }, form({ email: "a@x.io" }));
    await new Promise((r) => setTimeout(r, 20));
    const before = c.sent.filter((m) => m.to === "a@x.io").length;
    await call(c.port, "POST", DOMAIN, "/login", { ...FORM, "x-forwarded-for": "198.51.100.77" }, form({ email: "a@x.io" }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(c.sent.filter((m) => m.to === "a@x.io").length, before + 1, "the owner's own request still gets its link");
  } finally {
    await c.stop();
  }
});

test("cloud: addresses are counted per IPv4 address or IPv6 /64", () => {
  assert.equal(addressKey("203.0.113.9"), "203.0.113.9");
  assert.equal(addressKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(addressKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8:1:2:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8::1"), "2001:db8:0:0::/64");
});

test("cloud: the page speaks the account's language, not the server's", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const put = await call(c.port, "PUT", `alice.${DOMAIN}`, "/api/settings", { cookie: alice, "content-type": "application/json" }, JSON.stringify({ values: { DRIFTNET_LOCALE: "ja" } }));
    assert.equal(put.status, 200, put.body);
    assert.equal(JSON.parse((await call(c.port, "GET", `alice.${DOMAIN}`, "/api/ui", { cookie: alice })).body).locale, "ja");
  } finally {
    await c.stop();
  }
});

test("cloud: agents with tokens get their tier, and a model tool says no model instead of spending", async () => {
  const c = await start({ platformEnv: { PATH: process.env.PATH, DRIFTNET_LLM_PROVIDER: "openai", DRIFTNET_LLM_API_KEY: "sk-test", DRIFTNET_LLM_MODEL: "m" } });
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const A = `alice.${DOMAIN}`;
    const mint = async (scope: string) => {
      const r = await call(c.port, "POST", A, "/api/agent-tokens", { cookie: alice, "content-type": "application/json" }, JSON.stringify({ name: `t-${scope}`, scope }));
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body).token as string;
    };
    const rpc = async (token: string, method: string, params: unknown = {}) => {
      const r = await call(
        c.port,
        "POST",
        A,
        "/mcp",
        { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      );
      assert.equal(r.status, 200, r.body);
      const data =
        r.body
          .split("\n")
          .find((l) => l.startsWith("data:"))
          ?.slice(5) ?? r.body;
      return JSON.parse(data).result;
    };
    const write = await mint("write");
    const read = await mint("read");
    const names = async (t: string) => (await rpc(t, "tools/list")).tools.map((x: { name: string }) => x.name);
    assert.ok((await names(write)).includes("driftnet_save_link"));
    assert.ok(!(await names(read)).includes("driftnet_save_link"), "a read token gets reading tools only");

    // No plan: the folder planner refuses at once, no model call is counted.
    const plan = await rpc(write, "tools/call", { name: "driftnet_suggest_folders", arguments: {} });
    assert.equal(plan.isError, true);
    assert.equal(c.control.aiUsedToday(c.control.userByHandle("alice")!.id), 0);
  } finally {
    await c.stop();
  }
});

/** A fake Telegram: hands out queued updates, records what the bot says. */
async function fakeTelegram() {
  const queue: any[] = [];
  const said: { method: string; body: any }[] = [];
  const admins = new Set<string>();
  let nextId = 1;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const method = (req.url ?? "").split("/").pop()!;
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (method === "getMe") return reply({ id: 1, is_bot: true, username: "driftnet_test_bot" });
    if (method === "getUpdates") {
      const due = queue.filter((u) => u.update_id >= (body.offset ?? 0));
      if (!due.length) await new Promise((r) => setTimeout(r, 30));
      return reply(due);
    }
    if (method === "getChatMember") return reply({ status: admins.has(`${body.chat_id}:${body.user_id}`) ? "administrator" : "member" });
    said.push({ method, body });
    return reply({ message_id: 1000 + said.length });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const push = (update: any) => queue.push({ update_id: nextId++, ...update });
  const msg = (chat: { id: number; type?: string; title?: string }, text: string, from = 7) =>
    push({ message: { message_id: nextId * 10, chat: { type: "private", ...chat }, from: { id: from, is_bot: false }, text } });
  /** Waits until the bot has said something to `chat` beyond what it had. */
  const next = async (chat: number, after: number) => {
    for (let i = 0; i < 200; i++) {
      const to = said.filter((s) => s.method === "sendMessage" && String(s.body.chat_id) === String(chat));
      if (to.length > after) return to.at(-1)!.body.text as string;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no reply to ${chat}`);
  };
  const count = (chat: number) => said.filter((s) => s.method === "sendMessage" && String(s.body.chat_id) === String(chat)).length;
  return { base: `http://127.0.0.1:${port}`, push, msg, next, count, admins, said, close: () => server.close() };
}

test("cloud: one Telegram bot, each chat tied to the account that linked it", async () => {
  const tg = await fakeTelegram();
  const holder: { bot?: { username: string | undefined } } = {};
  const c = await start({
    telegram: {
      get username() {
        return holder.bot?.username;
      },
    },
  });
  const bot = (holder.bot = startCloudTelegram({ token: "123:abc", control: c.control, pool: c.pool, tenantUrl: (h) => `https://${h}.${DOMAIN}`, apiBase: tg.base, pollSeconds: 0 }));
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    const A = `alice.${DOMAIN}`;
    await new Promise((r) => setTimeout(r, 100));

    // The code comes from the owner's own page only.
    assert.equal((await call(c.port, "POST", A, "/_cloud/chats/telegram/code", { cookie: alice })).status, 403, "no Origin");
    assert.equal((await call(c.port, "POST", A, "/_cloud/chats/telegram/code", { cookie: alice, origin: `https://bob.${DOMAIN}` })).status, 403);
    assert.equal((await call(c.port, "POST", A, "/_cloud/chats/telegram/code", { cookie: bob, origin: `https://${A}` })).status, 404, "bob's session at alice's is a stranger's");
    const made = JSON.parse((await call(c.port, "POST", A, "/_cloud/chats/telegram/code", { cookie: alice, origin: `https://${A}` })).body);
    assert.match(made.code, /^[A-HJ-NP-Z2-9]{10}$/);
    assert.equal(made.link, `https://t.me/driftnet_test_bot?start=${made.code}`);

    // An unlinked chat is told how to start; a wrong code is refused.
    tg.msg({ id: 501 }, "https://example.com/tool");
    assert.match(await tg.next(501, 0), /isn't linked/);
    tg.msg({ id: 501 }, "/link WRONGCODE1");
    assert.match(await tg.next(501, 1), /wrong or has expired/);
    tg.msg({ id: 501 }, `/start ${made.code}`);
    assert.match(await tg.next(501, 2), /Linked to alice\.cloud\.test/);
    tg.msg({ id: 502 }, `/link ${made.code}`);
    assert.match(await tg.next(502, 0), /wrong or has expired/, "a code works once");

    const list = JSON.parse((await call(c.port, "GET", A, "/_cloud/chats", { cookie: alice })).body);
    assert.deepEqual(
      list.telegram.chats.map((x: { chatId: string }) => x.chatId),
      ["501"],
    );
    assert.equal(list.telegram.bot, "driftnet_test_bot");
    assert.equal(JSON.parse((await call(c.port, "GET", `bob.${DOMAIN}`, "/_cloud/chats", { cookie: bob })).body).telegram.chats.length, 0);

    // A message in alice's chat is answered from alice's catalogue (which has no card #1).
    const before = tg.count(501);
    tg.msg({ id: 501 }, "👍 1");
    assert.match(await tg.next(501, before), /#?1/);
    assert.equal(c.pool.isOpen(c.control.userByHandle("alice")!.id), true, "handled in alice's catalogue");

    // Groups: only an admin unlinks; removing the bot unlinks too.
    const code2 = JSON.parse((await call(c.port, "POST", `bob.${DOMAIN}`, "/_cloud/chats/telegram/code", { cookie: bob, origin: `https://bob.${DOMAIN}` })).body).code;
    tg.msg({ id: -900, type: "group", title: "Team" }, `/link@driftnet_test_bot ${code2}`, 8);
    assert.match(await tg.next(-900, 0), /Linked to bob\.cloud\.test/);
    tg.msg({ id: -900, type: "group" }, "/unlink", 9);
    assert.match(await tg.next(-900, 1), /Only a group admin/);
    assert.equal(c.control.chatOwner("telegram", "-900")?.handle, "bob");
    tg.push({ my_chat_member: { chat: { id: -900, type: "group" }, new_chat_member: { status: "kicked" } } });
    for (let i = 0; i < 50 && c.control.chatOwner("telegram", "-900"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(c.control.chatOwner("telegram", "-900"), null);
    tg.msg({ id: -900, type: "group" }, "/link@otherbot X", 9);

    // The owner unlinks from the page.
    assert.equal((await call(c.port, "DELETE", A, "/_cloud/chats/telegram/501", { cookie: alice, origin: `https://${A}` })).status, 200);
    assert.equal(c.control.chatOwner("telegram", "501"), null);
    assert.equal((await call(c.port, "DELETE", `bob.${DOMAIN}`, "/_cloud/chats/telegram/501", { cookie: bob, origin: `https://bob.${DOMAIN}` })).status, 404);
  } finally {
    bot.stop();
    tg.close();
    await c.stop();
  }
});

/** Fake Google and GitHub: a code names the account it signs in as; PKCE is checked like the real ones. */
async function fakeProviders() {
  const codes = new Map<string, { email: string; verified: boolean; challenge: string }>();
  const tokens = new Map<string, { email: string; verified: boolean }>();
  const seen: { path: string; form: URLSearchParams }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const path = (req.url ?? "").split("?")[0]!;
    seen.push({ path, form });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path.endsWith("/token")) {
      const c = codes.get(form.get("code") ?? "");
      if (!c || challengeOf(form.get("code_verifier") ?? "") !== c.challenge || form.get("client_secret") !== "sec") return json(400, { error: "invalid_grant" });
      codes.delete(form.get("code")!);
      const t = `tok-${tokens.size}`;
      tokens.set(t, c);
      return json(200, { access_token: t, token_type: "bearer" });
    }
    const who = tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!who) return json(401, {});
    if (path === "/google/userinfo") return json(200, { sub: "1", email: who.email, email_verified: who.verified });
    if (path === "/github/emails")
      return json(200, [
        { email: "public@else.io", primary: false, verified: true },
        { email: who.email, primary: true, verified: who.verified },
      ]);
    json(404, {});
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const providers = socialProviders(
    { DRIFTNET_CLOUD_GOOGLE_CLIENT_ID: "gid", DRIFTNET_CLOUD_GOOGLE_CLIENT_SECRET: "sec", DRIFTNET_CLOUD_GITHUB_CLIENT_ID: "hid", DRIFTNET_CLOUD_GITHUB_CLIENT_SECRET: "sec" },
    {
      googleAuthorize: `${base}/google/auth`,
      googleToken: `${base}/google/token`,
      googleUserinfo: `${base}/google/userinfo`,
      githubAuthorize: `${base}/github/auth`,
      githubToken: `${base}/github/token`,
      githubEmails: `${base}/github/emails`,
    },
  );
  /** What the provider does when the person signs in: a code bound to the challenge it was sent. */
  const approve = (authorizeUrl: string, email: string, verified = true) => {
    const u = new URL(authorizeUrl);
    const code = `code-${codes.size}-${Math.random()}`;
    codes.set(code, { email, verified, challenge: u.searchParams.get("code_challenge")! });
    return { code, state: u.searchParams.get("state")! };
  };
  return { providers, approve, seen, close: () => server.close() };
}

test("cloud: Continue with Google or GitHub, by verified email, state bound to the browser", async () => {
  const fp = await fakeProviders();
  const c = await start({ social: fp.providers });
  try {
    const home = await call(c.port, "GET", DOMAIN, "/");
    assert.match(home.body, /Continue with Google/);
    assert.match(home.body, /Continue with GitHub/);

    // Start: off to Google with a PKCE challenge, the state kept in a host-only cookie on /auth.
    const go = async (p: string, next = "") => {
      const r = await call(c.port, "GET", DOMAIN, `/auth/${p}/start${next}`);
      assert.equal(r.status, 303);
      const cookie = String(r.headers["set-cookie"]);
      assert.match(cookie, /^dn_social=[^;]+; Path=\/auth; HttpOnly; SameSite=Lax/);
      assert.doesNotMatch(cookie, /Domain=/, "never sent to catalogue subdomains");
      return { url: String(r.headers.location), cookie: cookie.split(";")[0]! };
    };
    const g = await go("google");
    const gu = new URL(g.url);
    assert.equal(gu.searchParams.get("client_id"), "gid");
    assert.equal(gu.searchParams.get("redirect_uri"), `${APEX}/auth/google/callback`);
    assert.equal(gu.searchParams.get("code_challenge_method"), "S256");
    const back = (p: string, q: { code: string; state: string }, cookie?: string) =>
      call(c.port, "GET", DOMAIN, `/auth/${p}/callback?code=${encodeURIComponent(q.code)}&state=${encodeURIComponent(q.state)}`, cookie ? { cookie } : {});

    // A callback this browser didn't start (a link someone sends): refused.
    const forged = fp.approve(g.url, "mallory@x.io");
    assert.equal((await back("google", forged)).status, 400, "no cookie");
    const other = await go("google");
    assert.equal((await back("google", forged, other.cookie)).status, 400, "another sign-in's state");

    // A new address picks a name, from this browser only.
    const ok1 = fp.approve(g.url, "Gina@X.io");
    const named = await back("google", ok1, g.cookie);
    assert.equal(named.status, 200, named.body);
    assert.match(named.body, /gina@x\.io/);
    const pending = /name="code" value="([^"]+)"/.exec(named.body)![1]!;
    const login = /dn_login=([^;]+)/.exec(String(named.headers["set-cookie"]))![1]!;
    const name = (handle: string, headers: Record<string, string>) => call(c.port, "POST", DOMAIN, "/auth/name", headers, form({ code: pending, handle }));
    assert.equal((await name("gina", { "content-type": "application/x-www-form-urlencoded" })).status, 403, "no Origin");
    assert.equal((await name("gina", FORM)).status, 400, "another browser (no dn_login)");
    await signUp(c.port, c.sent, "taken@x.io", "taken");
    const taken = await name("taken", { ...FORM, cookie: `dn_login=${login}` });
    assert.equal(taken.status, 400);
    assert.match(taken.body, /taken/);
    const made = await name("gina", { ...FORM, cookie: `dn_login=${login}` });
    assert.equal(made.status, 303, made.body);
    assert.equal(made.headers.location, `https://gina.${DOMAIN}`);
    assert.match(String(made.headers["set-cookie"]), /dn_session=/);
    assert.equal(c.control.userByEmail("gina@x.io")?.handle, "gina");
    assert.equal((await name("gina2", { ...FORM, cookie: `dn_login=${login}` })).status, 400, "used once");

    // GitHub with the same address signs in to the same account; the connector's next survives.
    const next = `/oauth/authorize?client_id=abc&state=s`;
    const h = await go("github", `?next=${encodeURIComponent(next)}`);
    assert.equal(new URL(h.url).searchParams.get("scope"), "user:email");
    const signed = await back("github", fp.approve(h.url, "gina@x.io"), h.cookie);
    assert.equal(signed.status, 303);
    assert.equal(signed.headers.location, `https://gina.${DOMAIN}${next}`);

    // An unverified address never signs in (it could be anyone's).
    const u = await go("github");
    const unverified = await back("github", fp.approve(u.url, "taken@x.io", false), u.cookie);
    assert.equal(unverified.status, 400);
    assert.doesNotMatch(String(unverified.headers["set-cookie"]), /dn_session=/);
    const gu2 = await go("google");
    assert.equal((await back("google", fp.approve(gu2.url, "taken@x.io", false), gu2.cookie)).status, 400);

    // A code is good once, and only with this browser's verifier (the fake checks PKCE like Google).
    const once = await go("google");
    const q = fp.approve(once.url, "gina@x.io");
    assert.equal((await back("google", q, once.cookie)).status, 303);
    assert.equal((await back("google", q, once.cookie)).status, 400);

    // A provider without keys isn't there.
    const none = await start();
    try {
      assert.equal((await call(none.port, "GET", DOMAIN, "/auth/google/start")).status, 404);
      assert.doesNotMatch((await call(none.port, "GET", DOMAIN, "/")).body, /Continue with/);
    } finally {
      await none.stop();
    }
  } finally {
    fp.close();
    await c.stop();
  }
});

/** A fake Paddle API: customers (409 naming the existing one, like Paddle), transactions, portal sessions. */
async function fakePaddle() {
  const customers = new Map<string, string>();
  const transactions: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const json = (status: number, b: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(b));
    };
    if (req.headers.authorization !== "Bearer pdl_key") return json(403, { error: { code: "forbidden" } });
    if (req.url === "/customers") {
      const id = customers.get(body.email);
      if (id) return json(409, { error: { code: "customer_already_exists", detail: `customer email conflicts with customer of id ${id}` } });
      const made = `ctm_${customers.size + 1}abc`;
      customers.set(body.email, made);
      return json(201, { data: { id: made } });
    }
    if (req.url === "/transactions") {
      transactions.push(body);
      return json(201, { data: { id: `txn_${transactions.length}`, checkout: { url: `${body.checkout.url}?_ptxn=txn_${transactions.length}` } } });
    }
    const portal = /^\/customers\/([^/]+)\/portal-sessions$/.exec(req.url ?? "");
    if (portal) return json(201, { data: { urls: { general: { overview: `https://customer-portal.paddle.com/${portal[1]}` } } } });
    json(404, {});
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const paddle = new Paddle({ apiKey: "pdl_key", priceId: "pri_pro", apiBase: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
  return { paddle, customers, transactions, close: () => server.close() };
}

const WEBHOOK_SECRET = "pdl_ntfset_secret";
const signed = (body: string, secret = WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000)) => `ts=${ts};h1=${createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex")}`;

test("cloud: Paddle checkout per account, signed webhooks turn AI on and off", async () => {
  const fp = await fakePaddle();
  const c = await start({ billing: { paddle: fp.paddle, webhookSecret: WEBHOOK_SECRET, clientToken: "test_tok", proAiDaily: 200 } });
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    const A = `alice.${DOMAIN}`;
    const aliceId = c.control.userByHandle("alice")!.id;
    const bobId = c.control.userByHandle("bob")!.id;
    const plan = async () => JSON.parse((await call(c.port, "GET", A, "/_cloud/billing", { cookie: alice })).body);
    assert.deepEqual({ ...(await plan()), aiUsedToday: 0 }, { available: true, paid: false, status: null, periodEnd: null, cancelAt: null, aiDaily: 0, aiUsedToday: 0, proAiDaily: 200 });

    // Checkout: from the owner's page only; one Paddle customer per account; the account goes in custom_data.
    const checkout = (headers: Record<string, string>) => call(c.port, "POST", A, "/_cloud/billing/checkout", headers);
    assert.equal((await checkout({ cookie: alice })).status, 403);
    const first = await checkout({ cookie: alice, origin: `https://${A}` });
    assert.equal(first.status, 200, first.body);
    assert.equal(JSON.parse(first.body).url, `${APEX}/pay?_ptxn=txn_1`);
    assert.equal((await checkout({ cookie: alice, origin: `https://${A}` })).status, 200);
    assert.equal(fp.customers.size, 1, "the customer is made once");
    assert.deepEqual(fp.transactions[0].custom_data, { user_id: aliceId });
    assert.equal(fp.transactions[0].customer_id, fp.transactions[1].customer_id);
    assert.deepEqual(fp.transactions[0].items, [{ price_id: "pri_pro", quantity: 1 }]);

    // Webhooks: only Paddle's signature counts, and only a fresh one.
    const hook = (event: unknown, sig?: string) => {
      const body = JSON.stringify(event);
      return call(c.port, "POST", DOMAIN, "/billing/paddle/webhook", { "content-type": "application/json", "paddle-signature": sig ?? signed(body) }, body);
    };
    const sub = (id: string, status: string, at: string, user = aliceId, extra: Record<string, unknown> = {}) => ({
      event_id: `evt_${Math.random()}`,
      event_type: `subscription.${status === "active" ? "activated" : "updated"}`,
      occurred_at: at,
      data: { id: "sub_1", status, customer_id: "ctm_1abc", custom_data: { user_id: user }, current_billing_period: { ends_at: "2027-01-09T00:00:00Z" }, ...extra },
    });
    const ev = sub("sub_1", "active", "2026-12-09T10:00:00Z");
    assert.equal((await hook(ev, signed(JSON.stringify(ev), "wrong"))).status, 401, "wrong secret");
    assert.equal((await hook(ev, signed(JSON.stringify(ev), WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600))).status, 401, "an hour old");
    assert.equal(c.control.userById(aliceId)!.aiDaily, 0);
    assert.equal((await hook(ev)).status, 200);
    assert.equal(c.control.userById(aliceId)!.aiDaily, 200, "paid: AI on");
    assert.equal(c.control.userById(bobId)!.aiDaily, 0);
    const now = await plan();
    assert.equal(now.paid, true);
    assert.equal(now.periodEnd, "2027-01-09T00:00:00Z");
    assert.equal((await checkout({ cookie: alice, origin: `https://${A}` })).status, 409, "no second subscription");

    // Delivered twice, or out of order: the newest state stands.
    assert.equal((await hook(ev)).status, 200);
    await hook(sub("sub_1", "canceled", "2026-12-09T09:00:00Z"));
    assert.equal(c.control.userById(aliceId)!.aiDaily, 200, "an older event doesn't undo a newer one");
    // A later event naming another account in custom_data can't move alice's subscription to bob.
    await hook(sub("sub_1", "active", "2026-12-09T11:00:00Z", bobId));
    assert.equal(c.control.userById(bobId)!.aiDaily, 0);
    assert.equal(c.control.subscriptionOwner("sub_1"), aliceId);

    // Cancelled at period end: still paid until then; then cancelled: AI off.
    await hook(sub("sub_1", "active", "2026-12-10T00:00:00Z", aliceId, { scheduled_change: { action: "cancel", effective_at: "2027-01-09T00:00:00Z" } }));
    assert.equal((await plan()).cancelAt, "2027-01-09T00:00:00Z");
    assert.equal(c.control.userById(aliceId)!.aiDaily, 200);
    await hook(sub("sub_1", "canceled", "2027-01-09T00:00:01Z"));
    assert.equal(c.control.userById(aliceId)!.aiDaily, 0, "cancelled: AI off");

    // Managing it: Paddle's own page.
    const portal = await call(c.port, "POST", A, "/_cloud/billing/portal", { cookie: alice, origin: `https://${A}` });
    assert.equal(JSON.parse(portal.body).url, "https://customer-portal.paddle.com/ctm_1abc");
    assert.equal((await call(c.port, "POST", `bob.${DOMAIN}`, "/_cloud/billing/portal", { cookie: bob, origin: `https://bob.${DOMAIN}` })).status, 404, "bob has none");

    // The pay page loads Paddle.js, and only it.
    const pay = await call(c.port, "GET", DOMAIN, "/pay?_ptxn=txn_1", { cookie: alice });
    assert.equal(pay.status, 200);
    assert.match(String(pay.headers["content-security-policy"]), /script-src 'nonce-[^']+' https:\/\/cdn\.paddle\.com;/);
    assert.match(pay.body, /"token":"test_tok"/);
    assert.match(pay.body, /alice\.cloud\.test/);
    assert.doesNotMatch(String((await call(c.port, "GET", A, "/", { cookie: alice })).headers["content-security-policy"] ?? ""), /paddle/);
  } finally {
    fp.close();
    await c.stop();
  }
});

test("cloud: without Paddle there's no checkout, no webhook, no pay page", async () => {
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const A = `alice.${DOMAIN}`;
    assert.equal(JSON.parse((await call(c.port, "GET", A, "/_cloud/billing", { cookie: alice })).body).available, false);
    assert.equal((await call(c.port, "POST", A, "/_cloud/billing/checkout", { cookie: alice, origin: `https://${A}` })).status, 404);
    assert.equal((await call(c.port, "POST", DOMAIN, "/billing/paddle/webhook", {}, "{}")).status, 404);
    assert.equal((await call(c.port, "GET", DOMAIN, "/pay")).status, 404);
  } finally {
    await c.stop();
  }
});

test("cloud: notifications are the owner's, the sweep sends each account's digest in its time zone", async () => {
  const { sweepDigests } = await import("../src/cloud/digests.ts");
  const { createECDH } = await import("node:crypto");
  const c = await start();
  try {
    const alice = await signUp(c.port, c.sent, "a@x.io", "alice");
    const bob = await signUp(c.port, c.sent, "b@x.io", "bob");
    const A = `alice.${DOMAIN}`;
    const sw = await call(c.port, "GET", A, "/sw.js");
    assert.equal(sw.status, 200);
    assert.match(String(sw.headers["content-type"]), /javascript/);
    assert.equal(sw.headers["cache-control"], "no-cache");
    // The Share-menu shortcut: public (it holds no address or token), signed (AEA), saved as a file.
    const sc = await call(c.port, "GET", A, "/save-to-driftnet.shortcut");
    assert.equal(sc.status, 200);
    assert.match(String(sc.headers["content-disposition"]), /attachment; filename="Save to driftnet\.shortcut"/);
    assert.equal(sc.body.slice(0, 4), "AEA1", "signed, or iOS refuses to import it");

    // Only the owner subscribes: bob's session at alice's, or nobody, gets nothing.
    assert.notEqual((await call(c.port, "GET", A, "/api/push")).status, 200);
    assert.notEqual((await call(c.port, "GET", A, "/api/push", { cookie: bob })).status, 200);
    const key = JSON.parse((await call(c.port, "GET", A, "/api/push", { cookie: alice })).body).publicKey;
    assert.equal(Buffer.from(key, "base64url").length, 65);
    const bobKey = JSON.parse((await call(c.port, "GET", `bob.${DOMAIN}`, "/api/push", { cookie: bob })).body).publicKey;
    assert.notEqual(key, bobKey, "each catalogue has its own VAPID key");
    const device = createECDH("prime256v1");
    device.generateKeys();
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/alice-phone", keys: { p256dh: device.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") } };
    const add = await call(c.port, "POST", A, "/api/push", { cookie: alice, origin: `https://${A}`, "content-type": "application/json" }, JSON.stringify({ subscription: sub, label: "Phone" }));
    assert.equal(add.status, 200, add.body);
    const evil = await call(
      c.port,
      "POST",
      A,
      "/api/push",
      { cookie: alice, origin: `https://${A}`, "content-type": "application/json" },
      JSON.stringify({ subscription: { ...sub, endpoint: "https://10.0.0.1/steal" }, label: "x" }),
    );
    assert.equal(evil.status, 400, "no internal addresses");

    // The digest settings are the account's own on the cloud, time zone included.
    const save = await call(
      c.port,
      "PUT",
      A,
      "/api/settings",
      { cookie: alice, origin: `https://${A}`, "content-type": "application/json" },
      JSON.stringify({ values: { DRIFTNET_DIGEST: "daily", DRIFTNET_DIGEST_AT: "09:00", DRIFTNET_TIMEZONE: "Asia/Taipei" } }),
    );
    assert.equal(save.status, 200, save.body);
    const bad = await call(
      c.port,
      "PUT",
      A,
      "/api/settings",
      { cookie: alice, origin: `https://${A}`, "content-type": "application/json" },
      JSON.stringify({ values: { DRIFTNET_TIMEZONE: "Mars/Olympus" } }),
    );
    assert.equal(bad.status, 400);

    // A card for the digest, then the sweep: the first one seeds, the next past 09:00 Taipei sends.
    const aliceId = c.control.userByHandle("alice")!.id;
    const t = c.pool.get(aliceId, c.control.tenantSecret(aliceId)!, `https://${A}`);
    t.dn.store.upsert({
      url: "https://example.com/t",
      aliases: [],
      title: "Toolio",
      judgement: { isAiTool: 1, category: "other", kind: "repo", worth: "must-see", engine: "llm", confidence: 1 },
      summary: { name: "Toolio", oneLiner: "x", highlights: [], useCases: [], tags: [], primaryUrl: "https://toolio.dev" },
      flags: [],
      source: "example.com",
    } as never);
    const pushed: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      pushed.push(String(url));
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    try {
      assert.equal(await sweepDigests(c.control, c.pool, (h) => `https://${h}.${DOMAIN}`, new Date("2026-12-08T03:00:00Z")), 0, "first sweep seeds");
      assert.equal(await sweepDigests(c.control, c.pool, (h) => `https://${h}.${DOMAIN}`, new Date("2026-12-09T00:50:00Z")), 0, "08:50 Taipei: not yet");
      assert.equal(await sweepDigests(c.control, c.pool, (h) => `https://${h}.${DOMAIN}`, new Date("2026-12-09T01:05:00Z")), 1, "09:05 Taipei: sent");
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(pushed, ["https://fcm.googleapis.com/fcm/send/alice-phone"], "alice's phone only; bob has the digest off");
  } finally {
    await c.stop();
  }
});

test("cloud: a request that can't be read is answered 400, and every account's server goes on", async () => {
  const c = await start({ social: socialProviders({ DRIFTNET_CLOUD_GOOGLE_CLIENT_ID: "id", DRIFTNET_CLOUD_GOOGLE_CLIENT_SECRET: "secret" }) });
  try {
    const raw = await new Promise<string>((ok, fail) => {
      const s = connect(c.port, "127.0.0.1", () => s.write(`GET // HTTP/1.1\r\nHost: ${DOMAIN}\r\nConnection: close\r\n\r\n`));
      let got = "";
      s.on("data", (d) => (got += String(d)));
      s.on("close", () => ok(got));
      s.on("error", fail);
      s.setTimeout(5000, () => s.destroy(new Error("no answer")));
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal((await call(c.port, "POST", DOMAIN, "/login", FORM, "x".repeat(5000))).status, 400, "a body over the limit");
    // Three letters, six bytes: as long as the cookie's state only when counted in letters.
    const odd = await call(c.port, "GET", DOMAIN, "/auth/google/callback?state=%C3%A9%C3%A9%C3%A9&code=x", { cookie: "dn_social=google.abc.v." });
    assert.equal(odd.status, 400);
    assert.equal((await call(c.port, "GET", DOMAIN, "/")).status, 200, "still answering");
  } finally {
    await c.stop();
  }
});
