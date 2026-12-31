import { defineHook } from "eve/hooks";

import { askStarted } from "../lib/asks";
import { conversationFrom } from "../lib/conversation";
import { releaseKeepGoing } from "../lib/keep-going";
import { roundOf } from "../lib/overnight-turn";
import { keys, redis } from "../lib/redis";
import { clockId } from "../lib/turn-clock";

/** Starts the request's clock (lib/turn-clock.ts) and turns its message's ⏳ into 👀 (lib/asks.ts). eve finishes this hook before the turn's first model call. */
export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      const conv = conversationFrom(ctx.channel.continuationToken);
      // A background worker runs on its request's clock, so it doesn't start it again.
      if (!conv || ctx.channel.kind === "schedule" || ctx.session.parent) return;
      try {
        const caller = ctx.session.auth.current;
        const request = caller?.attributes?.request;
        const clock = keys.turnClock(clockId(request, conv)!);
        await redis().pipeline().del(clock).hset(clock, {
          start: Date.now(),
          // Whose big jobs of the day it counts against (lib/big-work.ts).
          ...(caller?.principalType === "user" && request && !roundOf(request) ? { who: caller.principalId } : {}),
          // A "keep going" past the day's last one (channels/gmessages.ts).
          ...(caller?.attributes?.noRounds ? { noRounds: 1 } : {}),
        }).expire(clock, 6 * 3600).exec();
        if (typeof request === "string") await releaseKeepGoing(conv, caller?.principalId ?? "", request);
        if (typeof request === "string") await askStarted(conv, request);
      } catch (err) {
        console.warn("[turn-start] failed", err);
      }
    },
  },
});
