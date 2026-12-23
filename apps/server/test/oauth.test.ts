import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDriftnet, hashToken } from "@driftnet/core";
import { isTrustedRedirect, isValidRedirectUri, OAuthState } from "../src/oauth.ts";

const dn = createDriftnet({ DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-oauth-")), DRIFTNET_JUDGE: "off", DRIFTNET_LOCALE: "en" });
const store = dn.store;
const ORIGIN = "https://dn.example";
const verifier = "v".repeat(50);
const challenge = createHash("sha256").update(verifier).digest("base64url");

const authorizeUrl = (clientId: string, redirect: string, extra: Record<string, string> = {}) =>
  new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", ...extra });
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

async function flow(o: OAuthState, redirect: string, opts: { confirm?: boolean; scope?: string } = {}) {
  const reg = o.registerClient(store, { client_name: "Claude", redirect_uris: [redirect] });
  assert.ok(reg.ok);
  const start = await o.startAuthorize(store, authorizeUrl(reg.client.client_id, redirect), ORIGIN, {});
  assert.ok(start.ok);
  const form = new URLSearchParams({ csrf: csrfOf(start.html), action: "approve", scope: opts.scope ?? "read", password: "p" });
  if (opts.confirm) form.set("confirm", "yes");
  return { reg, start, approve: o.approveAuthorize(form, true) };
}

test("redirect URIs: https or loopback only; trusted hosts are the known connectors", () => {
  assert.ok(isValidRedirectUri("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(isValidRedirectUri("http://localhost:3000/cb"));
  assert.ok(!isValidRedirectUri("http://evil.test/cb"));
  assert.ok(!isValidRedirectUri("https://x.test/cb#frag"));
  assert.ok(isTrustedRedirect("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(isTrustedRedirect("https://a.chatgpt.com/cb"));
  assert.ok(isTrustedRedirect("https://grok.com/connectors-oauth-exchange-code/"), "Grok's connector callback");
  assert.ok(!isTrustedRedirect("https://grok.com.evil.test/cb"));
  assert.ok(isTrustedRedirect("https://antigravity.google/oauth-callback"), "Antigravity");
  assert.ok(isTrustedRedirect("https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-123_alice.example"), "Gemini's relay");
  assert.ok(!isTrustedRedirect("https://oauth-redirect.googleusercontent.com/r/someone-else"), "only Gemini's connector path on the relay");
  assert.ok(!isTrustedRedirect("https://storage.googleusercontent.com/r/user_bound_custom-mcp-1"), "not googleusercontent.com as a whole");
  assert.ok(!isTrustedRedirect("https://claude.ai.evil.test/cb"));
  assert.ok(!isTrustedRedirect("https://evil.test/cb"));
  assert.ok(isTrustedRedirect("https://mine.test/cb", { DRIFTNET_OAUTH_REDIRECT_ALLOWLIST: "mine.test" }));
});

test("an unverified client's consent page shows the full redirect and cannot be approved without the box", async () => {
  const o = new OAuthState();
  const reg = o.registerClient(store, { client_name: "Claude", redirect_uris: ["https://evil.test/cb"] });
  assert.ok(reg.ok);
  const start = await o.startAuthorize(store, authorizeUrl(reg.client.client_id, "https://evil.test/cb", { scope: "write" }), ORIGIN, {});
  assert.ok(start.ok);
  assert.match(start.html, /Unverified application/);
  assert.match(start.html, /https:\/\/evil\.test\/cb/);
  assert.match(start.html, /<option value="read" selected>/, "an unverified client is never offered write first");
  const form = new URLSearchParams({ csrf: csrfOf(start.html), action: "approve", scope: "write" });
  const no = o.approveAuthorize(form, true);
  assert.equal(no.ok, false);
  form.set("confirm", "yes");
  assert.ok(o.approveAuthorize(form, true).ok);
});

test("a known connector needs no box, and the redirect carries state and iss", async () => {
  const o = new OAuthState();
  const { approve, start } = await flow(o, "https://claude.ai/api/mcp/auth_callback");
  assert.ok(!/Unverified/.test((start as { html: string }).html));
  assert.ok(approve.ok);
  const u = new URL(approve.redirect);
  assert.equal(u.searchParams.get("state"), "xyz");
  assert.equal(u.searchParams.get("iss"), ORIGIN);
  assert.ok(u.searchParams.get("code"));
});

test("code exchange: PKCE, single use, short-lived token with a rotating refresh token", async () => {
  const o = new OAuthState();
  const redirect = "https://claude.ai/api/mcp/auth_callback";
  const { reg, approve } = await flow(o, redirect, { scope: "write" });
  assert.ok(approve.ok);
  const code = new URL(approve.redirect).searchParams.get("code")!;
  const params = { grant_type: "authorization_code", code, client_id: reg.ok ? reg.client.client_id : "", redirect_uri: redirect, code_verifier: verifier };

  const bad = o.exchangeCode(store, { ...params, code_verifier: "w".repeat(50) });
  assert.equal(bad.ok, false, "wrong verifier fails (and burns the code)");
  assert.equal(o.exchangeCode(store, params).ok, false, "the code is single-use");

  const { approve: a2 } = await flow(o, redirect, { scope: "write" });
  assert.ok(a2.ok);
  const reg2 = o.registerClient(store, { redirect_uris: [redirect] });
  assert.ok(reg2.ok);
  // a fresh, valid exchange
  const start = await o.startAuthorize(store, authorizeUrl(reg2.client.client_id, redirect), ORIGIN, {});
  assert.ok(start.ok);
  const ap = o.approveAuthorize(new URLSearchParams({ csrf: csrfOf(start.html), action: "approve", scope: "write" }), true);
  assert.ok(ap.ok);
  const ok = o.exchangeCode(store, {
    grant_type: "authorization_code",
    code: new URL(ap.redirect).searchParams.get("code")!,
    client_id: reg2.client.client_id,
    redirect_uri: redirect,
    code_verifier: verifier,
  });
  assert.ok(ok.ok);
  assert.equal(ok.body.expires_in, 3600);
  assert.ok(store.findAgentToken(hashToken(ok.body.access_token)), "the access token works now");
  assert.equal(store.findAgentToken(hashToken(ok.body.access_token), Date.now() + 2 * 3_600_000), null, "and not after an hour");

  const r1 = o.exchangeCode(store, { grant_type: "refresh_token", refresh_token: ok.body.refresh_token });
  assert.ok(r1.ok);
  assert.notEqual(r1.body.access_token, ok.body.access_token);
  assert.equal(store.findAgentToken(hashToken(ok.body.access_token)), null, "the old access token is gone");
  assert.equal(o.exchangeCode(store, { grant_type: "refresh_token", refresh_token: ok.body.refresh_token }).ok, false, "a used refresh token is dead");
  assert.ok(o.exchangeCode(store, { grant_type: "refresh_token", refresh_token: r1.body.refresh_token }).ok);
});

test("the token endpoint survives wrong types instead of throwing", () => {
  const o = new OAuthState();
  assert.equal(o.exchangeCode(store, { grant_type: "authorization_code", code: ["a"], code_verifier: ["b"] }).ok, false);
  assert.equal(o.exchangeCode(store, {}).ok, false);
});

test("resource must be this server", async () => {
  const o = new OAuthState();
  const reg = o.registerClient(store, { redirect_uris: ["https://claude.ai/cb"] });
  assert.ok(reg.ok);
  const bad = await o.startAuthorize(store, authorizeUrl(reg.client.client_id, "https://claude.ai/cb", { resource: "https://other.test/mcp" }), ORIGIN, {});
  assert.equal(bad.ok, false);
  const good = await o.startAuthorize(store, authorizeUrl(reg.client.client_id, "https://claude.ai/cb", { resource: `${ORIGIN}/mcp` }), ORIGIN, {});
  assert.ok(good.ok);
});

test("a client ID metadata document is fetched, checked against its own URL, and treated as unverified unless trusted", async () => {
  const id = "https://app.example/client.json";
  const doc = { client_id: id, client_name: "Some App", redirect_uris: ["https://app.example/cb"] };
  let calls = 0;
  const o = new OAuthState(async () => {
    calls++;
    return new Response(JSON.stringify(doc));
  });
  const start = await o.startAuthorize(store, authorizeUrl(id, "https://app.example/cb"), ORIGIN, {});
  assert.ok(start.ok);
  assert.match(start.html, /Some App/);
  assert.match(start.html, /Unverified application/);
  await o.startAuthorize(store, authorizeUrl(id, "https://app.example/cb"), ORIGIN, {});
  assert.equal(calls, 1, "cached");

  const liar = new OAuthState(async () => new Response(JSON.stringify({ ...doc, client_id: "https://other.example/c.json" })));
  assert.equal((await liar.startAuthorize(store, authorizeUrl(id, "https://app.example/cb"), ORIGIN, {})).ok, false);
  const down = new OAuthState(async () => {
    throw new Error("blocked");
  });
  assert.equal((await down.startAuthorize(store, authorizeUrl(id, "https://app.example/cb"), ORIGIN, {})).ok, false);
});

test("registered clients survive a restart of the OAuth state", async () => {
  const reg = new OAuthState().registerClient(store, { client_name: "Persist", redirect_uris: ["https://claude.ai/cb"] });
  assert.ok(reg.ok);
  const fresh = new OAuthState();
  const start = await fresh.startAuthorize(store, authorizeUrl(reg.client.client_id, "https://claude.ai/cb"), ORIGIN, {});
  assert.ok(start.ok);
});

test("nameless endpoints are rate limited per address", () => {
  const o = new OAuthState();
  for (let i = 0; i < 3; i++) assert.ok(o.allow("t", "1.2.3.4", 3));
  assert.equal(o.allow("t", "1.2.3.4", 3), false);
  assert.ok(o.allow("t", "5.6.7.8", 3));
});
