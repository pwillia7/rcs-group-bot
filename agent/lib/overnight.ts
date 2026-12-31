// Long jobs, done at night. By day a request gets one round of work
// (turn-clock.ts) and then the bot asks whether to finish it overnight; a job
// that is plainly big is asked about first (instructions.md). Otherwise one
// person's big job holds everyone's requests for hours.
//
// One queue, no slots: one request runs at a time anyway.
// schedules/overnight.ts looks every minute from 1 AM and starts a round, a
// turn of its own in the group's session, when none is running. Rounds stay
// short so that someone who writes at 2 AM is answered in between. Nothing is
// posted until the 8 AM summary.
//
// Redis: a hash of jobs, and the round running now (with a TTL, so a turn that
// died doesn't end the night).

import { randomUUID } from "node:crypto";

import type { Redis } from "@upstash/redis";

import { LAST_START, localTime, NIGHT_START, roundOf, roundRequest } from "./overnight-turn";
import { keys, redis } from "./redis";
import { formatLocal } from "./reminders";
import { readClock, type Clock } from "./turn-clock";

const MIN = 60_000;
/** After this much work in a night the other jobs go first. */
export const SHARE_MS = 90 * MIN;
export const MAX_JOBS = 10;
/** Nights a job is worked on before the group is asked whether to go on. */
const MAX_NIGHTS = 2;
/** Rounds in a row that did nothing. */
const MAX_IDLE = 2;
/** Rounds in a row that broke before doing anything: the model's trouble, not the job's. */
const MAX_FAILED = 5;
/** A round takes about 20 minutes, and may wait behind someone's request first. */
const RUNNING_TTL_S = 90 * 60;
const PAUSED_MS = 7 * 24 * 60 * MIN;
const REPORT_MAX = 900;

export type Job = {
  id: string;
  title: string;
  task: string;
  by: string;
  addedAt: number;
  /** paused: waits for someone to say go on (`why`). */
  status: "waiting" | "paused" | "done";
  rounds: number;
  nights: number;
  idle: number;
  failed?: number;
  /** Work in the night of `day`. */
  tonight?: { day: string; ms: number };
  report?: string;
  why?: "blocked" | "stuck" | "nights";
  /** When it was paused. */
  pausedAt?: number;
  /** In a summary already. */
  told?: boolean;
};

const canStart = (minutes: number) => minutes >= NIGHT_START && minutes < LAST_START;

const parse = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;

export async function listJobs(conv: string, r: Redis = redis()): Promise<Job[]> {
  const all = (await r.hgetall<Record<string, unknown>>(keys.overnight(conv))) ?? {};
  return Object.values(all).map((v) => parse<Job>(v)).sort((a, b) => a.addedAt - b.addedAt);
}
const getJob = async (conv: string, id: string, r: Redis) => {
  const v = await r.hget(keys.overnight(conv), id);
  return v ? parse<Job>(v) : null;
};
const save = (conv: string, job: Job, r: Redis) => r.hset(keys.overnight(conv), { [job.id]: JSON.stringify(job) });

export async function addJob(conv: string, input: { title: string; task: string; by: string }, now = Date.now(), r: Redis = redis()): Promise<Job | "full" | { already: Job }> {
  const open = (await listJobs(conv, r)).filter((j) => j.status !== "done");
  const same = open.find((j) => j.title.trim().toLowerCase() === input.title.trim().toLowerCase());
  if (same) return { already: same };
  if (open.length >= MAX_JOBS) return "full";
  const job: Job = { ...input, id: randomUUID().slice(0, 8), addedAt: now, status: "waiting", rounds: 0, nights: 0, idle: 0 };
  await save(conv, job, r);
  return job;
}

export async function cancelJob(conv: string, id: string, r: Redis = redis()): Promise<Job | null> {
  const job = await getJob(conv, id, r);
  if (job) await r.hdel(keys.overnight(conv), id);
  return job;
}

/** Another go, or a change to the job: `more` is added to its instructions. */
export async function resumeJob(conv: string, id: string, more: string | undefined, r: Redis = redis()): Promise<Job | null> {
  const old = await getJob(conv, id, r);
  if (!old || old.status === "done") return null;
  const { why: _why, pausedAt: _at, told: _told, ...rest } = old;
  const job: Job = { ...rest, status: "waiting", nights: 0, idle: 0, failed: 0, task: more ? `${old.task}\n\nAdded later: ${more}` : old.task };
  await save(conv, job, r);
  return job;
}

/** When a waiting job gets its first or next round, in words. */
export const startsWhen = (now = Date.now()): string => (canStart(localTime(now).minutes) ? "in the next minutes" : "after 1 AM");

