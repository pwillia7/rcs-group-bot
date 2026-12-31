import { calls, call } from "eve/events";
import { defineHook } from "eve/hooks";

import { freeWorkerSlot } from "../lib/big-work";

/** Frees the one background-worker slot (lib/big-work.ts) when the worker, or the turn that started it, ends. Never fails a turn. */
export default defineHook({
  events: {
    async "call.settled"(event, ctx) {
      if (ctx.session.parent || call(ctx.view, event.data.callId)?.name !== "agent") return;
      await freeWorkerSlot(ctx.session.id, event.data.callId).catch(warn);
    },
    async "turn.settled"(event, ctx) {
      if (ctx.session.parent || !calls(ctx.view, { turnId: event.data.turnId }).some((c) => c.name === "agent")) return;
      await freeWorkerSlot(ctx.session.id).catch(warn);
    },
  },
});

const warn = (error: unknown) => console.warn("[workers] slot not freed", error);
