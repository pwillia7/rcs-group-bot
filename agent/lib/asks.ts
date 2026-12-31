// Reactions on the messages the bot is working on, instead of a reply that
// says "on it". A reply can land under someone else's message and read as
// its answer; a reaction sits on the message it's about:
//   ⏳  waiting behind another request (the channel queues turns)
//   👀  being worked on
// and, once its turn is over:
//   ✅  done
//   ⏸️  stopped at the time or tool limit, with more to do
//   ❌  broke, or was dropped by /new
//   anything  the bot's own reaction (tools/react.ts), when that was the whole answer
// A person has one reaction per message, so each replaces the last.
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
  /** When its turn started (ms); not set while it waits. */
  started?: number;
  /** A repeated "keep going": the waiting message whose turn does for both. */
  coveredBy?: string;
  /** The reaction on it now. */
  emoji: string;
  /** The emoji the bot chose for it (tools/react.ts). */
  chosen?: string;
};

export const SEEN = "👀";
export const WAITING = "⏳";
export const DONE = "✅";
export const PAUSED = "⏸️";
export const LOST = "❌";
/** Past this an ask no longer makes new ones wait: its turn is assumed gone (the longest run ~35 min). */
export const LIVE_MS = 60 * 60_000;
/** Kept this long, so one that waited for hours still gets its ✅. */
const KEEP_MS = 12 * 60 * 60_000;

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

const isLive = (a: Ask, now: number) => now - (a.started ?? a.at) < LIVE_MS;

async function save(conv: string, ask: Ask, r: Redis) {
  const key = keys.asks(conv);
  await r.pipeline().hset(key, { [ask.messageId]: JSON.stringify(ask) }).expire(key, KEEP_MS / 1000).exec();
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
 * replaces its 👀 now, and stays when it was the whole answer (settleAsk). Undefined when the turn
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
 * A repeated "keep going" (keep-going.ts): no turn of its own, so it shows what
 * the waiting one shows and ends with it. 👀 when that one can't be found.
 */
export async function coverAsk(
  conv: string,
  ask: { messageId: string; sender: string },
  by: string | undefined,
  opts: { r?: Redis; send?: Send; now?: number } = {},
): Promise<void> {
  const { r = redis(), send = send0, now = Date.now() } = opts;
  const main = by ? (await listAsks(conv, r)).find((a) => a.messageId === by) : undefined;
  const emoji = main?.emoji ?? SEEN;
  if (main) await save(conv, { ...ask, at: now, emoji, coveredBy: main.messageId }, r);
  await send(reactionItem(conv, ask.messageId, emoji, "add"));
}

/** `request` (a message id) and the repeats it covers. */
const withRepeats = (asks: Ask[], request: string) => asks.filter((a) => a.messageId === request || a.coveredBy === request);

/** The turn that answers `request` starts now: ⏳ becomes 👀. */
export async function askStarted(conv: string, request: string, opts: { r?: Redis; send?: Send; now?: number } = {}): Promise<void> {
  const { r = redis(), send = send0, now = Date.now() } = opts;
  for (const a of withRepeats(await listAsks(conv, r), request)) {
    if (a.emoji === WAITING) await send(reactionItem(conv, a.messageId, SEEN, "switch"));
    await save(conv, { ...a, emoji: a.emoji === WAITING ? SEEN : a.emoji, started: now }, r);
  }
}

/**
 * The turn that answered `request` is over: its message ends on `emoji`, or on
 * the bot's own reaction when that was the whole answer (`onlyReacted`). By
 * message id: counting a person's messages could mark one that still waits.
 * Returns how many messages that was (repeats included). Ones too old to matter are forgotten.
 */
export async function settleAsk(
  conv: string,
  request: string | undefined,
  emoji: string,
  opts: { r?: Redis; send?: Send; now?: number; onlyReacted?: boolean } = {},
): Promise<number> {
  const { r = redis(), send = send0, now = Date.now(), onlyReacted = false } = opts;
  const asks = await listAsks(conv, r);
  const mine = request ? withRepeats(asks, request) : [];
  for (const a of mine) {
    const last = (emoji === DONE && onlyReacted && a.chosen) || emoji;
    if (last !== a.emoji) await send(reactionItem(conv, a.messageId, last, "switch"));
  }
  const gone = [...mine, ...asks.filter((a) => !mine.includes(a) && now - (a.started ?? a.at) >= KEEP_MS)];
  if (gone.length) await r.hdel(keys.asks(conv), ...gone.map((a) => a.messageId));
  return mine.length;
}

/** /new ended the session, and every request still open with it. */
export async function dropAsks(conv: string, opts: { r?: Redis; send?: Send } = {}): Promise<void> {
  const { r = redis(), send = send0 } = opts;
  const asks = await listAsks(conv, r);
  await r.del(keys.asks(conv));
  for (const a of asks) await send(reactionItem(conv, a.messageId, LOST, "switch"));
}
