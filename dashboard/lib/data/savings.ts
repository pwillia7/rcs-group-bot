// What the local model saved: the bot's daily usage tally (agent/lib/usage.ts:
// tokens per turn, and what AI Gateway calls really cost) priced as if every
// reply had run on Claude Sonnet 5.5 through AI Gateway.
//
// Prices from https://ai-gateway.vercel.sh/v1/models on 2026-12-15.

import { cacheLife, cacheTag } from "next/cache";

import { PREFIX, readRedis } from "./clients";

/** Claude Sonnet 5.5 on AI Gateway, dollars per million tokens. */
export const SONNET = { name: "Claude Sonnet 5.5", input: 2, cacheRead: 0.1, output: 10 };

export type Savings = {
  /** First day with a tally, if any in range. */
  since?: string;
  turns: number;
  tokens: { input: number; cached: number; output: number };
  /** What the Gateway calls really cost, and what Sonnet would have for every reply. */
  actual: number;
  asSonnet: number;
};

/** Vercel's billing days (from 08:00 UTC), oldest first, ending today. */
function days(count: number, now = Date.now()): string[] {
  const today = new Date(now - 8 * 3_600_000);
  return Array.from({ length: count }, (_, i) => new Date(today.getTime() - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

const n = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0) || 0);

async function readDays(list: string[]): Promise<(Record<string, unknown> | null)[]> {
  "use cache: remote";
  cacheTag("usage");
  cacheLife({ stale: 300, revalidate: 300, expire: 3600 });
  const p = readRedis().pipeline();
  for (const d of list) p.hgetall(`${PREFIX}:usage:${d}`);
  return (await p.exec()) as (Record<string, unknown> | null)[];
}

export async function readSavings(dayCount: number): Promise<Savings> {
  const list = days(dayCount);
  const rows = await readDays(list);
  const tokens = { input: 0, cached: 0, output: 0 };
  let turns = 0;
  let actual = 0;
  let since: string | undefined;
  rows.forEach((row, i) => {
    if (!row || !Object.keys(row).length) return;
    since ??= list[i];
    turns += n(row.turns);
    tokens.input += n(row.input);
    tokens.cached += n(row.cached);
    tokens.output += n(row.output);
    actual += n(row.claudeMicros) / 1e6;
  });
  // Cached input is priced as Claude cache reads (Claude's cache writes, 1.25x, aren't added).
  const uncached = Math.max(0, tokens.input - tokens.cached);
  const asSonnet = (uncached * SONNET.input + tokens.cached * SONNET.cacheRead + tokens.output * SONNET.output) / 1e6;
  return { since, turns, tokens, actual, asSonnet };
}
