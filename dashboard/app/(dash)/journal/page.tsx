import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead } from "@/components/page-head";
import { dayLabel, readJournal } from "@/lib/data/journal";

export const metadata: Metadata = { title: "Journal" };

export default function Page() {
  return (
    <>
      <PageHead
        title="Journal"
        summary="A diary of the chat, one entry a day, written by the bot the next morning: what you talked about, what got decided, the best lines and what it made."
      />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/journal">
          <Days />
        </Gate>
      </Suspense>
    </>
  );
}

async function Days() {
  const entries = await readJournal();
  if (!entries.length) return <p className="empty">No entries yet. The first one is written the morning after the chat log starts.</p>;
  return (
    <ol className="days">
      {entries.map((e) => (
        <li key={e.day}>
          <Link href={`/journal/${e.day}`}>
            <time dateTime={e.day}>{dayLabel(e.day)}</time>
            <span className="title">{e.title}</span>
            <span className="dim">
              {e.stats.messages} messages{e.links.length ? ` · ${e.links.length} link${e.links.length === 1 ? "" : "s"}` : ""}
            </span>
          </Link>
        </li>
      ))}
    </ol>
  );
}
