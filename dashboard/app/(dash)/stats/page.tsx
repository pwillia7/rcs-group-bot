import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { dayLabel, readJournal } from "@/lib/data/journal";
import { readSavings, SONNET } from "@/lib/data/savings";
import { readTurns } from "@/lib/data/turns";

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
  const [entries, turns, savings] = await Promise.all([readJournal(), readTurns(), readSavings(DAYS)]);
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
  const since = Date.now() - recent.length * 86_400_000;
  const botTurns = turns.filter((t) => t.at >= since);
  const onQwen = botTurns.filter((t) => t.models.length && t.models.every((m) => /qwen/i.test(m))).length;
  const toolCounts = new Map<string, number>();
  for (const t of botTurns) for (const tool of new Set(t.tools)) toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + 1);
  const topTools = [...toolCounts].sort((a, b) => b[1] - a[1]).slice(0, 8);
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
            <b>{links}</b>
            <span>links shared</span>
          </div>
          <div className="figure">
            <b>{dayLabel(busiest.day, { month: "short", day: "numeric" })}</b>
            <span>busiest day ({busiest.stats.messages})</span>
          </div>
        </div>
      </Section>
      <Section title="The bot">
        <div className="figures">
          <div className="figure">
            <b>{bot.toLocaleString()}</b>
            <span>messages it sent</span>
          </div>
          <div className="figure">
            <b>{messages ? Math.round((bot / messages) * 100) : 0}%</b>
            <span>of the whole chat</span>
          </div>
          <div className="figure">
            <b>{Math.round(bot / recent.length)}</b>
            <span>messages a day</span>
          </div>
          <div className="figure">
            <b>{botTurns.length}</b>
            <span>times it answered (since the turn log began)</span>
          </div>
          <div className="figure">
            <b>{botTurns.length ? `${Math.round((onQwen / botTurns.length) * 100)}%` : "–"}</b>
            <span>answered on the home PC</span>
          </div>
        </div>
        <Bars
          color="green"
          bars={[...recent].reverse().map((e) => ({ label: dayLabel(e.day, { month: "numeric", day: "numeric" }), value: e.stats.botMessages }))}
          label="Bot messages per day"
        />
        {topTools.length > 0 && (
          <Bars direction="horizontal" color="green" bars={topTools.map(([label, value]) => ({ label: label.replace(/^browser__/, "browser ").replace(/_/g, " "), value }))} label="Tools the bot used most, by turns" />
        )}
      </Section>
      {savings.since && (
        <Section title="What the local model saved">
          <div className="figures">
            <div className="figure">
              <b>{usd(Math.max(0, savings.asSonnet - savings.actual))}</b>
              <span>saved</span>
            </div>
            <div className="figure">
              <b>{usd(savings.asSonnet)}</b>
              <span>
                {savings.turns} replies as {SONNET.name}
              </span>
            </div>
            <div className="figure">
              <b>{usd(savings.actual)}</b>
              <span>really paid (AI Gateway fallback)</span>
            </div>
          </div>
          <p className="dim note">
            Every reply priced as {SONNET.name} on AI Gateway ($2 per million tokens read, $0.10 cached, $10 per million written; list prices on Dec 15, 2026),
            minus what the Gateway calls really cost. Before the home PC&apos;s electricity. Counted since the bot started keeping its daily tally.
          </p>
        </Section>
      )}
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

const usd = (v: number) => (v >= 100 ? `$${v.toFixed(0)}` : v >= 0.995 ? `$${v.toFixed(2)}` : v > 0 ? `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}¢` : "$0");
