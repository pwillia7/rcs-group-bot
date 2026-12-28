// Reactions on the messages the bot is working on, instead of a reply that
// says "on it". A reply can land under someone else's message and read as
// its answer; a reaction sits on the message it's about:
//   👀  seen, being worked on
//   ⏳  waiting behind someone else's request (the channel queues turns)
//   anything  the bot's own reaction (tools/react.ts), which it ends on
// It stays on once the turn that answered it settles: removed, a 👀 on a
// quick question shows for a few seconds and nobody sees it, and every change
// is another update on people's phones. Settling only stops tracking it.
//
// One hash per conversation, messageId -> Ask, so two mentions arriving at
// once can't overwrite each other.

import type { Redis } from "@upstash/redis";

import { keys, pushOutbox, redis, type OutboxItem } from "./redis";

export type Ask = {
  messageId: string;
  /** The turn's principal id (gmessages senderAuth: "gm:<sender id>"). */
  sender: string;
  /** When the channel took it (ms). */
  at: number;
  /** The reaction on it now. */
  emoji: string;
  /** The emoji the bot chose for it (tools/react.ts): it ends on this. */
  chosen?: string;
};

export const SEEN = "👀";
export const WAITING = "⏳";
/** Past this an ask's turn is assumed gone (the longest turns run ~35 min). */
export const LIVE_MS = 60 * 60_000;
const TTL_S = 3 * 3600;

type Send = (item: OutboxItem) => Promise<void>;
const send0: Send = (item) => pushOutbox(item);

export function reactionItem(conv: string, messageId: string, emoji: string, action: "add" | "switch" | "remove"): OutboxItem {
  return { id: `react:${messageId}:${action}:${emoji}`, kind: "reaction", conversationId: conv, messageId, emoji, action };
}

/** Every ask here, oldest first. */
export async function listAsks(conv: string, r: Redis = redis()): Promise<Ask[]> {
  const raw = (await r.hgetall<Record<string, Ask | string>>(keys.asks(conv))) ?? {};
  return Object.values(raw)
    .map((v) => (typeof v === "string" ? (JSON.parse(v) as Ask) : v))
    .sort((a, b) => a.at - b.at);
}

const isLive = (a: Ask, now: number) => now - a.at < LIVE_MS;

async function save(conv: string, ask: Ask, r: Redis) {
  const key = keys.asks(conv);
  await r.pipeline().hset(key, { [ask.messageId]: JSON.stringify(ask) }).expire(key, TTL_S).exec();
}

/**
 * A message addressed to the bot: ⏳ when another request is still being
 * answered here (or `busy`), else 👀. `waiting` says
 * which, for the queued note. A retried webhook for the same message reacts
 * once.
 */
export async function noteAsk(
  conv: string,
  ask: { messageId: string; sender: string },
  busy: boolean,
  opts: { r?: Redis; send?: Send; now?: number } = {},
): Promise<{ waiting: boolean }> {
  const { r = redis(), send = send0, now = Date.now() } = opts;
  const asks = (await listAsks(conv, r)).filter((a) => isLive(a, now));
  const mine = asks.find((a) => a.messageId === ask.messageId);
  if (mine) return { waiting: mine.emoji === WAITING };
  const waiting = busy || asks.length > 0;
  const emoji = waiting ? WAITING : SEEN;
  await save(conv, { ...ask, at: now, emoji }, r);
  await send(reactionItem(conv, ask.messageId, emoji, "add"));
  return { waiting };
}

/**
 * The bot's own reaction on `sender`'s message, as tools/react.ts calls it:
 * replaces its 👀 now and stays the message's last reaction. Undefined when the turn
 * answers nobody's mention (a scheduled post, a reminder).
 */
export async function chooseReaction(
  conv: string,
  sender: string | undefined,
  emoji: string,
  opts: { r?: Redis; send?: Send; now?: number; messageId?: string } = {},
): Promise<Ask | "several" | undefined> {
  if (!sender) return undefined;
  const { r = redis(), send = send0, now = Date.now(), messageId } = opts;
  // The turn knows which message it answers; their others wait for their own turns.
  const open = (await listAsks(conv, r)).filter((a) => a.sender === sender && isLive(a, now) && (!messageId || a.messageId === messageId));
  // With two requests open from one person (say a question and something to
  // do), a reaction can't tell which it's for: it would land on the oldest,
  // and a following no_reply would leave that request unanswered.
  if (open.length > 1) return "several";
  const ask = open[0];
  if (!ask) return undefined;
  if (ask.emoji !== emoji) await send(reactionItem(conv, ask.messageId, emoji, "switch"));
  const chosen = { ...ask, emoji, chosen: emoji };
  await save(conv, chosen, r);
  return chosen;
}

/**
 * A turn settled: the asks it answered are done. They keep their reaction
 * (the bot's chosen one if it picked one; one still ⏳ becomes 👀). `senders` are the principals of the messages it
 * took in; `stillQueued` counts each sender's messages still waiting for a
 * later turn, whose asks (their newest) stay tracked. Asks too old to be live
 * go too. The next one in line, if it was ⏳, gets 👀: its turn starts now.
 */
export async function settleAsks(
  conv: string,
  senders: string[],
  stillQueued: Record<string, number>,
  opts: { r?: Redis; send?: Send; now?: number } = {},
): Promise<Ask[]> {
  const { r = redis(), send = send0, now = Date.now() } = opts;
  const asks = await listAsks(conv, r);
  if (!asks.length) return [];
  const drop = new Set<Ask>(asks.filter((a) => !isLive(a, now)));
  for (const s of new Set(senders)) {
    const theirs = asks.filter((a) => a.sender === s && isLive(a, now));
    for (const a of theirs.slice(0, Math.max(0, theirs.length - (stillQueued[s] ?? 0)))) drop.add(a);
  }
  if (drop.size) await r.hdel(keys.asks(conv), ...[...drop].map((a) => a.messageId));
  for (const a of drop) {
    const last = a.chosen ?? (a.emoji === WAITING ? SEEN : a.emoji);
    if (last !== a.emoji) await send(reactionItem(conv, a.messageId, last, "switch"));
  }
  const next = asks.find((a) => !drop.has(a));
  if (next?.emoji === WAITING) {
    await send(reactionItem(conv, next.messageId, SEEN, "switch"));
    await save(conv, { ...next, emoji: SEEN }, r);
  }
  return [...drop];
}
