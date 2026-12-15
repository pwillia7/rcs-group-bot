import type { Metadata } from "next";
import { Suspense } from "react";

import { AutoRefresh } from "@/components/auto-refresh";
import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { OpenPolls, StatusPanel, Upcoming } from "@/components/status-panel";
import { readManifest } from "@/lib/data/manifest";
import { readStatus } from "@/lib/data/status";
import { dayTime } from "@/lib/time";

export const metadata: Metadata = { title: "Status" };

export default function Page() {
  return (
    <>
      <PageHead title="Status" summary="How the bot is doing right now. Updates every 30 seconds while this page is open." />
      <AutoRefresh seconds={30} />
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
        <Upcoming s={s} />
      </Section>
      <Section title="Open polls">
        <OpenPolls s={s} />
      </Section>
    </>
  );
}
