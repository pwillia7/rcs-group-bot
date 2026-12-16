import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyPhotoRef, PHOTO_EXPECT_MS, waitForPhoto, type PhotoRef } from "../agent/lib/photo-wait";

test("classifyPhotoRef: ordinary questions don't point at a photo", () => {
  for (const t of [
    "what's the weather this weekend in Austin",
    "who won the cowboys game last night",
    "remind me at 5 to call mom",
    "make a picture of a dog surfing a huge wave",
    "tell me a joke about lawyers please",
    "these days everyone has an opinion about AI, what's yours",
    "is this week's game on tv anywhere",
    "what should we get for dinner tonight guys",
  ])
    assert.equal(classifyPhotoRef(t), "none", t);
});

test("classifyPhotoRef: explicit references and edits", () => {
  for (const t of [
    "what's this",
    "who is this?",
    "make this a painting",
    "turn these into a comic",
    "is this real",
    "what do you think of this photo",
    "thoughts on that pic",
    "lol look at this",
    "who's that?",
  ])
    assert.equal(classifyPhotoRef(t), "explicit", t);
});

test("classifyPhotoRef: maybe-a-picture messages get the short grace", () => {
  for (const t of ["thoughts?", "rate my outfit", "make it darker please", "this is hilarious lol", "can you roast him real quick", "check out my new selfie from the beach"])
    assert.equal(classifyPhotoRef(t), "ambiguous", t);
});

/** A fake clock: sleep moves time, `pendingAt` says when the connector flags a photo and for how long. */
function sim(pendingFrom: number | null, pendingFor = 0) {
  let now = 0;
  let checks = 0;
  return {
    deps: {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
      pending: async () => {
        checks++;
        return pendingFrom != null && now >= pendingFrom && now < pendingFrom + pendingFor;
      },
    },
    checks: () => checks,
  };
}

test("waitForPhoto: an ordinary question starts at once (one check, no sleep)", async () => {
  const s = sim(null);
  const r = await waitForPhoto("none", false, s.deps);
  assert.equal(r.waitedMs, 0);
  assert.equal(s.checks(), 1);
});

test("waitForPhoto: an upload already in flight is waited for, even for an ordinary question", async () => {
  const s = sim(0, 4_000);
  const r = await waitForPhoto("none", false, s.deps);
  assert.ok(r.sawPending);
  assert.ok(r.waitedMs >= 4_000 && r.waitedMs < 5_000, String(r.waitedMs));
});

test("waitForPhoto: 'what's this' waits for a slow upload flagged 2 s after the text", async () => {
  const s = sim(2_000, 10_000);
  const r = await waitForPhoto("explicit", false, s.deps);
  assert.ok(r.sawPending);
  assert.ok(r.waitedMs >= 12_000, String(r.waitedMs));
});

test("waitForPhoto: an old picture doesn't stop an explicit reference from waiting for the new upload", async () => {
  // recentPicture is false: the only picture before is hours old.
  const s = sim(6_000, 3_000);
  const r = await waitForPhoto("explicit", false, s.deps);
  assert.ok(r.sawPending, "must not answer about the old photo while the new one uploads");
});

test("waitForPhoto: explicit with nothing coming gives up after the watch window", async () => {
  const s = sim(null);
  const r = await waitForPhoto("explicit", false, s.deps);
  assert.equal(r.waitedMs, PHOTO_EXPECT_MS);
  assert.equal(r.sawPending, false);
});

test("waitForPhoto: ambiguous keeps the 1.5 s grace with two checks; a recent picture shortens explicit to it", async () => {
  for (const [ref, recent] of [
    ["ambiguous", false],
    ["explicit", true],
  ] as [PhotoRef, boolean][]) {
    const s = sim(null);
    const r = await waitForPhoto(ref, recent, s.deps);
    assert.equal(r.waitedMs, 1_500);
    assert.equal(s.checks(), 2);
  }
});
