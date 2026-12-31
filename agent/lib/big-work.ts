// Big jobs by day: a few per person, since each holds everyone else's requests;
// the rest is for the night (lib/overnight.ts). Big: work on one page for
// longer than a normal round (turn-clock.ts).
//
// Background workers only in overnight rounds, one at a time. They don't make
// anything faster: Qwen answers one call at a time, and the chat waits for them
// (measured: with 2 running a call waited 10 s for its first word, with 4 or
// more 46 s, against 1 s). All they do is keep a long read out of the group's
// own conversation, which a 6-minute round doesn't need.
//
// Only while overnight work is on (your own Qwen): a hosted model answers several
// calls at once, and there would be no night to put the rest off to.
//
// Off, with the other limits: TURN_BUDGET=off.

import type { Redis } from "@upstash/redis";
import type { ApprovalContext, ApprovalStatus } from "eve/tools/approval";

import { localTime, overnightOn, roundOf } from "./overnight-turn";
import { keys, redis } from "./redis";

/** Big requests per person from 6 AM to 6 AM. */
export const BIG_A_DAY = 3;
/** "bot keep going" per person from 6 AM to 6 AM, however short the round. */
export const ROUNDS_A_DAY = 3;
/** Backstop: the worker's end or its turn's end frees the slot long before this. */
const SLOT_S = 2 * 3600;

/** Are the limits in this file on? */
export const limitsOn = () => process.env.TURN_BUDGET !== "off" && overnightOn();

const dayOf = (now: number) => localTime(now - 6 * 3600_000).day;

/** Counts the request as one of the person's big ones, once; false when they have none left today. */
export const claimBig = (who: string, request: string, now = Date.now(), r: Redis = redis()): Promise<boolean> => claim(keys.bigWork(dayOf(now), who), request, BIG_A_DAY, now, r);

/** Counts a "keep going" (keep-going.ts) as one of the person's rounds of the day, once; false when they have none left. */
export const claimRound = (who: string, messageId: string, now = Date.now(), r: Redis = redis()): Promise<boolean> =>
  claim(keys.keepGoingDay(dayOf(now), who), messageId, ROUNDS_A_DAY, now, r);

/** Would another "keep going" of theirs still count today? */
export const roundsLeft = async (who: string, now = Date.now(), r: Redis = redis()): Promise<boolean> =>
  Object.keys((await r.hgetall<Record<string, unknown>>(keys.keepGoingDay(dayOf(now), who))) ?? {}).length < ROUNDS_A_DAY;

async function claim(key: string, request: string, max: number, now: number, r: Redis): Promise<boolean> {
  const had = Object.keys((await r.hgetall<Record<string, unknown>>(key)) ?? {});
  if (had.includes(request)) return true;
  if (had.length >= max) return false;
  await r.pipeline().hsetnx(key, request, now).expire(key, 30 * 3600).exec();
  return true;
}

/** Why a worker can't start now, in words for the model, or null (then the slot is this call's). */
export async function refuseWorker(c: { session: string; callId: string; request: unknown }, r: Redis = redis()): Promise<string | null> {
  if (!roundOf(c.request))
    return "No worker: they only run in overnight work, because the chat waits for them and they make nothing faster. Do it yourself, one piece at a time. If it's too big for this round, ask in one short question whether to do it overnight (between 1 and 6 AM, results at 8 AM); after a yes, queue it with `overnight`.";
  const mine = `${c.session}|${c.callId}`;
  if ((await r.set(keys.workerSlot, mine, { nx: true, ex: SLOT_S })) === "OK") return null;
  // eve may ask twice about one call.
  if ((await r.get(keys.workerSlot)) === mine) return null;
  return "No worker: one is running already, and there is never more than one at a time (they would only wait for each other). Wait for its result, or do this part yourself.";
}

/** The worker of this call ended; without `callId`, the turn that started it did. */
export async function freeWorkerSlot(session: string, callId?: string, r: Redis = redis()): Promise<void> {
  const held = await r.get<string>(keys.workerSlot);
  if (held && (callId ? held === `${session}|${callId}` : held.startsWith(`${session}|`))) await r.del(keys.workerSlot);
}

/**
 * The agent's approval policy (agent.ts): refuses a worker with the reason. Not
 * a wrapper in tools/agent.ts: a copy of eve's `agent` tool loses the hidden
 * mark that makes eve run it as a subagent.
 */
export async function workerApproval(ctx: Pick<ApprovalContext, "toolName" | "callId" | "session">): Promise<ApprovalStatus> {
  if (ctx.toolName !== "agent" || !limitsOn()) return undefined;
  try {
    const reason = await refuseWorker({ session: ctx.session.id, callId: ctx.callId, request: ctx.session.auth.current?.attributes?.request });
    return reason ? { type: "denied", reason } : undefined;
  } catch (error) {
    console.warn("[workers] limit not checked", error);
    return undefined;
  }
}
