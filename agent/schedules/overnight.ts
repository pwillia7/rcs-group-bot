import { defineSchedule } from "eve/schedules";

import gmessages from "../channels/gmessages";
import { getModelMode, qwenHealthy, qwenSlow, replyEmoji } from "../lib/models";
import { morningSummary, startRound } from "../lib/overnight";
import { nightOnClaude, overnightOn } from "../lib/overnight-turn";
import { TZ } from "../lib/reminders";
import { requestAttributes, requestIssuer } from "../lib/waiting";
import { toRcsText } from "../lib/rcs-format";
import { pushOutbox } from "../lib/redis";

// Works through the overnight queue from 1 to 6 AM and posts what came of it
// at 8 (lib/overnight.ts). Needs your own Qwen unless OVERNIGHT=on
// (lib/overnight-turn.ts). One Redis read a minute when the queue is empty.
export default defineSchedule({
  cron: "* 1-5,8 * * *",
  timezone: TZ,
  async run({ to, appAuth }) {
    const conv = process.env.GM_CONVERSATION_ID ?? process.env.ALLOWED_CONVERSATIONS?.split(",")[0]?.trim();
    if (!conv || !overnightOn()) return;
    const ready = async () => nightOnClaude() || ((await getModelMode()) !== "claude" && !(await qwenSlow()) && (await qwenHealthy()));
    const started = await startRound(conv, (prompt, request) => {
      return to(gmessages, { conversationId: conv }).send(prompt, {
        // The request gives the round a clock its workers share, and keeps its reply out of the chat.
        auth: { ...appAuth, issuer: requestIssuer(request), attributes: requestAttributes(request, Date.now()) },
        idempotencyKey: request,
      });
    }, ready);
    if (started) console.log(`[overnight] started ${started}`);
    const posted = await morningSummary(conv, async (text, id) => pushOutbox({ id, conversationId: conv, text: `${await replyEmoji()} ${toRcsText(text)}` }));
    if (posted) console.log(`[overnight] summary posted (${posted} message(s))`);
  },
});
