import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { addJob, cancelJob, describeJob, type Job, keepReport, listJobs, morningSummary, nextJob, readReport, resumeJob, roundPrompt, roundRunning, settleRound, SHARE_MS, startRound, startsWhen } from "../agent/lib/overnight";
import { localTime, notAtNight, overnightOn, roundOf, roundRequest } from "../agent/lib/overnight-turn";
import { FakeRedis } from "./fake-redis";

/** Central time on a January day (UTC-6). */
const at = (day: number, hhmm: string) => Date.parse(`2027-01-${String(day).padStart(2, "0")}T${hhmm}:00-06:00`);
let fake: FakeRedis, r: ReturnType<FakeRedis["asRedis"]>;
let sent: { prompt: string; request: string }[];
beforeEach(() => {
  fake = new FakeRedis();
  r = fake.asRedis();
  sent = [];
});
const add = async (title: string, now: number) => (await addJob("c", { title, task: `do ${title}`, by: "Sam" }, now, r)) as Job;
const start = (now: number, ready = true) => ((fake.clock.now = now), startRound("c", async (prompt, request) => void sent.push({ prompt, request }), async () => ready, now, r));
async function finish(request: string, text: string | null, now: number, { minutes = 18, calls = 5, ok = true } = {}) {
  fake.clock.now = now;
  await r.hset(`gm:turn-clock:request:${request}`, { start: now - minutes * 60_000, ...Object.fromEntries(Array.from({ length: calls }, (_, i) => [`s:${i}`, `other:${now}`])), ...Object.fromEntries(Array.from({ length: calls }, (_, i) => [`e:${i}`, now])) });
  if (text !== null) await keepReport("c", request, text, r);
  return settleRound("c", request, ok, now, r);
}
async function morning(now: number) {
  fake.clock.now = now;
  const posts: string[] = [];
  await morningSummary("c", async (t) => posts.push(t), now, r);
  return posts;
}

test("Central time, daylight saving included", () => {
  assert.deepEqual(localTime(at(4, "00:59")), { day: "2027-01-04", minutes: 59 });
  assert.deepEqual(localTime(Date.parse("2027-07-04T05:30:00Z")), { day: "2027-07-04", minutes: 30 });
  assert.equal(startsWhen(at(4, "02:00")), "in the next minutes");
  assert.equal(startsWhen(at(4, "05:45")), "after 1 AM");
});

test("rounds start only from 1 to 5:40, one at a time, and only when Qwen can run", async () => {
  await add("pages", at(3, "14:00"));
  for (const t of ["00:59", "05:40", "08:00", "14:01"]) assert.equal(await start(at(4, t)), null, t);
  assert.equal(await start(at(4, "01:00"), false), null);
  assert.equal(await roundRunning("c", r), false);
  const first = await start(at(4, "01:01"));
  assert.match(first!, /^overnight:[0-9a-f]{8}:1$/);
  assert.equal(await start(at(4, "01:02")), null);
  assert.equal(sent.length, 1);
});

test("a night: rounds go on from the last report until done, and the group hears once at 8", async () => {
  const job = await add("pages", at(3, "14:00"));
  const one = (await start(at(4, "01:00")))!;
  assert.match(sent[0]!.prompt, /round 1.*Nothing is done yet/s);
  assert.equal((await finish(one, "**NOT DONE.** Hub is live: https://x.test/doc/1. Left: map.", at(4, "01:18")))?.status, "waiting");
  const two = (await start(at(4, "01:19")))!;
  assert.equal(two, roundRequest(job.id, 2));
  assert.match(sent[1]!.prompt, /Where the last round left it:\nHub is live/);
  assert.equal((await finish(two, "DONE: hub and map are live.", at(4, "01:40")))?.status, "done");
  assert.equal(await start(at(4, "01:41")), null);
  assert.deepEqual(await morning(at(4, "07:59")), []);
  assert.deepEqual(await morning(at(4, "08:00")), ["🌙 Overnight work\n\n✅ pages (Sam): hub and map are live."]);
  assert.deepEqual(await morning(at(4, "08:01")), []);
  assert.deepEqual(await listJobs("c", r), []);
});

