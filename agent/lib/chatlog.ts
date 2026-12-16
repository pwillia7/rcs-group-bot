// A day-by-day log of the group chat, for the dashboard's journal and stats
// (lib/journal.ts writes a summary of each day; dashboard/ shows it).
// Every message the connector forwards is appended here, the bot's own
// replies and reactions included: one Redis list per day in the group's time
// zone, kept LOG_DAYS days. One command per message (two for the day's first).
//
// Off unless CHAT_LOG=on: it keeps every message in the chat (not only the
// ones addressed to the bot) for weeks, so the group should agree to it first.

import { keys, redis } from "./redis";

export type LogEntry = {
  ts: number;
  from: string;
  /** The phone's owner. */
  me?: boolean;
  /** One of the bot's own messages. */
  bot?: boolean;
  text: string;
  /** Photos and other attachments, by MIME type. */
  media?: string[];
  /** A reaction: the emoji, and `text` is the message it's on. */
  reaction?: string;
};

export const LOG_DAYS = Number(process.env.CHAT_LOG_DAYS ?? 90);
export const chatLogOn = () => process.env.CHAT_LOG === "on";
/** Same as reminders.ts; not imported from there, since redis.ts (workflow bundle) imports this file. */
const TZ = process.env.BOT_TIMEZONE ?? "America/Chicago";

/** "2026-12-14" for a time, in the group's time zone. */
export function localDay(ms: number): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}`;
}

export async function logEntry(conv: string, entry: LogEntry): Promise<void> {
  if (!chatLogOn()) return;
  const key = keys.chatlog(conv, localDay(entry.ts));
  const r = redis();
  // One key per day: set its expiry when the day's first line creates it.
  if ((await r.rpush(key, JSON.stringify(entry))) === 1) await r.expire(key, LOG_DAYS * 86_400);
}

export async function readDay(conv: string, day: string): Promise<LogEntry[]> {
  const rows = await redis().lrange<LogEntry | string>(keys.chatlog(conv, day), 0, -1);
  return rows.map((r) => (typeof r === "string" ? (JSON.parse(r) as LogEntry) : r)).sort((a, b) => a.ts - b.ts);
}
