import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultDbPath, loadHomeEnv } from "../src/home.ts";
import { Store } from "../src/store.ts";

test(
  "private home, env file, database, and SQLite sidecars have restricted permissions",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const home = mkdtempSync(join(tmpdir(), "driftnet-private-home-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    chmodSync(home, 0o755);
    const envFile = join(home, ".env");
    writeFileSync(envFile, "DRIFTNET_TEST_PERMISSION=value\n", { mode: 0o644 });

    const env: NodeJS.ProcessEnv = { DRIFTNET_HOME: home };
    assert.equal(loadHomeEnv(env), envFile);
    const dbPath = defaultDbPath(env);
    const store = new Store(dbPath);
    try {
      assert.equal(statSync(home).mode & 0o777, 0o700);
      assert.equal(statSync(envFile).mode & 0o777, 0o600);
      assert.equal(statSync(dbPath).mode & 0o777, 0o600);
      assert.equal(readFileSync(envFile, "utf8"), "DRIFTNET_TEST_PERMISSION=value\n");
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          assert.equal(statSync(sidecar).mode & 0o777, 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    } finally {
      store.close();
    }
  },
);