/** Oldest first, but one that had its share of the night goes behind the others. */
export function nextJob(jobs: Job[], day: string): Job | undefined {
  const share = (j: Job) => (j.tonight?.day === day ? Math.floor(j.tonight.ms / SHARE_MS) : 0);
  return jobs.filter((j) => j.status === "waiting").sort((a, b) => share(a) - share(b) || a.addedAt - b.addedAt)[0];
}

export const roundPrompt = (job: Job, round: number): string =>
  [
    `Overnight work, round ${round} of this job. Nobody just wrote this: ${job.by} asked on ${formatLocal(job.addedAt)} to have it done overnight.`,
    `The job, "${job.title}":\n${job.task}`,
    job.report ? `Where the last round left it:\n${job.report}` : "Nothing is done yet.",
    [
      "How to work:",
      "- You have about 20 minutes in this round, and there are more rounds. Take one piece at a time: finish it and publish it (`document` update, for a page), then start the next. Don't leave checked fixes unpublished, and don't check again what the last round already checked.",
      "- People are asleep. Nothing you write or make is posted now, so no memes, GIFs or polls, and no questions.",
      "- When the job is done, stop. Don't look for extra work.",
      "End with a report on the whole job so far. It starts with DONE, NOT DONE, or BLOCKED (only when you can't go on without an answer from someone; say what you need to know). Then one to four short sentences for the group: what is finished, with links, and what exactly is left. The next round starts from it, and the group reads it at 8 AM.",
    ].join("\n"),
  ].join("\n\n");

/** Starts a round's turn; throws when it couldn't. `request` is also its idempotency key. */
export type StartRound = (prompt: string, request: string) => Promise<unknown>;

/** Starts the next round when it's night, none is running, a job waits and `ready` (the model can run). */
export async function startRound(conv: string, start: StartRound, ready: () => Promise<boolean>, now = Date.now(), r: Redis = redis()): Promise<string | null> {
  const { day, minutes } = localTime(now);
  if (!canStart(minutes)) return null;
  const job = nextJob(await listJobs(conv, r), day);
  if (!job || (await roundRunning(conv, r)) || !(await ready())) return null;
  const round = job.rounds + 1, request = roundRequest(job.id, round);
  if ((await r.set(keys.overnightRunning(conv), request, { nx: true, ex: RUNNING_TTL_S })) !== "OK") return null;
  try {
    // Counted first: a round that never settles must not have its key used again, or eve drops the next one as a repeat.
    await save(conv, { ...job, rounds: round }, r);
    await start(roundPrompt(job, round), request);
    return request;
  } catch (error) {
    await r.del(keys.overnightRunning(conv));
    throw error;
  }
}

/** A round's turn is running or about to: messages to the bot wait for it. */
export const roundRunning = async (conv: string, r: Redis = redis()): Promise<boolean> => (await r.get(keys.overnightRunning(conv))) !== null;

/** A round's reply, kept instead of posted. */
export async function keepReport(conv: string, request: string, text: string, r: Redis = redis()): Promise<void> {
  await r.set(keys.overnightSaid(conv), JSON.stringify({ request, text }), { ex: 24 * 3600 });
}

