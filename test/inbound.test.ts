import assert from "node:assert/strict";
import { test } from "node:test";

import { claimInbound, finishInbound, releaseInbound, restoreBacklog, takeBacklog } from "../agent/lib/inbound";
import { keys } from "../agent/lib/redis";
import { FakeRedis } from "./fake-redis";

test("claim: a retry while the first request runs is busy; after done it's a no-op; a failure frees it", async () => {
  const f = new FakeRedis();
  const r = f.asRedis();
  assert.equal(await claimInbound("m1", r), "claimed");
  assert.equal(await claimInbound("m1", r), "busy");
  await finishInbound("m1", r);
  assert.equal(await claimInbound("m1", r), "done");

  assert.equal(await claimInbound("m2", r), "claimed");
  await releaseInbound("m2", r);
  assert.equal(await claimInbound("m2", r), "claimed", "a failed attempt must not block the retry");
});

test("claim: a request that died mid-way stops blocking once the busy claim expires", async () => {
  const f = new FakeRedis();
  const r = f.asRedis();
  assert.equal(await claimInbound("m3", r), "claimed");
  f.clock.now += 121_000;
  assert.equal(await claimInbound("m3", r), "claimed");
});

test("takeBacklog empties the lines and photos in one MULTI", async () => {
  const f = new FakeRedis();
  const r = f.asRedis();
  await r.rpush(keys.recent("c"), "a", "b");
  await r.rpush(keys.recentMedia("c"), JSON.stringify({ key: "m1", mimeType: "image/jpeg", at: 5 }));
  f.calls = [];
  const got = await takeBacklog("c", r);
  assert.deepEqual(got, { lines: ["a", "b"], media: [{ key: "m1", mimeType: "image/jpeg", at: 5 }] });
  assert.deepEqual(f.calls, ["multi", "lrange", "del", "lrange", "del"]);
  assert.equal(await r.llen(keys.recent("c")), 0);
  assert.equal(await r.llen(keys.recentMedia("c")), 0);
});

test("restoreBacklog puts lines and photos back in front, in order, ahead of ones that arrived since", async () => {
  const f = new FakeRedis();
  const r = f.asRedis();
  await r.rpush(keys.recent("c"), "a", "b");
  await r.rpush(keys.recentMedia("c"), JSON.stringify({ key: "m1", mimeType: "image/jpeg" }));
  const { lines, media } = await takeBacklog("c", r);
  await r.rpush(keys.recent("c"), "c-new");
  await restoreBacklog("c", lines, media, r);
  assert.deepEqual(await r.lrange(keys.recent("c"), 0, -1), ["a", "b", "c-new"]);
  assert.deepEqual((await takeBacklog("c", r)).media, [{ key: "m1", mimeType: "image/jpeg" }]);
});
