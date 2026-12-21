import { defineTool } from "eve/tools";
import { z } from "zod";

import { localDay } from "../lib/chatlog";
import { fetchHistory, type HistoryMessage } from "../lib/history";
import { readHistoryIndex } from "../lib/history-index";
import { isBotText } from "../lib/models";

const TZ = process.env.BOT_TIMEZONE ?? "America/New_York";
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

/** Calendar-day number (in TZ) for a timestamp. */
function dayNumber(ts: number): number {
  const [y, m, d] = dayFmt.format(new Date(ts)).split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}
const dateFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const PAGE = 100;
const MAX_HOPS = 4; // random number of pages to skip back before sampling
const MAX_CANDIDATES = 40;
/** Random old days sampled per call (one history call each). */
const DAYS_SAMPLED = 2;

function isQuotable(m: HistoryMessage): boolean {
  const t = m.text?.trim() ?? "";
  if (t.length < 12 || t.length > 280) return false;
  if (isBotText(t) || m.sender.startsWith("Bot (you)") || t.startsWith("/")) return false; // bot output and commands
  if (/https?:\/\//i.test(t)) return false;
  if (/^\[[\w.+-]+\/[\w.+-]+\]$/.test(t)) return false; // an attachment's placeholder ("[image/heic]")
  if (/\b(bot|claude|qwen)\b/i.test(t)) return false; // messages addressed to the bot
  return true;
}

function relativeAge(ts: number): string {
  const days = dayNumber(Date.now()) - dayNumber(ts);
  if (days < 1) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} day(s) ago`;
  if (days < 60) return `about ${Math.round(days / 7)} weeks ago`;
  if (days < 700) return `about ${Math.round(days / 30)} months ago`;
  return `about ${(days / 365).toFixed(1)} years ago`;
}

/** Lines at least this many days old by default: old enough that the group has forgotten them. */
const DEFAULT_MIN_AGE_DAYS = 14;

const shuffle = <T>(xs: T[]): T[] =>
  xs
    .map((x) => ({ x, r: Math.random() }))
    .sort((a, b) => a.r - b.r)
    .map((p) => p.x);

/** The newest page, then a random number of pages back: only the last day or two. Used until the history index has old days. */
async function recentStretch(conversationId: string) {
  const hops = Math.floor(Math.random() * (MAX_HOPS + 1));
  let page = await fetchHistory(conversationId, { count: PAGE });
  if (!page) return null;
  for (let i = 0; i < hops && page.nextCursor; i++) {
    const older = await fetchHistory(conversationId, { count: PAGE, cursor: page.nextCursor });
    if (!older || older.messages.length === 0) break;
    page = older;
  }
  return page;
}

export default defineTool({
  description: [
    "Dig up candidate 'stupid' (funny/dumb) quotes from older messages in this group chat. Use it whenever someone asks",
    "for a stupid, dumb, or funny quote from the chat, and for the daily quote post. It jumps to two random days at least",
    `${DEFAULT_MIN_AGE_DAYS} days back (lines the group has forgotten) and returns a handful of candidate messages with who said them and when.`,
    "Pass older_than_days 0 only when someone asks for something recent.",
    "You then pick the single funniest/dumbest one and share it as: the quote, who said it, and roughly when (e.g. 'about 3 months ago, Mar 4').",
    "Senders are shown by their contact names; credit them by the names and nicknames in your group instructions.",
    "Share exactly one quote, keep it short, and don't be mean-spirited. Call again for a different day if the",
    "candidates are all dull.",
  ].join(" "),
  inputSchema: z.object({
    older_than_days: z
      .number()
      .int()
      .min(0)
      .max(3650)
      .optional()
      .describe(`Only lines at least this many days old. Default ${DEFAULT_MIN_AGE_DAYS}.`),
  }),
  async execute({ older_than_days }, ctx) {
    const spaceId = ctx.conversation?.space?.id ?? "";
    const conversationId = spaceId.startsWith("gmessages:") ? spaceId.slice("gmessages:".length) : "";
    if (!conversationId) return "History is only available inside a group chat conversation.";

    const minAge = older_than_days ?? DEFAULT_MIN_AGE_DAYS;
    const cutoff = Date.now() - minAge * 86_400_000;
    const cutoffDay = localDay(cutoff);

    // Jump to two random bookmarked days that are old enough (lib/history-index.ts):
    // one page is often a single conversation (an argument can fill every
    // candidate slot, and the daily post gets skipped). Until the nightly
    // crawl reaches that far back, use the oldest day it has.
    const index = minAge > 0 ? await readHistoryIndex(conversationId) : {};
    const days = Object.keys(index).sort();
    const oldEnough = days.filter((d) => d <= cutoffDay);
    const picks = oldEnough.length ? shuffle(oldEnough).slice(0, DAYS_SAMPLED) : days.slice(0, 1);
    const pages = picks.length
      ? (await Promise.all(picks.map((d) => fetchHistory(conversationId, { count: PAGE, cursor: index[d] })))).filter((p) => p !== null)
      : [await recentStretch(conversationId)].filter((p) => p !== null);
    if (!pages.length) return "The phone didn't answer in time (it may be offline). Try again later.";
    if (pages.every((p) => p.error && p.messages.length === 0)) return `Couldn't read history: ${pages[0].error}`;

    // Each page's share of the candidates, so no single day fills the list.
    const perPage = Math.ceil(MAX_CANDIDATES / pages.length);
    const seen = new Set<string>();
    let fellBack = false;
    const picked: HistoryMessage[] = [];
    for (const page of pages) {
      const quotable = page.messages.filter(isQuotable);
      const aged = quotable.filter((m) => m.ts <= cutoff);
      // Short of old lines (index still being built): take what the page has rather than nothing.
      const pool = aged.length >= 5 ? aged : quotable;
      if (pool !== aged) fellBack = true;
      for (const m of shuffle(pool).slice(0, perPage)) {
        const id = `${m.ts}|${m.text}`;
        if (!seen.has(id)) seen.add(id), picked.push(m);
      }
    }
    picked.sort((a, b) => a.ts - b.ts);

    if (picked.length === 0) return "No usable messages in that stretch of history. Call again to sample a different day.";

    const line = (ts: number, who: string, text: string) => `[${dateFmt.format(new Date(ts))} — ${relativeAge(ts)}] ${who}: ${text.trim()}`;
    const out = [`${picked.length} candidate(s) from the chat's past. Pick the ONE funniest/dumbest and share it with who said it and roughly when:`];
    out.push(...picked.map((m) => line(m.ts, m.sender, m.text)));
    if (minAge > 0 && picked.length && fellBack) out.push(`(History older than ${minAge} days isn't indexed yet, so these are more recent than usual.)`);
    return out.join("\n");
  },
});
