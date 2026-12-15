import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { dayLabel, readJournal } from "@/lib/data/journal";

import { Bars, Donut } from "./charts";

export const metadata: Metadata = { title: "Stats" };

export default function Page() {
  return (
    <>
      <PageHead title="Stats" summary="Who talks the most, how busy the chat is, and how much the bot does. Counted from the daily journal." />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/stats">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

const DAYS = 30;

async function Content() {
  const entries = await readJournal();
  const recent = entries.slice(0, DAYS);
  if (!recent.length) return <p className="empty">No stats yet: they come from the journal, which starts the morning after the chat log does.</p>;
  const people = new Map<string, number>();
  let messages = 0;
  let bot = 0;
  let links = 0;
  for (const e of recent) {
    for (const [name, n] of Object.entries(e.stats.byPerson)) people.set(name, (people.get(name) ?? 0) + n);
    messages += e.stats.messages;
    bot += e.stats.botMessages;
    links += e.links.length;
  }
  // The bot posts from the owner's phone; the journal already counts its
  // emoji-marked messages apart from the owner's, so it gets its own row.
  const talkers = [...people, ["Bot", bot] as [string, number]].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const busiest = [...recent].sort((a, b) => b.stats.messages - a.stats.messages)[0];
  const span = recent.length === 1 ? "1 day" : `${recent.length} days`;
  return (
    <>
      <Section title={`The last ${span}`}>
        <div className="figures">
          <div className="figure">
            <b>{messages.toLocaleString()}</b>
            <span>messages</span>
          </div>
          <div className="figure">
            <b>{Math.round(messages / recent.length)}</b>
            <span>a day on average</span>
          </div>
          <div className="figure">
            <b>{bot.toLocaleString()}</b>
            <span>from the bot</span>
          </div>
          <div className="figure">
            <b>{links}</b>
            <span>links shared</span>
          </div>
          <div className="figure">
            <b>{dayLabel(busiest.day, { month: "short", day: "numeric" })}</b>
            <span>busiest day ({busiest.stats.messages})</span>
          </div>
        </div>
      </Section>
      <Section title="Who talks the most">
        <Bars
          direction="horizontal"
          color="orange"
          bars={talkers.map(([name, value]) => ({ label: name.split(" ")[0], value }))}
          label="Messages per person, the bot included"
        />
      </Section>
      <Section title="Share of the chat">
        <Donut slices={talkers.map(([name, value]) => ({ label: name.split(" ")[0], value }))} label="Share of messages per person, the bot included" />
      </Section>
      <Section title="Messages a day">
        <Bars
          color="cyan"
          bars={[...recent].reverse().map((e) => ({ label: dayLabel(e.day, { month: "numeric", day: "numeric" }), value: e.stats.messages }))}
          label="Messages per day"
        />
      </Section>
    </>
  );
}
