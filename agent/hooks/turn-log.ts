import { calls, deliveries, runs, turn } from "eve/events";
import { defineHook } from "eve/hooks";

import type { BackendCall } from "../lib/models";
import { recordTurnUsage } from "../lib/usage";
import { keys, redis } from "../lib/redis";

export type TurnLog = {
  turnId: string;
  at: number;
  /** What started it: "chat", "schedule" or another channel kind. */
  channel: string;
  /** The first line of the message that started it, trimmed. */
  prompt: string;
  outcome: string;
  ms: number;
  /** Configured model ids. A Qwen call that fell back still shows as Qwen here; see answered. */
  models: string[];
  /** Who really wrote each model call's output (compaction summaries aren't counted). */
  answered?: { qwen: number; claude: number };
  /** Why calls went to Claude, when any did. */
  claudeWhy?: string[];
  tools: string[];
  /** Model calls in the turn (each a full prompt read; cached tokens say how much was warm). */
  modelCalls?: number;
  /** Message admitted to the session -> turn start (waiting behind another turn). */
  queuedMs?: number;
  /** The turn's first Qwen call: request -> first output (prefill, plus a load when cold). */
  firstTokenMs?: number;
  tokens: { input: number; output: number; cached: number };
  costUsd?: number;
};

const KEEP = 500;

/**
 * One line per settled turn for the dashboard's turn log: which model(s)
 * answered, how long it took, the tools it called and the tokens it used.
 * Read from the session view the hook already has, one LPUSH; never throws.
 */
export default defineHook({
  events: {
    async "turn.settled"(event, ctx) {
      try {
        const turnId = event.data.turnId;
        const t = turn(ctx.view, turnId);
        const modelRuns = runs(ctx.view, { turnId });
        const toolCalls = calls(ctx.view, { kind: "tool", turnId }).filter((c) => !c.hidden);
        const first = deliveries(ctx.view).find((d) => d.turnId === turnId);
        const text = first?.parts?.find((p) => p.kind === "text");
        let input = 0, output = 0, cached = 0, cost = 0, priced = false;
        for (const r of modelRuns) {
          input += r.usage?.inputTokens ?? 0;
          output += r.usage?.outputTokens ?? 0;
          cached += r.usage?.cacheReadTokens ?? 0;
          if (r.usage?.costUsd != null) (cost += r.usage.costUsd), (priced = true);
        }
        const start = t?.startedAt ? Date.parse(t.startedAt) : NaN;
        const end = t?.endedAt ? Date.parse(t.endedAt) : Date.now();
        const entry: TurnLog = {
          turnId,
          at: end,
          channel: ctx.channel.kind === "schedule" ? "schedule" : "chat",
          prompt: text && "text" in text ? text.text.split("\n")[0].slice(0, 160) : "",
          outcome: event.data.outcome,
          ms: Number.isFinite(start) ? end - start : 0,
          models: [...new Set(modelRuns.map((r) => r.modelId).filter((m): m is string => !!m))],
          tools: toolCalls.map((c) => c.name),
          modelCalls: modelRuns.length,
          tokens: { input, output, cached },
          ...(priced ? { costUsd: Math.round(cost * 1e5) / 1e5 } : {}),
        };
        const admitted = first?.startedAt ? Date.parse(first.startedAt) : NaN;
        if (Number.isFinite(start) && Number.isFinite(admitted) && start >= admitted) entry.queuedMs = start - admitted;
        const r = redis();
        if (Number.isFinite(start)) {
          // Newest first; 60 covers a long turn plus other sessions' calls in between.
          const recent = (await r.lrange<BackendCall | string>(keys.backendLog, 0, 59)).map((c) => (typeof c === "string" ? (JSON.parse(c) as BackendCall) : c));
          const mine = recent.filter((c) => c.at >= start && c.at <= end);
          if (mine.length) {
            entry.answered = { qwen: mine.filter((c) => c.backend === "qwen").length, claude: mine.filter((c) => c.backend === "claude").length };
            const why = [...new Set(mine.filter((c) => c.backend === "claude").map((c) => c.why))];
            if (why.length) entry.claudeWhy = why;
            const firstQwen = mine.filter((c) => c.backend === "qwen" && c.firstMs != null).at(-1);
            if (firstQwen) entry.firstTokenMs = firstQwen.firstMs;
          }
        }
        if ((await r.lpush(keys.turnLog, JSON.stringify(entry))) > KEEP + 20) await r.ltrim(keys.turnLog, 0, KEEP - 1);
        await recordTurnUsage({ ...entry.tokens, costUsd: entry.costUsd }, end).catch((err) => console.warn("turn-log: usage tally", err));
      } catch (err) {
        console.warn("turn-log:", err);
      }
    },
  },
});
