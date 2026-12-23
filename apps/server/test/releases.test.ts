import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDriftnet, type Driftnet } from "@driftnet/core";
import { hasReleaseWatches } from "../src/cloud/releases.ts";
import { releaseRepo, releaseTick } from "../src/releases.ts";

const judgement = { isAiTool: 1, category: "other", kind: "repo" as const, worth: "normal" as const, engine: "rules" as const, confidence: 1 };
const release = (id: number, date: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag_name: `v${id}`,
  name: `Version ${id}`,
  published_at: date,
  html_url: `https://github.com/acme/project/releases/tag/v${id}`,
  body: `Changes ${id}`,
  draft: false,
  prerelease: false,
  ...extra,
});
function setup(): { dn: Driftnet; id: number; home: string } {
  const home = mkdtempSync(join(tmpdir(), "driftnet-releases-"));
  const dn = createDriftnet({ DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off" });
  const item = dn.store.upsert({ url: "https://github.com/acme/project", aliases: [], title: "project", judgement, summary: null, flags: [], source: "fixture" });
  return { dn, id: item.id, home };
}

test("release tracking baselines, records new stable releases and survives reopening", async () => {
  const { dn, id, home } = setup();
  assert.equal(hasReleaseWatches(home), false);
  assert.equal(releaseRepo(dn.store.get(id)!), "acme/project");
  dn.store.setReleaseWatch(id, "acme/project");
  assert.equal(hasReleaseWatches(home), true);
  let now = Date.now(),
    sent = 0;
  let rows = [release(1, "2025-01-01T00:00:00Z")];
  const fetcher = async () => Response.json(rows);
  const opts = {
    now: () => now,
    fetch: fetcher,
    notify: async () => {
      sent++;
    },
  };
  assert.equal(await releaseTick(dn, {}, opts), 1);
  assert.equal(dn.store.releaseWatch(id)?.initialized, 1);
  assert.deepEqual(dn.store.releaseEvents(id), []);
  assert.equal(sent, 0);
  now += 6 * 60 * 60_000 + 1;
  rows = [release(2, "2025-02-01T00:00:00Z"), release(3, "2025-03-01T00:00:00Z", { prerelease: true }), release(4, "2025-02-01T00:00:00Z"), rows[0]!];
  assert.equal(await releaseTick(dn, {}, opts), 1);
  assert.deepEqual(new Set(dn.store.releaseEvents(id).map((r) => r.tag)), new Set(["v2", "v4"]));
  assert.equal(sent, 1);
  dn.store.close();
  const reopened = createDriftnet({ DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off" });
  now += 6 * 60 * 60_000 + 1;
  await releaseTick(reopened, {}, opts);
  assert.equal(sent, 1, "same releases do not notify twice after restart");
  assert.equal(reopened.store.releaseEvents(id).length, 2);
  reopened.store.setReleaseWatch(id, null);
  assert.equal(hasReleaseWatches(home), false);
  assert.deepEqual(reopened.store.releaseEvents(id), []);
  reopened.store.close();
});

test("concurrent schedulers share a lease and disabling invalidates an in-flight check", async () => {
  const { dn, id, home } = setup();
  const peer = createDriftnet({ DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off" });
  dn.store.setReleaseWatch(id, "acme/project");
  let unblock!: () => void, entered!: () => void;
  const gate = new Promise<void>((ok) => {
    unblock = ok;
  });
  const started = new Promise<void>((ok) => {
    entered = ok;
  });
  let calls = 0;
  const fetcher = async () => {
    calls++;
    entered();
    await gate;
    return Response.json([release(1, "2025-01-01T00:00:00Z")]);
  };
  const first = releaseTick(dn, {}, { fetch: fetcher });
  await started;
  assert.equal(await releaseTick(peer, {}, { fetch: fetcher }), 0);
  dn.store.setReleaseWatch(id, null);
  dn.store.setReleaseWatch(id, "acme/project");
  unblock();
  await first;
  assert.equal(calls, 1);
  assert.equal(dn.store.releaseWatch(id)?.initialized, 0);
  assert.deepEqual(dn.store.releaseEvents(id), []);
  peer.store.close();
  dn.store.close();
});

test("failed or oversized histories preserve the baseline for retry", async () => {
  const { dn, id } = setup();
  dn.store.setReleaseWatch(id, "acme/project");
  let now = Date.now(),
    calls = 0;
  const fetcher = async () => {
    calls++;
    return Response.json(Array.from({ length: 100 }, (_, i) => release(calls * 100 + i, "2025-01-01T00:00:00Z")));
  };
  await releaseTick(dn, {}, { fetch: fetcher, now: () => now });
  assert.equal(calls, 10);
  assert.equal(dn.store.releaseWatch(id)?.initialized, 0);
  assert.match(dn.store.releaseWatch(id)?.lastError ?? "", /1000 or more/);
  now += 24 * 60 * 60_000 + 1;
  await releaseTick(dn, {}, { fetch: async () => Response.json([]), now: () => now });
  assert.equal(dn.store.releaseWatch(id)?.initialized, 1);
  assert.equal(dn.store.releaseWatch(id)?.lastError, null);
  dn.store.close();
});

test("GitHub rate limits pause checks and do not advance the baseline", async () => {
  const { dn, id } = setup();
  dn.store.setReleaseWatch(id, "acme/project");
  let now = Date.now(),
    calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response("", { status: 429, headers: { "retry-after": "120" } });
  };
  await releaseTick(dn, {}, { fetch: fetcher, now: () => now });
  assert.equal(dn.store.releaseWatch(id)?.initialized, 0);
  assert.match(dn.store.releaseWatch(id)?.lastError ?? "", /429/);
  now += 60_000;
  assert.equal(await releaseTick(dn, {}, { fetch: fetcher, now: () => now }), 0);
  assert.equal(calls, 1);
  dn.store.close();
});
