import type { Metadata } from "next";
import { Suspense } from "react";

import { AutoRefresh } from "@/components/auto-refresh";
import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { Countdowns } from "@/components/nerv-widgets";
import { OpenPolls, OvernightJobs, StatusPanel, Upcoming } from "@/components/status-panel";
import { readManifest } from "@/lib/data/manifest";
import { readStatus } from "@/lib/data/status";
import { dayTime, TZ } from "@/lib/time";

// The bot's daily quote post (agent/schedules/daily-stupid-quote.ts): its hour,
// or "off" to hide the countdown.
const QUOTE_HOUR = process.env.DAILY_QUOTE_HOUR === "off" ? undefined : Number(process.env.DAILY_QUOTE_HOUR ?? 9);

export const metadata: Metadata = { title: "Status" };

export default function Page() {
  return (
    <>
      <PageHead title="Status" summary="How the bot is doing right now. Updates every 10 seconds while this page is open." />
      <AutoRefresh seconds={10} />
      <Suspense fallback={<Loading lines={6} />}>
        <Gate next="/status">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  const [s, m] = await Promise.all([readStatus(), readManifest()]);
  return (
    <>
      <Section title="Now">
        <StatusPanel s={s} />
        {m && (
          <p className="dim">
            Running the version deployed {dayTime(m.builtAt)}
            {m.commit.sha ? (
              <>
                {" "}
                (<code>{m.commit.sha}</code> {m.commit.message.split("\n")[0]})
              </>
            ) : null}
            .
          </p>
        )}
      </Section>
      <Section title="Coming up">
        <Countdowns nextReminder={s.reminders[0] && { at: s.reminders[0].dueAt, text: s.reminders[0].text }} quoteHour={QUOTE_HOUR} timeZone={TZ} />
        <Upcoming s={s} />
      </Section>
      <Section title="Overnight work">
        <OvernightJobs s={s} />
      </Section>
      <Section title="Open polls">
        <OpenPolls s={s} />
      </Section>
    </>
  );
}
