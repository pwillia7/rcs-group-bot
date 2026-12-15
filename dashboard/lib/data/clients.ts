// Clients for the bot's stores: the same Upstash Redis and private Vercel Blob
// store the bot project uses. Env vars are read by name (not process.env[x])
// so cached functions can keep their entries across deploys.

import { Redis } from "@upstash/redis";

export const PREFIX = process.env.REDIS_PREFIX ?? "gm";

/** The group's conversation id (the bot keys most per-chat records by it). */
export const CONVERSATION = process.env.CONVERSATION_ID ?? "";

/** Read-only: everything the dashboard only shows. */
export function readRedis(): Redis {
  return new Redis({ url: process.env.KV_REST_API_URL ?? "", token: process.env.KV_REST_API_READ_ONLY_TOKEN ?? "" });
}

/** Read-write: only for the admin controls (model mode, Claude's stand-in). */
export function writeRedis(): Redis {
  return new Redis({ url: process.env.KV_REST_API_URL ?? "", token: process.env.KV_REST_API_TOKEN ?? "" });
}

/** The bot's private Blob store (its notes and the build manifest). */
export function botBlobToken(): string {
  return process.env.BLOB_READ_WRITE_TOKEN ?? "";
}
