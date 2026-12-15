import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { Section } from "@/components/page-head";
import { dayLabel, readJournal, readJournalDay } from "@/lib/data/journal";
import { Markdown } from "@/lib/markdown";
import { time } from "@/lib/time";

export const metadata: Metadata = { title: "Journal" };

type Params = Promise<{ day: string }>;

export default function Page({ params }: { params: Params }) {
  return (
    <Suspense fallback={<Loading lines={10} />}>
      <Entry params={params} />
    </Suspense>
  );
}

async function Entry({ params }: { params: Params }) {
  const { day } = await params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) notFound();
  return (
    <Gate next={`/journal/${day}`}>
      <Content day={day} />
    </Gate>
  );
}

async function Content({ day }: { day: string }) {
  const [entry, all] = await Promise.all([readJournalDay(day), readJournal()]);
  if (!entry) notFound();
  const i = all.findIndex((e) => e.day === day);
  const newer = all[i - 1];
  const older = all[i + 1];
  // The bot's emoji-marked messages are counted apart from the phone owner's.
  const people = [...Object.entries(entry.stats.byPerson), ["Bot", entry.stats.botMessages] as [string, number]]
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  return (
    <>
      <header className="page-head">
        <div>
          <p className="dim mono">{dayLabel(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</p>
          <h1 className="entry-title">{entry.title}</h1>
        </div>
        <nav className="row" aria-label="Other days">
          {older && (
            <Link className="btn" href={`/journal/${older.day}`}>
              ← {dayLabel(older.day)}
            </Link>
          )}
          {newer && (
            <Link className="btn" href={`/journal/${newer.day}`}>
              {dayLabel(newer.day)} →
            </Link>
          )}
        </nav>
      </header>
      <div className="entry">
        <Markdown text={entry.summary} />
        <aside className="entry-side">
          <Section title="Who talked">
            <ul className="tally">
              {people.map(([name, n]) => (
                <li key={name}>
                  <span>{name}</span>
                  <b>{n}</b>
                </li>
              ))}
            </ul>
          </Section>
          {entry.links.length > 0 && (
            <Section title="Links">
              <ul className="links">
                {entry.links.map((l) => (
                  <li key={l.url}>
                    <a href={l.url} target="_blank" rel="noreferrer">
                      {host(l.url)}
                    </a>
                    <span className="dim">
                      {l.from}, {time(l.ts)}
                      {l.context ? `: ${l.context}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </aside>
      </div>
      <p className="dim" style={{ marginTop: 40, fontSize: 14 }}>
        Written by {entry.model === "qwen" ? "Qwen" : entry.model.replace(/^anthropic\//, "")}.
      </p>
    </>
  );
}

function host(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/$/, "") : "";
    return `${u.hostname.replace(/^www\./, "")}${path.length > 40 ? `${path.slice(0, 40)}…` : path}`;
  } catch {
    return url;
  }
}
