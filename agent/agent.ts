import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

import { workerApproval } from "./lib/big-work";
import { conversationFrom } from "./lib/conversation";
import { claudeModel, CONTEXT_WINDOW, FALLBACK_MODEL, pickBackend, qwenModel } from "./lib/models";

export default defineAgent({
  description: "A friendly assistant that lives in an RCS group chat.",
  // Qwen on the home PC (via Tailscale Funnel) when it's up; Claude via AI Gateway otherwise.
  // The choice is memoized per turn so one turn never flips backends between steps
  // (the middleware still falls back if Qwen dies mid-turn).
  model: defineDynamic(async (ctx) => {
    const request = ctx.session?.auth?.current?.attributes?.request;
    const conv = ctx.channel?.kind === "schedule" ? undefined : conversationFrom(ctx.channel?.continuationToken) || undefined;
    const info = { ...(typeof request === "string" && request ? { request } : {}), conv };
    const backend = await ctx.memo(["backend", ctx.turn?.id ?? null], () => pickBackend(info));
    if (backend === "qwen") {
      return { model: qwenModel(info), reasoning: "low", modelContextWindowTokens: CONTEXT_WINDOW };
    }
    return { model: claudeModel(info), reasoning: "low", modelContextWindowTokens: CONTEXT_WINDOW };
  }),
  // Background workers: with your own Qwen only in overnight rounds, one at a time (lib/big-work.ts).
  approval: workerApproval,
  // Summaries always run on Claude. On 2026-11-21 a Qwen compaction spent the whole
  // 8192-token cap reasoning, returned an empty summary, and parked the session.
  // Compaction is rare (history near the window), so the Gateway cost is small.
  compaction: { model: FALLBACK_MODEL },
});