test("two nights without finishing, then the group is asked", async () => {
  const job = await add("big", at(3, "14:00"));
  await finish((await start(at(4, "01:00")))!, "NOT DONE. Half.", at(4, "01:20"));
  assert.match((await morning(at(4, "08:00")))[0]!, /⏳ big \(Sam\): Half\.\nI'll go on with it tonight/);
  await finish((await start(at(5, "01:00")))!, "NOT DONE. Most.", at(5, "01:20"));
  assert.match((await morning(at(5, "08:00")))[0]!, /2 nights on it\. Want me to keep going tonight\?/);
  assert.equal(await start(at(6, "01:00")), null);
  assert.deepEqual(await morning(at(6, "08:00")), [], "asked once");
  await resumeJob("c", job.id, "skip the map", r);
  assert.ok(await start(at(7, "01:00")));
  assert.match(sent.at(-1)!.prompt, /Added later: skip the map/);
});

test("a job that has had its share goes behind the others", () => {
  const j = (id: string, addedAt: number, ms: number) => ({ id, addedAt, status: "waiting", tonight: { day: "d", ms } }) as Job;
  assert.equal(nextJob([j("a", 1, 10), j("b", 2, 0)], "d")!.id, "a");
  assert.equal(nextJob([j("a", 1, SHARE_MS), j("b", 2, 0)], "d")!.id, "b");
  assert.equal(nextJob([j("a", 1, SHARE_MS), j("b", 2, 0)], "next night")!.id, "a");
  assert.equal(nextJob([{ ...j("a", 1, 0), status: "paused" }], "d"), undefined);
});

test("a round that failed or said nothing keeps the last good report; two in a row stop the job", async () => {
  await add("x", at(3, "14:00"));
  await finish((await start(at(4, "01:00")))!, "NOT DONE. Page one is live.", at(4, "01:20"));
  const gone = await finish((await start(at(4, "01:21")))!, null, at(4, "01:25"));
  assert.deepEqual([gone?.report, gone?.idle, gone?.status], ["Page one is live.", 1, "waiting"]);
  const failed = await finish((await start(at(4, "01:26")))!, null, at(4, "01:27"), { ok: false });
  assert.deepEqual([failed?.status, failed?.why], ["paused", "stuck"]);
  assert.match((await morning(at(4, "08:00")))[0]!, /Page one is live\.\nI got stuck/);
});

test("a question ends the job's night and is asked in the morning", async () => {
  await add("x", at(3, "14:00"));
  await finish((await start(at(4, "01:00")))!, "BLOCKED: which hub do you mean, old or new?", at(4, "01:05"));
  assert.equal(await start(at(4, "01:06")), null);
  assert.match((await morning(at(4, "08:00")))[0]!, /which hub do you mean, old or new\?\nAnswer that/);
});

test("cancelled while its round runs: the next job isn't held up, and it doesn't come back", async () => {
  const job = await add("x", at(3, "14:00"));
  await add("y", at(3, "15:00"));
  const round = (await start(at(4, "01:00")))!;
  await cancelJob("c", job.id, r);
  assert.equal(await finish(round, "DONE", at(4, "01:20")), null);
  assert.deepEqual((await listJobs("c", r)).map((j) => j.title), ["y"]);
  assert.ok(await start(at(4, "01:21")));
});

test("a round that couldn't be sent frees the queue and gets a new key", async () => {
  await add("x", at(3, "14:00"));
  await assert.rejects(startRound("c", async () => { throw new Error("down"); }, async () => true, at(4, "01:00"), r), /down/);
  assert.match((await start(at(4, "01:01")))!, /:2$/);
});

test("the summary: jobs it never got to are named, ones added this morning aren't, a running round is waited for", async () => {
  await add("missed", at(3, "14:00"));
  await add("new", at(4, "07:30"));
  fake.clock.now = at(4, "05:39");
  await r.set("gm:overnight-running:c", "overnight:ab:1", { ex: 9e4 });
  assert.deepEqual(await morning(at(4, "08:10")), []);
  assert.deepEqual(await morning(at(4, "08:45")), ["🌙 Overnight work\n\n⏳ missed (Sam): I didn't get to it last night. It's on for tonight."]);
});

test("a summary that couldn't be posted is posted a minute later", async () => {
  await add("x", at(3, "14:00"));
  await finish((await start(at(4, "01:00")))!, "DONE. Live.", at(4, "01:20"));
  fake.clock.now = at(4, "08:00");
  await assert.rejects(morningSummary("c", async () => { throw new Error("redis"); }, at(4, "08:00"), r));
  assert.equal((await morning(at(4, "08:01"))).length, 1);
});

test("the same job twice is one, and the queue has an end", async () => {
  await add("Hub", 1);
  assert.ok("already" in ((await addJob("c", { title: "hub ", task: "t", by: "x" }, 2, r)) as object));
  for (let i = 0; i < 9; i++) await add(`j${i}`, i);
  assert.equal(await addJob("c", { title: "one more", task: "t", by: "x" }, 2, r), "full");
  assert.match(describeJob((await listJobs("c", r))[0]!), /for Sam, starts/);
});

test("reports are read whatever they're dressed in", () => {
  assert.deepEqual(readReport("**DONE** - all live"), { state: "done", report: "all live" });
  assert.deepEqual(readReport("NOT DONE: map left"), { state: "not done", report: "map left" });
  assert.equal(readReport("Done.\nHub is live").state, "done");
  assert.equal(readReport("DONE The hub is live").state, "done");
  assert.deepEqual(readReport("Done with the hub, map left"), { state: "not done", report: "Done with the hub, map left" });
  assert.deepEqual(readReport("I fixed the hub, all done"), { state: "not done", report: "I fixed the hub, all done" });
});

test("only a round's request counts as one", () => {
  assert.deepEqual(roundOf(roundRequest("0a1b2c3d", 4)), { jobId: "0a1b2c3d", round: 4 });
  for (const v of ["135587", "", undefined, "overnight:zz:1"]) assert.equal(roundOf(v), null);
  const ctx = (request: string) => ({ session: { auth: { current: { attributes: { request } } } } });
  assert.match(notAtNight(ctx("overnight:ab:1")), /nothing is posted/);
  assert.equal(notAtNight(ctx("135587")), "");
  assert.match(roundPrompt({ title: "t", task: "x", by: "Sam", addedAt: 0 } as Job, 1), /DONE, NOT DONE, or BLOCKED/);
});

test("on with your own Qwen, and with only Claude when asked for", () => {
  const { QWEN_BASE_URL, OVERNIGHT } = process.env;
  const on = (qwen: string, flag?: string) => {
    process.env.QWEN_BASE_URL = qwen;
    if (flag) process.env.OVERNIGHT = flag;
    else delete process.env.OVERNIGHT;
    return overnightOn();
  };
  assert.deepEqual([on(""), on("http://pc"), on("http://pc", "off"), on("", "on")], [false, true, false, true]);
  Object.assign(process.env, { QWEN_BASE_URL: QWEN_BASE_URL ?? "", OVERNIGHT: OVERNIGHT ?? "" });
});

test("rounds that break before doing anything get more tries than ones that get nowhere", async () => {
  const job = await add("pages", at(3, "14:00"));
  for (let i = 0; i < 5; i++) {
    const t = at(4, `02:${i}0`);
    assert.equal((await listJobs("c", r))[0]!.status, "waiting", `try ${i + 1}`);
    await finish((await start(t))!, null, t + 60_000, { calls: 0, ok: false });
  }
  const [after] = await listJobs("c", r);
  assert.deepEqual([after!.status, after!.why, after!.idle], ["paused", "stuck", 0]);
  await resumeJob("c", job.id, undefined, r);
  await finish((await start(at(4, "03:30")))!, null, at(4, "03:31"), { calls: 0, ok: false });
  assert.equal((await listJobs("c", r))[0]!.status, "waiting");
});
