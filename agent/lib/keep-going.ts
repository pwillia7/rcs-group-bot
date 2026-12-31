// "bot keep going" sent again while the first one still waits is the same
// request. One waits per
// person; the next counts once that one's turn has started.

import type { Redis } from "@upstash/redis";

import { keys, redis } from "./redis";

const STALE_MS = 6 * 3600_000;
const KEEP_GOING = /^(?:please\s+|just\s+)?(?:(?:keep|continue)\s+(?:going|working|it up)|continue|go on|carry on)(?:\s+(?:please|pls|bot|now|again))*[\s.!]*$/i;

/** `text` without the "bot" in front. Only the bare request: "keep going with Sam's page" is its own. */
export const isKeepGoing = (text: string): boolean => KEEP_GOING.test(text.replace(/^[\s,:]+/, ""));

/** Any request for another round, also "keep going with Sam's page": counts toward the day's (big-work.ts). Asking for tonight doesn't. */
export const wantsRound = (text: string): boolean =>
  isKeepGoing(text) || (/^[\s,:]*(?:please\s+|just\s+)?(?:keep|continue)\s+(?:going|working)\b/i.test(text) && !/\b(?:tonight|overnight)\b/i.test(text));

/** True when this one should run; false when the sender already has one waiting. */
export async function claimKeepGoing(conv: string, sender: string, messageId: string, now = Date.now(), r: Redis = redis()): Promise<boolean> {
  const key = keys.keepGoing(conv);
  const value = JSON.stringify({ messageId, at: now });
  if (await r.hsetnx(key, sender, value)) {
    await r.expire(key, STALE_MS / 1000);
    return true;
  }
  const held = parse(await r.hget(key, sender));
  if (held && held.messageId !== messageId && now - held.at < STALE_MS) return false;
  await r.hset(key, { [sender]: value });
  return true;
}

/** The "keep going" of theirs that waits now. */
export const waitingKeepGoing = async (conv: string, sender: string, r: Redis = redis()): Promise<string | undefined> => parse(await r.hget(keys.keepGoing(conv), sender))?.messageId;

/** Its turn started, or it never got in: the next "keep going" counts again. */
export async function releaseKeepGoing(conv: string, sender: string, messageId: string, r: Redis = redis()): Promise<void> {
  if (parse(await r.hget(keys.keepGoing(conv), sender))?.messageId === messageId) await r.hdel(keys.keepGoing(conv), sender);
}

function parse(v: unknown): { messageId: string; at: number } | null {
  return (typeof v === "string" ? JSON.parse(v) : v) as { messageId: string; at: number } | null;
}
