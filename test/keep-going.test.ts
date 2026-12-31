import assert from "node:assert/strict";
import { test } from "node:test";

import { claimKeepGoing, isKeepGoing, releaseKeepGoing, wantsRound } from "../agent/lib/keep-going";
import { FakeRedis } from "./fake-redis";

test("only the bare request counts as keep going", () => {
  for (const t of ["keep going", "Keep going.", "keep working.", ", keep going!", "please keep going", "continue", "keep going please", "Keep going now"]) assert.ok(isKeepGoing(t), t);
  for (const t of ["keep going with sam's page", "keep doing you and keep working", "continue the video", "keep analyzing the data", "go", ""]) assert.ok(!isKeepGoing(t), t);
});

test("any keep going counts as a round, except for tonight or a video", () => {
  for (const t of ["keep going", "keep going now", "keep going with sam's page", ", keep working on the backfill"]) assert.ok(wantsRound(t), t);
  for (const t of ["keep going on that tonight", "keep working on it overnight", "continue the video", "make a page"]) assert.ok(!wantsRound(t), t);
});

test("one waits per person; the next counts once its turn has started", async () => {
  const fake = new FakeRedis(), r = fake.asRedis();
  const claim = (who: string, id: string, at = 0) => claimKeepGoing("c", who, id, at, r);
  assert.equal(await claim("pat", "1"), true);
  assert.equal(await claim("pat", "1"), true, "a retried webhook is the same message");
  assert.equal(await claim("pat", "2"), false);
  assert.equal(await claim("sam", "3"), true);
  await releaseKeepGoing("c", "pat", "2", r);
  assert.equal(await claim("pat", "4"), false, "only its own turn frees it");
  await releaseKeepGoing("c", "pat", "1", r);
  assert.equal(await claim("pat", "5"), true);
  assert.equal(await claim("pat", "6", 7 * 3600_000), true, "one that never ran doesn't block for good");
});
