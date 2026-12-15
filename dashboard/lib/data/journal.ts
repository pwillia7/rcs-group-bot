// The chat's daily journal (agent/lib/journal.ts in the bot repo): one entry
// per day in a Redis hash, written each morning for the day before. Cached
// under TAGS.journal, which the bot expires after writing an entry.

import { cacheLife, cacheTag } from "next/cache";

import { CONVERSATION, PREFIX, readRedis } from "./clients";
import { TAGS } from "./tags";

export type JournalLink = { url: string; from: string; ts: number; context: string };
export type JournalEntry = {
  day: string;
  title: string;
  summary: string;
  links: JournalLink[];
  stats: { messages: number; byPerson: Record<string, number>; photos: number; botMessages: number; reactions: number; renders: number };
  model: string;
  at: number;
};

/** Every entry, newest day first. */
export async function readJournal(): Promise<JournalEntry[]> {
  "use cache: remote";
  cacheTag(TAGS.journal);
  cacheLife("max");
  const all = (await readRedis().hgetall<Record<string, JournalEntry | string>>(`${PREFIX}:journal:${CONVERSATION}`)) ?? {};
  return Object.values(all)
    .map((v) => (typeof v === "string" ? (JSON.parse(v) as JournalEntry) : v))
    .sort((a, b) => b.day.localeCompare(a.day));
}

/** One day ("2026-12-14"), or null. Read from the cached list, so it costs no extra Redis call. */
export async function readJournalDay(day: string): Promise<JournalEntry | null> {
  return (await readJournal()).find((e) => e.day === day) ?? null;
}

/** "Mon, Dec 14" for a "2026-12-14" day (no time zone shift: it's already the group's day). */
export function dayLabel(day: string, opts: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" }): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(new Date(Date.UTC(y, m - 1, d)));
}
