import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { createDriftnet } from "@driftnet/core";
import { canRead, clientIp, hostAllowed, isAdmin, isLocal, isPassword, isPasswordItself, isTrustedLocal, newKey, readOnly, role, STORE_EXTENSION_ID, strength, Tunnel } from "../src/access.ts";
import { validateLocalConfig } from "../src/config.ts";
import { createSession, endSession, sessionOk } from "../src/sessions.ts";

const req = (o: { url?: string; auth?: string; host?: string; ip?: string; headers?: Record<string, string> } = {}) =>
  ({
    url: o.url ?? "/api/items",
    headers: { host: o.host ?? "localhost:8787", ...(o.auth ? { authorization: `Bearer ${o.auth}` } : {}), ...(o.headers ?? {}) },
    socket: { remoteAddress: o.ip ?? "127.0.0.1" },
  }) as unknown as IncomingMessage;

const env = { DRIFTNET_TOKEN: "admin-pass-123", DRIFTNET_READ_KEY: "share-key-abcdefghijkl", DRIFTNET_ACCESS: "private" };

test("the admin password writes; the share key only reads, and only it may sit in a URL", () => {
  assert.ok(isAdmin(req({ auth: env.DRIFTNET_TOKEN }), env));
  assert.ok(!isAdmin(req({ auth: env.DRIFTNET_READ_KEY }), env));
  assert.ok(!isAdmin(req({ url: `/x?key=${env.DRIFTNET_TOKEN}` }), env), "never the admin password in a URL");
  assert.ok(canRead(req({ auth: env.DRIFTNET_READ_KEY }), env));
  assert.ok(canRead(req({ url: `/llms.txt?key=${env.DRIFTNET_READ_KEY}` }), env));
  assert.ok(!canRead(req({ url: `/llms.txt?key=${env.DRIFTNET_TOKEN}` }), env));
  assert.ok(!canRead(req({ url: "/llms.txt?key=wrong" }), env));
  assert.ok(!canRead(req(), env));
  assert.ok(readOnly(req({ auth: env.DRIFTNET_READ_KEY }), env));
  assert.ok(canRead(req(), { ...env, DRIFTNET_ACCESS: "public" }), "public: reads are open");
  assert.ok(isAdmin(req(), {}), "no password: the trusted local machine remains admin");
  assert.ok(isAdmin(req({ headers: { origin: `chrome-extension://${STORE_EXTENSION_ID}` } }), {}), "driftnet's own extension remains admin");
  assert.ok(!isAdmin(req({ headers: { origin: "chrome-extension://abcdef" } }), {}), "any other extension is not trusted without a password");
  assert.ok(isAdmin(req({ headers: { origin: "chrome-extension://abcdef" } }), { DRIFTNET_EXTENSION_ID: "any" }), "unless every extension is allowed on purpose");
  assert.ok(isAdmin(req({ headers: { origin: "chrome-extension://abcdef" } }), { DRIFTNET_EXTENSION_ID: "abcdef" }), "or it is the pinned one");
  assert.ok(!isAdmin(req({ headers: { origin: "chrome-extension://wrong" } }), { DRIFTNET_EXTENSION_ID: "right" }), "a non-pinned local extension is not trusted");
  assert.ok(!isAdmin(req({ headers: { origin: "https://evil.test" } }), {}), "a local browser page from another origin is not trusted");
  assert.ok(!isAdmin(req({ host: "nas.example.com", ip: "192.0.2.10" }), {}), "no password: remote requests cannot administer");
  assert.ok(readOnly(req({ host: "nas.example.com", ip: "192.0.2.10" }), {}), "public remote access is read-only without a password");
  assert.equal(role(req({ host: "nas.example.com", ip: "192.0.2.10" }), {}), "reader");
});

test("only this machine counts as local — not a tunnel or proxy that connects from loopback", () => {
  assert.ok(isLocal(req()));
  assert.ok(!isLocal(req({ host: "abc.trycloudflare.com" })));
  assert.ok(!isLocal(req({ headers: { "cf-connecting-ip": "1.2.3.4" } })), "cloudflared marks what it forwards");
  assert.ok(!isLocal(req({ headers: { "x-forwarded-for": "1.2.3.4" } })));
  assert.ok(!isLocal(req({ ip: "192.168.1.5" })));
  assert.ok(!isLocal(req({ host: "evil.test" })), "DNS rebinding");
});

