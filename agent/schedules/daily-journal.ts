import { defineSchedule } from "eve/schedules";

import { chatLogOn, localDay } from "../lib/chatlog";
import { readJournal, writeJournal } from "../lib/journal";
import { TZ } from "../lib/reminders";

// Writes yesterday's journal entry for the dashboard (lib/journal.ts). Posts
// nothing to the chat. Tries hourly from 3:15 to 9:15 AM and stops once the
// entry exists: with Qwen configured, until 8:15 only on Qwen (free; waits out
// a sleeping PC), at 9:15 on whatever is up, Claude Haiku included.
const LAST_HOUR = 9;

export default defineSchedule({
  cron: `15 3-${LAST_HOUR} * * *`,
  timezone: TZ,
  async run({ waitUntil }) {
    if (process.env.DAILY_JOURNAL === "off" || !chatLogOn()) return;
    const conv = process.env.GM_CONVERSATION_ID ?? process.env.ALLOWED_CONVERSATIONS?.split(",")[0]?.trim();
    if (!conv) return console.warn("[daily-journal] GM_CONVERSATION_ID is not set; skipping.");
    const yesterday = localDay(Date.now() - 86_400_000);
    if (await readJournal(conv, yesterday)) return;
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(new Date()));
    waitUntil(
      writeJournal(conv, yesterday, { qwenOnly: hour < LAST_HOUR })
        .then((e) =>
          console.log(
            e === "empty" ? `[daily-journal] ${yesterday}: no chat` : e === "waiting" ? `[daily-journal] ${yesterday}: Qwen busy or asleep, next hour` : `[daily-journal] wrote ${yesterday} (${e.model}): ${e.title}`,
          ),
        )
        .catch((error) => console.warn(`[daily-journal] ${yesterday} failed`, error)),
    );
  },
});
