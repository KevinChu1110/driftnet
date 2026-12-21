import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConfigError,
  validateCloudConfig,
  validateLocalConfig,
} from "../src/config.ts";

test("local config rejects invalid numeric and access values", () => {
  assert.doesNotThrow(() =>
    validateLocalConfig({
      PORT: "8787",
      DRIFTNET_ACCESS: "private",
      DRIFTNET_TOKEN: "long-secret",
    }),
  );
  assert.throws(() => validateLocalConfig({ PORT: "not-a-port" }), ConfigError);
  assert.throws(
    () => validateLocalConfig({ DRIFTNET_LINKS_PER_HOUR: "0" }),
    ConfigError,
  );
  assert.throws(
    () => validateLocalConfig({ DRIFTNET_ACCESS: "private" }),
    /DRIFTNET_TOKEN/,
  );
  assert.throws(
    () => validateLocalConfig({ DRIFTNET_ACCESS: "secret" }),
    /DRIFTNET_ACCESS/,
  );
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