test("keys and password strength", () => {
  assert.match(newKey(), /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(newKey(), newKey());
  assert.equal(strength("12345678"), "weak");
  assert.equal(strength("hunter2hunter"), "ok");
  assert.equal(strength("correct-Horse-9"), "strong");
});

test("the tunnel reads cloudflared's URL, and stops with it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "driftnet-cf-"));
  const fake = join(dir, "cloudflared");
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo fake; exit 0; fi\necho "INF |  https://quiet-river-1234.trycloudflare.com  |" >&2\nexec sleep 30\n`);
  chmodSync(fake, 0o755);
  const t = new Tunnel(8787, fake);
  assert.ok(t.available());
  assert.equal(await t.start(5000), "https://quiet-river-1234.trycloudflare.com");
  assert.ok(t.running);
  t.stop();
  assert.ok(!t.running);
  assert.equal(new Tunnel(8787, join(dir, "missing")).available(), false);
});

test("card links: the plain address in public, a per-card signature in private, never the share key", async () => {
  const { shareBase, shareLinks } = await import("../src/access.ts");
  const { cardLink, cardSigOk, createDriftnet, linkTo } = await import("@driftnet/core");
  const dn = createDriftnet({ DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-links-")), DRIFTNET_JUDGE: "off" });
  assert.equal(shareBase({}), undefined);
  assert.equal(shareBase({ DRIFTNET_PUBLIC_URL: "https://dn.example/" }), "https://dn.example");
  assert.equal(shareBase({ ...env, DRIFTNET_PUBLIC_URL: "https://dn.example", DRIFTNET_TUNNEL_URL: "https://t.trycloudflare.com" }), "https://t.trycloudflare.com");
  assert.equal(shareLinks({}, dn.store), undefined);
  assert.equal(linkTo(shareLinks({ DRIFTNET_PUBLIC_URL: "https://dn.example" }, dn.store), 6), "https://dn.example/#item-6");
  const signed = linkTo(shareLinks({ ...env, DRIFTNET_PUBLIC_URL: "https://dn.example" }, dn.store), 6)!;
  const u = new URL(signed);
  assert.equal(u.origin + u.pathname + u.hash, "https://dn.example/#item-6");
  assert.equal(u.searchParams.get("card"), "6");
  assert.ok(cardSigOk(dn.store, 6, u.searchParams.get("s")), "signed for that card");
  assert.ok(!cardSigOk(dn.store, 7, u.searchParams.get("s")), "and no other");
  assert.ok(!signed.includes(env.DRIFTNET_READ_KEY), "the key stays out of chats");
  assert.equal(cardLink("https://dn.example", 6), "https://dn.example/#item-6");
  assert.equal(cardLink("https://dn.example/?key=abc", 6), "https://dn.example/?key=abc#item-6", "an old key link still opens");
});

test("this machine on purpose is trusted; another site's page or a forwarded request is not", async () => {
  const { isTrustedLocal, role } = await import("../src/access.ts");
  assert.ok(isTrustedLocal(req(), {}));
  assert.ok(isTrustedLocal(req({ headers: { origin: "http://localhost:8787" } }), {}));
  assert.ok(!isTrustedLocal(req({ headers: { origin: "https://evil.test" } }), {}), "CSRF from a web page");
  assert.ok(!isTrustedLocal(req({ headers: { "x-forwarded-for": "1.2.3.4" } }), {}));
  const remote = { headers: { "x-forwarded-for": "1.2.3.4" } };
  assert.equal(role(req(), env), "admin");
  assert.equal(role(req({ ...remote, auth: env.DRIFTNET_TOKEN }), env), "admin");
  assert.equal(role(req({ ...remote, auth: env.DRIFTNET_READ_KEY }), env), "reader");
  assert.equal(role(req(remote), env), "none");
});

test("another website's page is never trusted to write, even with no password", async () => {
  const { foreignOrigin } = await import("../src/access.ts");
  assert.ok(foreignOrigin(req({ headers: { origin: "https://evil.test" } })));
  assert.ok(!foreignOrigin(req({ headers: { origin: "http://localhost:8787" } })), "the page itself");
  assert.ok(!foreignOrigin(req({ headers: { origin: "chrome-extension://abcdef" } })), "the browser extension");
  assert.ok(!foreignOrigin(req()), "curl, agents, chat platforms send no Origin");
});

test("only this machine's, the public and the allowed Host names get in, password or not; a credential vouches for the rest (DNS rebinding)", () => {
  const ok = (host: string, e: NodeJS.ProcessEnv = {}) => hostAllowed(req({ host }), e);
  for (const h of ["localhost", "localhost:8787", "127.0.0.1:3000", "[::1]:8787"]) assert.ok(ok(h), h);
  assert.ok(!ok("evil.example.com"));
  assert.ok(!ok("evil.example.com:8787"));
  assert.ok(!ok("192.168.1.5:8787"));
  const e = { DRIFTNET_PUBLIC_URL: "https://dn.example.org/", DRIFTNET_TUNNEL_URL: "https://abc.trycloudflare.com", DRIFTNET_ALLOWED_HOSTS: "nas.lan, Box.local:8787" };
  for (const h of ["dn.example.org", "abc.trycloudflare.com", "nas.lan", "box.local:8787"]) assert.ok(ok(h, e), h);
  assert.ok(!ok("evil.example.com", e));
  // With a password set, reads were still open in public mode: a rebinding page could read everything. The password no longer waives the check.
  const withPassword = { DRIFTNET_TOKEN: "admin-pass-123", DRIFTNET_READ_KEY: "share-key-abcdefghijkl" };
  assert.ok(!ok("evil.example.com", withPassword), "a password is not a reason to answer a foreign Host");
  // Bogus credentials must NOT bypass the DNS rebinding guard (neither with nor without a password).
  assert.ok(!hostAllowed(req({ host: "evil.example.com", auth: "whatever" }), {}), "bogus Authorization without password");
  assert.ok(!hostAllowed(req({ host: "evil.example.com", url: "/api/items?key=anything" }), {}), "bogus ?key= without password");
  assert.ok(!hostAllowed(req({ host: "evil.example.com", auth: "whatever" }), withPassword), "bogus Authorization with password");
  assert.ok(!hostAllowed(req({ host: "evil.example.com", url: "/llms.txt?key=wrong" }), withPassword), "bogus ?key= with password");
  assert.ok(!hostAllowed(req({ host: "proxy.example.net", url: "/?keyless=1" }), withPassword));
  // Valid credentials vouch for a proxy under an unlisted Host name.
  assert.ok(hostAllowed(req({ host: "proxy.example.net", auth: withPassword.DRIFTNET_TOKEN }), withPassword), "valid admin password vouches for the host");
  assert.ok(hostAllowed(req({ host: "proxy.example.net", auth: withPassword.DRIFTNET_READ_KEY }), withPassword), "valid read key in header vouches for the host");
  assert.ok(hostAllowed(req({ host: "proxy.example.net", url: `/llms.txt?key=${withPassword.DRIFTNET_READ_KEY}` }), withPassword), "valid read key in URL vouches for the host");
});

test("the throttle counts the socket peer; forwarded headers count only from a local proxy", () => {
  assert.equal(clientIp(req({ ip: "203.0.113.9", headers: { "x-forwarded-for": "1.2.3.4", "cf-connecting-ip": "5.6.7.8" } }), {}), "203.0.113.9");
  // cf-connecting-ip is believed only with Cloudflare in front; behind nginx a client could send it itself.
  const cf = { ip: "::ffff:127.0.0.1", headers: { "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "9.9.9.9" } };
  assert.equal(clientIp(req(cf), {}), "9.9.9.9", "no Cloudflare configured: the proxy's own x-forwarded-for entry");
  assert.equal(clientIp(req(cf), { DRIFTNET_TRUST_PROXY: "cloudflare" }), "5.6.7.8");
  assert.equal(clientIp(req(cf), { DRIFTNET_TUNNEL_URL: "https://x.trycloudflare.com" }), "5.6.7.8", "a tunnel driftnet started is Cloudflare");
  assert.equal(clientIp(req(cf), { DRIFTNET_TRUST_PROXY: "none" }), "::ffff:127.0.0.1");
  assert.equal(clientIp(req({ ip: "::ffff:127.0.0.1", headers: { "cf-connecting-ip": "5.6.7.8" } }), {}), "::ffff:127.0.0.1", "a forged cf header alone changes nothing");
  assert.equal(clientIp(req({ headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4, 7.7.7.7" } }), {}), "7.7.7.7", "the last entry is the proxy's own sighting");
  assert.equal(clientIp(req(), {}), "127.0.0.1");
});

test("a protective setting means here what the startup check takes it for: capitals and spaces don't switch it off", () => {
  const typed = { DRIFTNET_TOKEN: "admin-pass-123", DRIFTNET_READ_KEY: "share-key-abcdefghijkl" };
  const cf = { headers: { "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "9.9.9.9" } };
  for (const write of [(v: string) => v, (v: string) => v.toUpperCase(), (v: string) => ` ${v} `]) {
    const set = (values: Record<string, string>) => {
      const checked: NodeJS.ProcessEnv = { ...typed, ...values };
      assert.doesNotThrow(() => validateLocalConfig({ ...checked }), JSON.stringify(values));
      return checked;
    };
    assert.equal(canRead(req({ ip: "203.0.113.9" }), set({ DRIFTNET_ACCESS: write("private") })), false, JSON.stringify(write("private")));
    assert.equal(isTrustedLocal(req(), set({ DRIFTNET_LOCAL_TRUST: write("off") })), false);
    assert.equal(clientIp(req(cf), set({ DRIFTNET_TRUST_PROXY: write("none") })), "127.0.0.1");
    assert.equal(clientIp(req(cf), set({ DRIFTNET_TRUST_PROXY: write("cloudflare") })), "5.6.7.8");
  }
});

test("an extension origin is trusted, or only one extension when DRIFTNET_EXTENSION_ID pins it", async () => {
  const { foreignOrigin } = await import("../src/access.ts");
  const ext = (id: string) => req({ headers: { origin: `chrome-extension://${id}` } });
  assert.equal(foreignOrigin(ext("abc"), {}), false, "unpinned: any extension, as before");
  assert.equal(foreignOrigin(ext("abc"), { DRIFTNET_EXTENSION_ID: "abc" }), false);
  assert.equal(foreignOrigin(ext("evil"), { DRIFTNET_EXTENSION_ID: "abc" }), true, "another extension is refused");
});

