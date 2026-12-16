// The bot's turn log (hooks/turn-log.ts in the bot repo): the last 500 turns,
// newest first. Cached a minute; no tag, since a turn ends every few minutes
// and a revalidate call per turn would cost more than it saves.

import { cacheLife } from "next/cache";

import { PREFIX, readRedis } from "./clients";

export type TurnLog = {
  turnId: string;
  at: number;
  channel: string;
  prompt: string;
  outcome: string;
  ms: number;
  models: string[];
  /** Who really wrote each call (from 12-15; older entries only have models). */
  answered?: { qwen: number; claude: number };
  claudeWhy?: string[];
  tools: string[];
  /** Model calls in the turn (newer bot versions). */
  modelCalls?: number;
  /** Message admitted -> turn start (waiting behind another turn). */
  queuedMs?: number;
  /** The turn's first Qwen call, request -> first output (prefill, plus a load when cold). */
  firstTokenMs?: number;
  tokens: { input: number; output: number; cached: number };
  costUsd?: number;
};

export async function readTurns(count = 200): Promise<TurnLog[]> {
  "use cache: remote";
  cacheLife({ stale: 30, revalidate: 60, expire: 600 });
  const raw = await readRedis().lrange<TurnLog | string>(`${PREFIX}:turn-log`, 0, count - 1);
  return raw.map((v) => (typeof v === "string" ? (JSON.parse(v) as TurnLog) : v));
}
