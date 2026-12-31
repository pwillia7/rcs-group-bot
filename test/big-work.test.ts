import assert from "node:assert/strict";
import { test } from "node:test";

import { BIG_A_DAY, claimBig, claimRound, freeWorkerSlot, refuseWorker, ROUNDS_A_DAY, roundsLeft } from "../agent/lib/big-work";
import { keys } from "../agent/lib/redis";
import { limitTurn } from "../agent/lib/turn-budget";
import { FakeRedis } from "./fake-redis";

process.env.OVERNIGHT = "on"; // the end note offers the night only then

const NOON = Date.parse("2026-12-31T12:00:00-06:00"), MIN = 60_000;
const setup = () => new FakeRedis().asRedis();
const call = (request: unknown, callId = "c1") => ({ session: "s", callId, request });
const NIGHT = "overnight:ab12:1";

test("no workers by day, whoever or whatever asks, and a refusal holds no slot", async () => {
  const r = setup();
  for (const request of ["135750", undefined, ""]) assert.match((await refuseWorker(call(request), r))!, /only run in overnight work/);
  assert.equal(await r.get(keys.workerSlot), null);
});

test("overnight: one at a time; the same call asked about twice keeps its slot", async () => {
  const r = setup();
  assert.equal(await refuseWorker(call(NIGHT), r), null);
  assert.equal(await refuseWorker(call(NIGHT), r), null);
  assert.match((await refuseWorker(call(NIGHT, "c2"), r))!, /one is running already/);
  await freeWorkerSlot("s", "c2", r);
  assert.match((await refuseWorker(call(NIGHT, "c2"), r))!, /one is running already/, "a refused call's end frees nothing");
  await freeWorkerSlot("s", "c1", r);
  assert.equal(await refuseWorker(call(NIGHT, "c2"), r), null);
  await freeWorkerSlot("other", undefined, r);
  assert.ok(await r.get(keys.workerSlot));
  await freeWorkerSlot("s", undefined, r);
  assert.equal(await r.get(keys.workerSlot), null);
});

test("a few big requests a day per person, then overnight; a new day starts at 6 AM", async () => {
  const r = setup();
  for (let i = 0; i < BIG_A_DAY; i++) assert.ok(await claimBig("gm:a", `r${i}`, NOON, r));
  assert.ok(await claimBig("gm:a", "r0", NOON, r), "the same request counts once");
  assert.equal(await claimBig("gm:a", "next", NOON, r), false);
  assert.ok(await claimBig("gm:b", "x", NOON, r));
  assert.equal(await claimBig("gm:a", "late", NOON + 16 * 60 * MIN, r), false, "4 AM is still the same day");
  assert.ok(await claimBig("gm:a", "morning", NOON + 19 * 60 * MIN, r));
});

test("keep-going rounds: a few a day per person, apart from the big jobs", async () => {
  const r = setup();
  for (let i = 0; i < ROUNDS_A_DAY; i++) {
    assert.ok(await roundsLeft("gm:a", NOON, r));
    assert.ok(await claimRound("gm:a", `m${i}`, NOON, r));
  }
  assert.ok(await claimRound("gm:a", "m0", NOON, r), "a retried webhook is the same message");
  assert.equal(await claimRound("gm:a", "more", NOON, r), false);
  assert.equal(await roundsLeft("gm:a", NOON, r), false);
  assert.ok(await claimRound("gm:b", "x", NOON, r));
  assert.ok(await claimBig("gm:a", "page", NOON, r));
  assert.ok(await claimRound("gm:a", "morning", NOON + 19 * 60 * MIN, r));
});

test("a keep going past the last one gets no tools and only the overnight offer", () => {
  const p = limitTurn({ prompt: [], tools: [{}], toolChoice: { type: "auto" } } as never, { minutes: 0, noRounds: true }) as { prompt: unknown; toolChoice: { type: string } };
  assert.equal(p.toolChoice.type, "none");
  assert.match(JSON.stringify(p.prompt), /used their 3.*overnight/);
});

test("with the day used up, the end note offers only overnight", () => {
  const end = (usedUp: boolean) => JSON.stringify(limitTurn({ prompt: [] }, { minutes: 6, usedUp }).prompt);
  assert.match(end(false), /gets another round now/);
  assert.doesNotMatch(end(true), /gets another round now/);
  assert.match(end(true), /overnight/);
});
