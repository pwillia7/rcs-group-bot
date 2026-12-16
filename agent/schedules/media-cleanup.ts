import { defineSchedule } from "eve/schedules";

import { sweepExpired } from "../lib/blob-sweep";

// Every 6 hours: delete posted pictures older than a day (lib/blob-sweep.ts).
// One list call per 1,000 files; no model call, no session.
export default defineSchedule({
  cron: "15 */6 * * *",
  async run() {
    try {
      const { scanned, deleted } = await sweepExpired();
      console.log(`[media-cleanup] ${deleted} of ${scanned} posted pictures deleted`);
    } catch (error) {
      console.warn("[media-cleanup] failed; the next run tries again", error);
    }
  },
});
