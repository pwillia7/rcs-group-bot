import { Redis } from "@upstash/redis";

import { stripBotMarker } from "./bot-marker";
// Circular (chatlog imports this file), but only used inside functions, so safe in eve's single bundle.
import { logEntry } from "./chatlog";

// Upstash via the Vercel Marketplace sets KV_REST_API_*; plain Upstash uses UPSTASH_REDIS_REST_*.
let client: Redis | undefined;
export function redis(): Redis {
  client ??= new Redis({
    url: process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL ?? "",
    token: process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN ?? "",
  });
  return client;
}

// Must match the connector's REDIS_PREFIX.
const prefix = process.env.REDIS_PREFIX ?? "gm";
export const keys = {
  /** Daily usage tally for the dashboard's savings estimate (lib/usage.ts): one hash per billing day. */
  usageDay: (day: string) => `${prefix}:usage:${day}`,
  outbox: `${prefix}:outbox`,
  /** A document the bot wrote (lib/docs.ts), and a chat's list of them, last changed first. */
  doc: (id: string) => `${prefix}:doc:${id}`,
  docs: (conversationId: string) => `${prefix}:docs:${conversationId}`,
  /** Every document of a chat, without its text (the dashboard's Pages). Hash: id -> DocEntry JSON. */
  docIndex: (conversationId: string) => `${prefix}:doc-index:${conversationId}`,
  modelMode: `${prefix}:model-mode`,
  /** Set (with a TTL) when Qwen missed its first-token deadline; auto mode uses Claude meanwhile. */
  qwenSlow: `${prefix}:qwen-slow`,
  /** "qwen" | "claude": backend of the latest model output, for the reply's emoji. */
  lastBackend: `${prefix}:last-backend`,
  /** Recent chat model calls: { at, backend, why }, newest first (models.ts); the turn log reads it. */
  backendLog: `${prefix}:backend-log`,
  state: `${prefix}:state`,
  heartbeat: `${prefix}:heartbeat`,
  /** When the connector's Google cookies were last replaced (unix s); the desktop helper refreshes them before ~2 h. */
  cookiesAt: `${prefix}:cookies-at`,
  recent: (conversationId: string) => `${prefix}:recent:${conversationId}`,
  recentMedia: (conversationId: string) => `${prefix}:recent-media:${conversationId}`,
  media: (key: string) => `${prefix}:${key}`,
  /** "1" while the connector is fetching a photo in this conversation. */
  photoPending: (conversationId: string) => `${prefix}:photo-pending:${conversationId}`,
  /** Full Redis key for an RPC reply; the connector writes `${prefix}:${suffix}`. */
  rpc: (suffix: string) => `${prefix}:${suffix}`,
  alert: (name: string) => `${prefix}:alert-agent:${name}`,
  /** Last deployment the bot was told about in this conversation (see deployNote). */
  deployNoted: (conversationId: string) => `${prefix}:deploy-noted:${conversationId}`,
  /**
   * JSON { sender, at, attributes } while a turn answering `sender` runs (cleared on turn.settled,
   * TTL as a backstop). Their quick un-"bot" follow-ups steer into that turn.
   */
  openRequest: (conversationId: string) => `${prefix}:open-request:${conversationId}`,
  /** Messages addressed to the bot that it reacted to and hasn't answered yet (lib/asks.ts). Hash: messageId -> Ask JSON. */
  asks: (conversationId: string) => `${prefix}:asks:${conversationId}`,
  /** When a request started and its tool calls did (lib/turn-clock.ts): a hash, new each turn. */
  turnClock: (requestId: string) => `${prefix}:turn-clock:${requestId}`,
  /** "bot keep going" still waiting for its turn, one per person (lib/keep-going.ts): sender -> { messageId, at }. */
  keepGoing: (conversationId: string) => `${prefix}:keep-going:${conversationId}`,
  /** Big requests and "keep going" rounds per person per day, and the one background-worker slot (lib/big-work.ts). */
  bigWork: (day: string, who: string) => `${prefix}:big-work:${day}:${who}`,
  keepGoingDay: (day: string, who: string) => `${prefix}:keep-going-day:${day}:${who}`,
  workerSlot: `${prefix}:worker-slot`,
  /** Long jobs for the night (lib/overnight.ts): id -> Job JSON; the round running now; its reply; the day's summary is posted. */
  overnight: (conversationId: string) => `${prefix}:overnight:${conversationId}`,
  overnightRunning: (conversationId: string) => `${prefix}:overnight-running:${conversationId}`,
  overnightSaid: (conversationId: string) => `${prefix}:overnight-said:${conversationId}`,
  overnightSummary: (conversationId: string, day: string) => `${prefix}:overnight-summary:${conversationId}:${day}`,
  /** The group chat, one list per local day (lib/chatlog.ts). */
  chatlog: (conversationId: string, day: string) => `${prefix}:chatlog:${conversationId}:${day}`,
  /** Phone-history bookmarks (lib/history-index.ts): day -> history cursor; the nightly crawl's progress; its run lock. */
  historyIndex: (conversationId: string) => `${prefix}:history-index:${conversationId}`,
  historyIndexState: (conversationId: string) => `${prefix}:history-index-state:${conversationId}`,
  historyIndexLock: (conversationId: string) => `${prefix}:history-index-lock:${conversationId}`,
  /** Daily journal entries (lib/journal.ts): day -> entry. */
  journal: (conversationId: string) => `${prefix}:journal:${conversationId}`,
  /** The last 500 turns (hooks/turn-log.ts), newest first: JSON TurnLog entries for the dashboard. */
  turnLog: `${prefix}:turn-log`,
  /** "busy" while a request handles this addressed message, then "done" (lib/inbound.ts). */
  inbound: (messageId: string) => `${prefix}:inbound:${messageId}`,
  /** Set (with a short TTL) after Qwen's health check failed; auto mode skips the check meanwhile. */
  qwenDown: `${prefix}:qwen-down`,
  /** web_search calls in one turn (tools/web_search.ts). */
  searchCount: (sessionId: string, turnId: string) => `${prefix}:search-count:${sessionId}:${turnId}`,
  /** web_fetch calls in one turn (tools/web_fetch.ts). */
  fetchCount: (sessionId: string, turnId: string) => `${prefix}:fetch-count:${sessionId}:${turnId}`,
};