test("DRIFTNET_LOCAL_TRUST=off: this machine needs the password like everyone else", () => {
  const strict = { DRIFTNET_TOKEN: "admin-pass-123", DRIFTNET_LOCAL_TRUST: "off" };
  assert.ok(isTrustedLocal(req(), { DRIFTNET_TOKEN: "admin-pass-123" }), "by default this machine is the owner, password or not");
  assert.ok(!isTrustedLocal(req(), strict));
  assert.equal(role(req(), strict), "reader");
  assert.equal(role(req(), { ...strict, DRIFTNET_ACCESS: "private" }), "none");
  assert.ok(!isAdmin(req({ headers: { origin: `chrome-extension://${STORE_EXTENSION_ID}` } }), strict));
  assert.ok(isAdmin(req({ auth: "admin-pass-123" }), strict));
});

test("a browser session stands in for the password until it ends, expires or the password changes", () => {
  const store = createDriftnet({ DRIFTNET_HOME: mkdtempSync(join(tmpdir(), "driftnet-session-")), DRIFTNET_JUDGE: "off" }).store;
  const pw = { DRIFTNET_TOKEN: "admin-pass-123" };
  const day = 24 * 60 * 60 * 1000,
    t0 = Date.now();
  const { token } = createSession(pw.DRIFTNET_TOKEN, store, t0);
  assert.match(token, /^dns_[\w-]{32}$/);
  assert.ok(isAdmin(req({ auth: token, host: "nas.example.com", ip: "192.0.2.10" }), pw, store));
  assert.ok(isPassword(req({ auth: token, host: "nas.example.com", ip: "192.0.2.10" }), pw, store), "it opens what the password opens");
  assert.ok(!isPasswordItself(req({ auth: token }), pw), "but it is not the password: it cannot mint sessions");
  assert.ok(hostAllowed(req({ auth: token, host: "proxy.example.com" }), pw, store));
  assert.ok(!isAdmin(req({ auth: token, host: "nas.example.com", ip: "192.0.2.10" }), pw), "without the store nothing is known");
  assert.ok(!store.getState("web_sessions")!.includes(token.slice(4)), "the database never holds the session itself");

  assert.ok(!sessionOk(token, "another-password", store, t0), "a changed password ends every session");
  assert.ok(!sessionOk(token, undefined, store, t0), "and so does removing it");
  assert.ok(!sessionOk("dns_" + "x".repeat(32), pw.DRIFTNET_TOKEN, store, t0));
  assert.ok(!sessionOk(pw.DRIFTNET_TOKEN, pw.DRIFTNET_TOKEN, store, t0), "the password is not a session");

  assert.ok(sessionOk(token, pw.DRIFTNET_TOKEN, store, t0 + 29 * day), "30 days from its last use");
  assert.ok(sessionOk(token, pw.DRIFTNET_TOKEN, store, t0 + 58 * day), "using it extended it");
  assert.ok(!sessionOk(token, pw.DRIFTNET_TOKEN, store, t0 + 89 * day), "left alone, it expires");

  const other = createSession(pw.DRIFTNET_TOKEN, store, t0).token;
  const mine = createSession(pw.DRIFTNET_TOKEN, store, t0).token;
  assert.ok(endSession(mine, pw.DRIFTNET_TOKEN, store, t0));
  assert.ok(!sessionOk(mine, pw.DRIFTNET_TOKEN, store, t0), "signed out");
  assert.ok(sessionOk(other, pw.DRIFTNET_TOKEN, store, t0), "signing out ends that browser only");
  assert.ok(!endSession(mine, pw.DRIFTNET_TOKEN, store, t0));

  for (let i = 0; i < 60; i++) createSession(pw.DRIFTNET_TOKEN, store, t0 + i);
  assert.equal(JSON.parse(store.getState("web_sessions")!).length, 50, "the list is bounded");
});
