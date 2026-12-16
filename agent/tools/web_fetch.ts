import { defineTool } from "eve/tools";
import { webFetch, type WebFetchToolOutput } from "eve/tools/web_fetch";

import { keys, redis } from "../lib/redis";

/**
 * Fetches allowed per turn. The built-in tool has no limit, and local models
 * can loop on it, fetching page after page until the first-token deadline.
 * Eight covers a free API lookup (two calls for weather) plus a few pages.
 */
export const MAX_FETCHES_PER_TURN = 8;

async function fetchesThisTurn(ctx: { session: { id: string; turn?: { id: string } | null } }): Promise<number> {
  const turnId = ctx.session.turn?.id;
  if (!turnId) return 0;
  try {
    const key = keys.fetchCount(ctx.session.id, turnId);
    const n = await redis().incr(key);
    if (n === 1) await redis().expire(key, 2 * 60 * 60);
    return n;
  } catch {
    return 0; // Redis down: don't block fetching
  }
}

// eve's web_fetch (same name, description and input), with a per-turn cap like web_search's.
export default defineTool({
  ...webFetch,
  async execute(input, ctx) {
    if ((await fetchesThisTurn(ctx)) > MAX_FETCHES_PER_TURN)
      return {
        content: `Not fetched: limit reached (${MAX_FETCHES_PER_TURN} this turn). Don't fetch or search again: answer now with what you have, say plainly what you couldn't get, and offer to look again if they give more detail.`,
        contentType: "text/plain",
        truncated: false,
        url: input.url,
      };
    // The built-in returns a plain result (it doesn't stream).
    return (await webFetch.execute(input, ctx)) as WebFetchToolOutput;
  },
});