/**
 * Append to a capped list with a TTL: RPUSH and EXPIRE in one round trip, and
 * LTRIM (a third billed command) only once the list is past the cap.
 */
export async function pushCapped(key: string, values: string[], max: number, ttlS: number, r: Redis = redis()): Promise<void> {
  if (!values.length) return;
  const [n] = await r.pipeline().rpush(key, ...values).expire(key, ttlS).exec<[number, number]>();
  if (n > max) await r.ltrim(key, -max, -1);
}

export type OutboxItem = {
  id: string;
  kind?: "text" | "typing" | "history" | "cookies" | "reaction";
  conversationId: string;
  /** kind "reaction": the message to react to, the emoji, and add / switch (replace ours) / remove. */
  messageId?: string;
  emoji?: string;
  action?: "add" | "switch" | "remove";
  text?: string;
  replyToMessageId?: string;
  /** Public https image/GIF/video the connector sends as an attachment; `text` becomes its caption. */
  mediaUrl?: string;
  count?: number;
  search?: string;
  cursor?: string;
  replyKey?: string;
  cookies?: Record<string, string>;
  force?: boolean;
  /** kind "cookies": routine refresh, swapped into the healthy session without a restart. */
  refresh?: boolean;
};

export type ConnectorState = { state: string; reason?: string; at: number };

export async function pushOutbox(item: OutboxItem): Promise<void> {
  await redis().lpush(keys.outbox, JSON.stringify(item));
  // The connector drops the bot's own messages when they come back from the
  // phone, so the chat log (lib/chatlog.ts) records them here, as they're sent.
  if ((!item.kind || item.kind === "text") && (item.text || item.mediaUrl)) {
    await logEntry(item.conversationId, {
      ts: Date.now(),
      from: "bot",
      bot: true,
      text: stripBotMarker(item.text ?? ""),
      ...(item.mediaUrl ? { media: ["media"] } : {}),
    }).catch((err) => console.warn("[outbox] chat log failed", err));
  }
}
