import { defineHook } from "eve/hooks";

import { conversationFrom } from "../lib/conversation";
import { keys, redis } from "../lib/redis";
import { callKind, clockId, pageOf, startField } from "../lib/turn-clock";

/** Notes when each tool call of the request starts and ends (lib/turn-clock.ts). */
export default defineHook({
  events: {
    async "call.requested"(event, ctx) {
      const { callId, capability, input } = event.data;
      if (capability.kind !== "tool" && capability.kind !== "agent") return;
      const page = pageOf(capability.name, input);
      await note(ctx, { [startField(callId, capability.name)]: `${callKind(capability.name, input)}:${Date.now()}${page ? `:${page}` : ""}` });
    },
    async "call.settled"(event, ctx) {
      await note(ctx, { [`e:${event.data.callId}`]: Date.now() });
    },
  },
});

type Ctx = { channel: { kind?: string; continuationToken?: string }; session: { auth: { current?: { attributes?: Readonly<Record<string, unknown>> } | null } } };

async function note({ channel, session }: Ctx, fields: Record<string, string | number>): Promise<void> {
  const conv = conversationFrom(channel.continuationToken);
  if (!conv || channel.kind === "schedule") return;
  const id = clockId(session.auth.current?.attributes?.request, conv)!;
  await redis().hset(keys.turnClock(id), fields).catch((error) => console.warn("[turn-clock] not noted", error));
}
