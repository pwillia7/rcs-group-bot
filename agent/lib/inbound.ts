// Exactly-once handling of a message addressed to the bot, and the backlog
// of un-addressed lines (and photos) it reads.
//
// The connector retries a webhook that times out or fails (connector/bridge.go
// postWebhook), with the same messageId. Without a claim, a retry that lands
// while the first request still waits for a photo runs every side effect
// again, and one that lands after it took the backlog takes the *next*
// message's backlog and then gets dropped by eve's idempotency key.

import type { Redis } from "@upstash/redis";

import { keys, redis } from "./redis";

/** Longest the channel spends on one message (photo wait included) before a retry may take over. */
const CLAIM_BUSY_S = 120;
/** Well past the connector's last retry. */
const CLAIM_DONE_S = 24 * 3600;

export type Claim = "claimed" | "busy" | "done";

/** Claim a message id. "busy": another request is on it now; "done": already handled. */
export async function claimInbound(messageId: string, r: Redis = redis()): Promise<Claim> {
  const key = keys.inbound(messageId);
  if ((await r.set(key, "busy", { nx: true, ex: CLAIM_BUSY_S })) === "OK") return "claimed";
  return (await r.get<string>(key)) === "done" ? "done" : "busy";
}

/** Handled: later retries of this id get a plain 202. */
export async function finishInbound(messageId: string, r: Redis = redis()): Promise<void> {
  await r.set(keys.inbound(messageId), "done", { ex: CLAIM_DONE_S });
}

/** Failed: let the connector's retry handle it from the start. */
export async function releaseInbound(messageId: string, r: Redis = redis()): Promise<void> {
  await r.del(keys.inbound(messageId));
}

/** A photo posted since the bot last spoke (keys.recentMedia). */
export type PendingMedia = { key: string; mimeType: string; from?: string; at?: number };

/**
 * Take every backlog line and pending photo in one atomic MULTI: a line pushed
 * between a separate LRANGE and DEL was lost before.
 */
export async function takeBacklog(conv: string, r: Redis = redis()): Promise<{ lines: string[]; media: PendingMedia[] }> {
  const [lines, , media] = (await r
    .multi()
    .lrange<string>(keys.recent(conv), 0, -1)
    .del(keys.recent(conv))
    .lrange<string | PendingMedia>(keys.recentMedia(conv), 0, -1)
    .del(keys.recentMedia(conv))
    .exec()) as [string[], number, (string | PendingMedia)[], number];
  return {
    lines: lines ?? [],
    media: (media ?? []).map((m) => (typeof m === "string" ? (JSON.parse(m) as PendingMedia) : m)),
  };
}

/** Put taken lines and photos back in front, in order, when the turn couldn't be started. */
export async function restoreBacklog(conv: string, lines: string[], media: PendingMedia[] = [], r: Redis = redis()): Promise<void> {
  const p = r.pipeline();
  if (lines.length) p.lpush(keys.recent(conv), ...[...lines].reverse());
  if (media.length) p.lpush(keys.recentMedia(conv), ...[...media].reverse().map((m) => JSON.stringify(m)));
  if (lines.length || media.length) await p.exec();
}
