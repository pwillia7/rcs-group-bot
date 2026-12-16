import assert from "node:assert/strict";
import { test } from "node:test";

import { pushCapped } from "../agent/lib/redis";
import { FakeRedis } from "./fake-redis";

test("pushCapped: RPUSH+EXPIRE in one round trip; LTRIM only past the cap", async () => {
  const f = new FakeRedis();
  const r = f.asRedis();
  await pushCapped("k", ["l1"], 3, 100, r);
  assert.deepEqual(f.calls, ["pipeline", "rpush", "expire"]);
  for (let i = 2; i <= 4; i++) await pushCapped("k", [`l${i}`], 3, 100, r);
  assert.equal(f.calls.filter((c) => c === "ltrim").length, 1);
  assert.deepEqual(await r.lrange("k", 0, -1), ["l2", "l3", "l4"]);
});

test("pushCapped: the TTL counts from the last line", async () => {
  const f = new FakeRedis();
  const r = f.asRedis();
  for (let i = 0; i < 5; i++) {
    await pushCapped("k", [`l${i}`], 40, 100, r);
    f.clock.now += 60_000;
  }
  assert.equal(await r.llen("k"), 5);
});
