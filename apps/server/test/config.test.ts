import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, validateCloudConfig, validateLocalConfig } from "../src/config.ts";
import { SETTINGS } from "../src/settings.ts";

test("local config rejects invalid numeric and access values", () => {
  assert.doesNotThrow(() =>
    validateLocalConfig({
      PORT: "8787",
      DRIFTNET_ACCESS: "private",
      DRIFTNET_TOKEN: "long-secret",
    }),
  );
  assert.throws(() => validateLocalConfig({ PORT: "not-a-port" }), ConfigError);
  assert.throws(() => validateLocalConfig({ DRIFTNET_LINKS_PER_HOUR: "0" }), ConfigError);
  assert.throws(() => validateLocalConfig({ DRIFTNET_ACCESS: "private" }), /DRIFTNET_TOKEN/);
  assert.throws(() => validateLocalConfig({ DRIFTNET_ACCESS: "secret" }), /DRIFTNET_ACCESS/);
});

test("the protective settings are kept the way they were understood", () => {
  const env: NodeJS.ProcessEnv = { DRIFTNET_TOKEN: "long-secret", DRIFTNET_ACCESS: " Private ", DRIFTNET_LOCAL_TRUST: "OFF", DRIFTNET_TRUST_PROXY: "None" };
  validateLocalConfig(env);
  assert.deepEqual([env.DRIFTNET_ACCESS, env.DRIFTNET_LOCAL_TRUST, env.DRIFTNET_TRUST_PROXY], ["private", "off", "none"], "the settings page compares them as they are");
  assert.throws(() => validateLocalConfig({ DRIFTNET_ACCESS: "Private" }), /DRIFTNET_TOKEN/);
});

test("whatever the settings page can save, driftnet can start with", () => {
  const numbers = Array.from({ length: 100_001 }, (_, n) => String(n));
  const limited: string[] = [];
  for (const s of SETTINGS) {
    const fits = s.pattern ? numbers.filter((n) => s.pattern!.test(n)) : [];
    if (s.key.includes("_LINKS_")) limited.push(`${s.key} ${fits[0]}-${fits.at(-1)}`);
    for (const value of s.choices ?? (fits.length ? [fits[0]!, fits.at(-1)!] : []))
      assert.doesNotThrow(() => validateLocalConfig({ DRIFTNET_TOKEN: "long-secret", [s.key]: value }), `${s.key}=${value}`);
  }
  assert.deepEqual(limited, ["DRIFTNET_LINKS_PER_MESSAGE 1-999", "DRIFTNET_LINKS_PER_HOUR 1-9999"], "the page's own limits were read");
});

test("settings from the .env file: a protective one or the port stops the start and names the file, a wrong limit only warns", () => {
  const file = "/home/me/.driftnet/.env";
  const check = (env: NodeJS.ProcessEnv, environment: string[] = []) => validateLocalConfig(env, file, new Set(environment));
  for (const [env, said] of [
    [{ DRIFTNET_ACCESS: "privat" }, `DRIFTNET_ACCESS in ${file} must be one of: public, private`],
    [{ DRIFTNET_TRUST_PROXY: "nginx" }, `DRIFTNET_TRUST_PROXY in ${file} must be one of: none, cloudflare`],
    [{ DRIFTNET_LOCAL_TRUST: "no" }, `DRIFTNET_LOCAL_TRUST in ${file} must be one of: on, off`],
    [{ DRIFTNET_ACCESS: "private" }, `DRIFTNET_ACCESS=private in ${file} needs DRIFTNET_TOKEN`],
    [{ DRIFTNET_LOCAL_TRUST: "off" }, `DRIFTNET_LOCAL_TRUST=off in ${file} needs DRIFTNET_TOKEN: without a password nobody could change anything`],
    [{ PORT: "abc" }, `PORT in ${file} must be an integer from 1 to 65535`],
  ] as [NodeJS.ProcessEnv, string][])
    assert.throws(() => check(env), { constructor: ConfigError, message: said });

  const env: NodeJS.ProcessEnv = { DRIFTNET_LINKS_PER_MESSAGE: "abc", DRIFTNET_LINKS_PER_HOUR: "0", DRIFTNET_MEDIA_CACHE_MB: "800" };
  assert.deepEqual(check(env), [
    `DRIFTNET_LINKS_PER_MESSAGE in ${file} must be an integer from 1 to 999; the default is used until you change it.`,
    `DRIFTNET_LINKS_PER_HOUR in ${file} must be an integer from 1 to 100000; the default is used until you change it.`,
  ]);
  assert.deepEqual(env, { DRIFTNET_MEDIA_CACHE_MB: "800" }, "a wrong limit is gone, so the default counts");

  const high: NodeJS.ProcessEnv = { DRIFTNET_LINKS_PER_MESSAGE: "1000", DRIFTNET_LINKS_PER_HOUR: "200000" };
  assert.deepEqual(check(high), [
    `DRIFTNET_LINKS_PER_MESSAGE in ${file} is over the maximum of 999; using 999 until you change it.`,
    `DRIFTNET_LINKS_PER_HOUR in ${file} is over the maximum of 100000; using 100000 until you change it.`,
  ]);
  assert.deepEqual(high, { DRIFTNET_LINKS_PER_MESSAGE: "999", DRIFTNET_LINKS_PER_HOUR: "100000" });

  // Set by the environment itself: that is where to look, and a wrong limit stops the start there as it always did.
  assert.throws(() => check({ DRIFTNET_LINKS_PER_MESSAGE: "abc" }, ["DRIFTNET_LINKS_PER_MESSAGE"]), { message: "DRIFTNET_LINKS_PER_MESSAGE must be an integer from 1 to 999" });
  assert.throws(() => check({ DRIFTNET_ACCESS: "private" }, ["DRIFTNET_ACCESS"]), { message: "DRIFTNET_ACCESS=private needs DRIFTNET_TOKEN" });
  assert.deepEqual(check({ DRIFTNET_ACCESS: "private", DRIFTNET_TOKEN: "long-secret" }, ["DRIFTNET_ACCESS"]), [], "the password may be in the file");
});

test("an empty PORT is no PORT, not port 0", () => {
  for (const PORT of ["", " "]) {
    const env: NodeJS.ProcessEnv = { PORT };
    validateLocalConfig(env);
    assert.equal(env.PORT, undefined);
    const cloud: NodeJS.ProcessEnv = { PORT, DRIFTNET_CLOUD_DOMAIN: "driftnet.app", DRIFTNET_CLOUD_DATA: "/tmp/driftnet" };
    validateCloudConfig(cloud);
    assert.equal(cloud.PORT, undefined);
  }
});

test("cloud config rejects missing domains and half Paddle setup", () => {
  assert.doesNotThrow(() =>
    validateCloudConfig({
      DRIFTNET_CLOUD_DOMAIN: "driftnet.app",
      DRIFTNET_CLOUD_DATA: "/tmp/driftnet",
    }),
  );
  assert.throws(() => validateCloudConfig({}), /DRIFTNET_CLOUD_DOMAIN/);
  assert.throws(
    () =>
      validateCloudConfig({
        DRIFTNET_CLOUD_DOMAIN: "driftnet.app",
        DRIFTNET_CLOUD_DATA: "/tmp/driftnet",
        DRIFTNET_CLOUD_PADDLE_API_KEY: "key",
      }),
    /Paddle configuration is incomplete/,
  );
});
