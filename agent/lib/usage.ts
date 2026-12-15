// A running daily tally of the bot's chat tokens per turn, and what the
// AI Gateway calls really cost, for the dashboard's "what the local model
// saved" estimate (Stats page). One Redis hash per billing day, kept 400 days;
// the turn log keeps only the last 500 turns.

import { keys, redis } from "./redis";

const KEEP_S = 400 * 24 * 3600;

/** Vercel's billing day (starts 08:00 UTC), the day Vercel's bill uses. */
const day = (at = Date.now()) => new Date(at - 8 * 3_600_000).toISOString().slice(0, 10);

async function add(fields: Record<string, number>, at?: number): Promise<void> {
  const key = keys.usageDay(day(at));
  const p = redis().pipeline();
  for (const [field, n] of Object.entries(fields)) if (n) p.hincrby(key, field, Math.round(n));
  p.expire(key, KEEP_S);
  await p.exec();
}

/** One settled turn: its tokens, and what its Claude calls cost (micro-dollars). */
export function recordTurnUsage(t: { input: number; output: number; cached: number; costUsd?: number }, at?: number): Promise<void> {
  return add({ turns: 1, input: t.input, output: t.output, cached: t.cached, claudeMicros: (t.costUsd ?? 0) * 1e6 }, at);
}
