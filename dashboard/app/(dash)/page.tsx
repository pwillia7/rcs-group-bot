import Link from "next/link";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { StatusGlance } from "@/components/status-panel";
import { dayLabel, readJournal } from "@/lib/data/journal";
import { readStatus } from "@/lib/data/status";
import { readTurns } from "@/lib/data/turns";

export default function Page() {
  return (
    <>
      <PageHead title="Overview" summary="What the group's bot is up to." />
      <Suspense fallback={<Loading />}>
        <Gate next="/">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  const [status, journal, turns] = await Promise.all([readStatus(), readJournal(), readTurns(200)]);
  const latest = journal[0];
  const day = turns.filter((t) => t.at > status.at - 86_400_000);
  return (
    <>
      <Section title="Right now" link={{ href: "/status", label: "Status" }}>
        <StatusGlance s={status} />
      </Section>
      {latest && (
        <Section title="Yesterday in the chat" link={{ href: "/journal", label: "Journal" }}>
          <Link href={`/journal/${latest.day}`} className="latest-entry">
            <span className="dim mono">{dayLabel(latest.day)}</span>
            <span className="title">{latest.title}</span>
          </Link>
        </Section>
      )}
      <Section title="At a glance">
        <div className="figures">
          <Link className="figure" href="/turns">
            <b>{day.length}</b>
            <span>answers in the last 24 hours</span>
          </Link>
          <Link className="figure" href="/journal">
            <b>{journal.length}</b>
            <span>days in the journal</span>
          </Link>
          <Link className="figure" href="/links">
            <b>{journal.reduce((n, e) => n + e.links.length, 0)}</b>
            <span>links shared</span>
          </Link>
        </div>
      </Section>
    </>
  );
}
