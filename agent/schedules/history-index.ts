import { defineSchedule } from "eve/schedules";

import { crawlHistory } from "../lib/history-index";

// Bookmarks each day of the phone's chat history (lib/history-index.ts) so
// stupid_quote can reach lines from weeks or months ago. Runs a few times a
// night while the chat is quiet: every history page is a phone round trip
// through the connector's outbox. Once the walk reaches the oldest message,
// each run only bookmarks the new days.
const BUDGET_MS = 200_000;

export default defineSchedule({
  cron: "40 1-6 * * *",
  timezone: process.env.BOT_TIMEZONE ?? "America/New_York",
  async run({ waitUntil }) {
    if (process.env.HISTORY_INDEX === "off") return;
    const conv = process.env.GM_CONVERSATION_ID ?? process.env.ALLOWED_CONVERSATIONS?.split(",")[0]?.trim();
    if (!conv) return console.warn("[history-index] GM_CONVERSATION_ID is not set; skipping.");
    waitUntil(
      crawlHistory(conv, BUDGET_MS)
        .then((r) => console.log(`[history-index] ${r.pages} page(s), ${r.added} new day(s), oldest seen ${r.oldest ?? "-"}${r.done ? ", walk complete" : ""}`))
        .catch((error) => console.warn("[history-index] failed", error)),
    );
  },
});