export function readReport(text: string): { state: "done" | "not done" | "blocked"; report: string } {
  const m = text.match(/^[\s*_#"'`]*(NOT[\s_-]*DONE|UNFINISHED|DONE|BLOCKED)\b[\s*_"'`:.,–—-]*/i);
  // "Done with the hub, the map is left" isn't DONE: in small letters it has to stand alone.
  const alone = !m || m[1] === m[1]!.toUpperCase() || /[.:,!*–—-]\s*$/.test(m[0]) || m[0].length === text.length;
  const word = alone ? (m?.[1]?.toUpperCase() ?? "") : "";
  return { state: word === "DONE" ? "done" : word === "BLOCKED" ? "blocked" : "not done", report: (m && alone ? text.slice(m[0].length) : text).trim() };
}

/** A round's turn ended: note its report and the time it took, and let the next one start. */
export async function settleRound(conv: string, request: string, completed: boolean, now = Date.now(), r: Redis = redis()): Promise<Job | null> {
  const round = roundOf(request);
  if (!round) return null;
  try {
    const job = await getJob(conv, round.jobId, r);
    // Cancelled meanwhile, or an old round that ended after its job moved on.
    if (!job || job.rounds !== round.round || job.status !== "waiting") return null;
    const said = parse<{ request: string; text: string } | null>(await r.get(keys.overnightSaid(conv)));
    const got = said?.request === request ? readReport(said.text) : null;
    const clock = readClock(await r.hgetall<Clock>(keys.turnClock(`request:${request}`)), now);
    const { day } = localTime(now);
    const worked = completed && Boolean(got) && (clock?.calls ?? 1) > 0;
    const broke = !completed && !clock?.calls;
    const next: Job = {
      ...job,
      idle: worked ? 0 : broke ? job.idle : job.idle + 1,
      failed: broke ? (job.failed ?? 0) + 1 : 0,
      tonight: { day, ms: (job.tonight?.day === day ? job.tonight.ms : 0) + (clock?.ms ?? 0) },
      ...(got?.report ? { report: got.report } : {}),
    };
    if (completed && got?.state === "done") next.status = "done";
    else if (completed && got?.state === "blocked") Object.assign(next, { status: "paused", why: "blocked", pausedAt: now });
    else if (next.idle >= MAX_IDLE || next.failed! >= MAX_FAILED) Object.assign(next, { status: "paused", why: "stuck", pausedAt: now });
    await save(conv, next, r);
    return next;
  } finally {
    if ((await r.get(keys.overnightRunning(conv))) === request) await r.del(keys.overnightRunning(conv));
  }
}

const short = (s: string) => (s.length > REPORT_MAX ? `${s.slice(0, REPORT_MAX).trimEnd()}…` : s);

/** One job's lines in the morning summary, and what becomes of it (null: it's finished with). Undefined: nothing to say. */
export function morningLine(job: Job, day: string, now: number): { text: string; job: Job | null } | undefined {
  const head = (icon: string) => `${icon} ${job.title} (${job.by})`;
  const report = job.report ? `: ${short(job.report)}` : "";
  if (job.status === "done") return { text: `${head("✅")}${report || ": done."}`, job: null };
  if (job.status === "paused") {
    if (job.told) return undefined;
    const ask = job.why === "blocked" ? "Answer that and I'll go on tonight." : "I got stuck on it, so I stopped. Tell me if I should try again tonight.";
    return { text: `${head("⏸️")}${report || "."}\n${ask}`, job: { ...job, told: true } };
  }
  if (job.tonight?.day !== day) {
    // Asked for after the night was over: its turn is still to come.
    if (now - job.addedAt < (localTime(now).minutes - LAST_START) * MIN) return undefined;
    return { text: `${head("⏳")}: I didn't get to it last night. It's on for tonight.`, job };
  }
  const nights = job.nights + 1;
  if (nights >= MAX_NIGHTS)
    return { text: `${head("⏸️")}${report || "."}\nThat's ${nights} nights on it. Want me to keep going tonight?`, job: { ...job, nights, status: "paused", why: "nights", pausedAt: now, told: true } };
  return { text: `${head("⏳")}${report || ": not finished."}\nI'll go on with it tonight.`, job: { ...job, nights } };
}

/** The 8 AM summary, once a day; `post` gets it as one or more messages. */
export async function morningSummary(conv: string, post: (text: string, id: string) => Promise<unknown>, now = Date.now(), r: Redis = redis()): Promise<number> {
  const { day, minutes } = localTime(now);
  if (Math.floor(minutes / 60) !== 8) return 0;
  const jobs = await listJobs(conv, r);
  // A round still ending gets a while: its report belongs in here.
  if (!jobs.length || (minutes < 8 * 60 + 45 && (await roundRunning(conv, r)))) return 0;
  if ((await r.set(keys.overnightSummary(conv, day), "1", { nx: true, ex: 26 * 3600 })) !== "OK") return 0;
  const lines = jobs.flatMap((j) => {
    const line = morningLine(j, day, now);
    return line ? [{ id: j.id, ...line }] : [];
  });
  // Posted before the jobs change: a post that fails leaves them for tomorrow's.
  const messages: string[] = [];
  for (const { text } of lines) {
    const last = messages.at(-1);
    if (last !== undefined && last.length + text.length < 1400) messages[messages.length - 1] = `${last}\n\n${text}`;
    else messages.push(last === undefined ? `🌙 Overnight work\n\n${text}` : text);
  }
  try {
    for (const [i, text] of messages.entries()) await post(text, `overnight-summary:${day}:${i}`);
  } catch (error) {
    await r.del(keys.overnightSummary(conv, day));
    throw error;
  }
  for (const { id, job } of lines) await (job ? save(conv, job, r) : r.hdel(keys.overnight(conv), id));
  for (const j of jobs) if (j.status === "paused" && now - (j.pausedAt ?? now) > PAUSED_MS) await r.hdel(keys.overnight(conv), j.id);
  return messages.length;
}

export function describeJob(j: Job): string {
  const state =
    j.status === "done" ? "done, in the 8 AM summary"
    : j.status === "paused" ? (j.why === "blocked" ? "paused, needs an answer" : j.why === "stuck" ? "paused, got stuck" : "paused after two nights, waiting for a yes")
    : j.rounds ? `${j.rounds} round(s) so far, goes on ${startsWhen()}` : `starts ${startsWhen()}`;
  return `${j.id}: "${j.title}" for ${j.by}, ${state}${j.report ? `. Last report: ${short(j.report)}` : ""}`;
}
