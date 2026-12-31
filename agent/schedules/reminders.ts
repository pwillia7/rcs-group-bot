import { defineSchedule } from "eve/schedules";

import gmessages from "../channels/gmessages";
import { fireDueReminders } from "../lib/reminders";

// Every minute: post due reminders straight to the outbox (no model call), and
// start a bot turn for each due task. Each task has its own session, so it
// starts on time whatever is queued in the chat, and its own `request`, which
// gives it its own clock (lib/turn-clock.ts).
export default defineSchedule({
  cron: "* * * * *",
  async run({ to, appAuth }) {
    await fireDueReminders((r, prompt, idempotencyKey) =>
      to(gmessages, { conversationId: r.conversationId, beside: `task-${r.id}` }).send(prompt, { auth: { ...appAuth, issuer: idempotencyKey, attributes: { request: idempotencyKey } }, idempotencyKey }),
    );
  },
});
