// The group chat's journal for the dashboard (dashboard/ in this repo): one
// entry per day, written the next morning from that day's log (lib/chatlog.ts)
// by schedules/daily-journal.ts. The model writes the summary; links, counts
// and who-said-how-much come from the log itself, so they're exact.
//
// Model: Qwen when QWEN_BASE_URL is set and it's up (no cost); otherwise a
// small Claude model through AI Gateway (JOURNAL_MODEL, a cent or two a day).

import { gateway, generateText } from "ai";

import { readDay, type LogEntry } from "./chatlog";
import { refreshDashboard } from "./dashboard";
import { qwenHealthy, qwenPlainModel } from "./models";
import { keys, redis } from "./redis";

export type JournalLink = { url: string; from: string; ts: number; context: string };
export type JournalEntry = {
  day: string;
  /** One line, like a headline. */
  title: string;
  /** Markdown: the day in a few short sections. */
  summary: string;
  links: JournalLink[];
  stats: { messages: number; byPerson: Record<string, number>; photos: number; botMessages: number; reactions: number; renders: number };
  model: string;
  at: number;
};

const SUMMARY_MODEL = process.env.JOURNAL_MODEL ?? "anthropic/claude-haiku-5.5";
/** A long day is cut in the middle past this many characters of chat (~30k tokens). */
const MAX_CHARS = 120_000;
const URL_RE = /https?:\/\/[^\s<>"]+/g;

/** Trailing punctuation off a URL, and a closing bracket only when it isn't the URL's own ("…/Season_(television)"). */
function cleanUrl(raw: string): string {
  let url = raw.replace(/[.,!?;:'"]+$/, "");
  while (/[)\]]$/.test(url)) {
    const open = url.endsWith(")") ? "(" : "[";
    const close = url.slice(-1);
    if (url.split(open).length >= url.split(close).length) break;
    url = url.slice(0, -1).replace(/[.,!?;:'"]+$/, "");
  }
  return url;
}

/**
 * Chat display names → the names the group uses. NAME_ALIASES maps them:
 * "Full Name=Nick; Other Person=Ozzie". Anything else loses notes like "(owner)".
 */
export type NameMap = (name: string) => string;
const norm = (n: string) => n.toLowerCase().replace(/\s+/g, " ").trim();
export function nameMap(aliases = process.env.NAME_ALIASES ?? ""): NameMap {
  const byAlias = new Map<string, string>();
  for (const pair of aliases.split(";")) {
    const [from, to] = pair.split("=").map((x) => x?.trim());
    if (from && to) byAlias.set(norm(from), to);
  }
  return (name) => byAlias.get(norm(name)) ?? (name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim() || name);
}

const clock = (ts: number) => new Date(ts).toLocaleTimeString("en-US", { timeZone: process.env.BOT_TIMEZONE ?? "America/Chicago", hour: "numeric", minute: "2-digit" });

function line(e: LogEntry): string {
  if (e.reaction) return `[${clock(e.ts)}] ${e.from} reacted ${e.reaction} to the bot's "${e.text.slice(0, 80)}"`;
  const media = e.media?.length ? ` [${e.media.length === 1 ? "sent a picture or file" : `sent ${e.media.length} files`}]` : "";
  return `[${clock(e.ts)}] ${e.from}: ${e.text}${media}`;
}

function transcript(entries: LogEntry[]): string {
  let text = entries.map(line).join("\n");
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS / 2)}\n[… the middle of the day is left out …]\n${text.slice(-MAX_CHARS / 2)}`;
  return text;
}

function links(entries: LogEntry[]): JournalLink[] {
  const out: JournalLink[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.reaction) continue;
    for (const raw of e.text.match(URL_RE) ?? []) {
      const url = cleanUrl(raw);
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ url, from: e.from, ts: e.ts, context: e.text.replace(URL_RE, "").replace(/\s+/g, " ").trim().slice(0, 200) });
    }
  }
  return out;
}

function stats(entries: LogEntry[]): JournalEntry["stats"] {
  const s: JournalEntry["stats"] = { messages: 0, byPerson: {}, photos: 0, botMessages: 0, reactions: 0, renders: 0 };
  for (const e of entries) {
    if (e.reaction) {
      s.reactions++;
      continue;
    }
    s.messages++;
    if (e.bot) {
      s.botMessages++;
      if (e.media?.includes("render")) s.renders++;
      continue;
    }
    s.byPerson[e.from] = (s.byPerson[e.from] ?? 0) + 1;
    s.photos += e.media?.filter((m) => m.startsWith("image/")).length ?? 0;
  }
  return s;
}

const PROMPT = `You keep a diary of a group text chat between friends and the AI bot that lives in it ("bot"). Below is one day of the chat. Write that day's entry.

Keep it short: someone should be able to read the whole entry in under a minute. The entire entry stays under 150 words.

Format, exactly:
TITLE: <one line, like a newspaper headline, under 60 characters, specific to this day>

<the gist of the day in 2 short sentences>

## Highlights
- <3 to 5 bullets, the main things that happened or got talked about, each under 15 words>

## Decided
- <only if something was decided, planned or promised: who, what, when; otherwise leave the whole section out>

## Best line
- "<one quote, word for word>" (<who>)

## The bot
- <1 to 3 bullets, under 15 words each: the main things people asked the bot for>

Rules:
- Use people's names exactly as they appear in the chat; never guess a fuller or different name.
- Only what's in the chat: no guessing, no filler, no judging people.
- Pick what matters; skip small talk and anything minor. Short words, no adjectives for flavor.
- Leave out anything private or embarrassing that someone wouldn't want written down (health, money troubles, fights).
- Plain Markdown, no tables, no emoji.`;

async function summarize(chat: string, qwenOnly: boolean): Promise<{ title: string; summary: string; model: string } | null> {
  const useQwen = await qwenHealthy();
  // qwenOnly waits for Qwen only when there is a Qwen to wait for.
  if (!useQwen && qwenOnly && process.env.QWEN_BASE_URL) return null;
  const model = useQwen ? qwenPlainModel() : gateway(SUMMARY_MODEL);
  const { text } = await generateText({
    model,
    reasoning: "low",
    maxOutputTokens: 2500,
    system: PROMPT,
    prompt: chat,
    abortSignal: AbortSignal.timeout(240_000),
  });
  const m = /^\s*TITLE:\s*(.+)\n/.exec(text);
  const title = (m?.[1] ?? "").trim().replace(/^["*#\s]+|["*\s]+$/g, "") || "The day in the chat";
  const summary = (m ? text.slice(m[0].length) : text).trim();
  return { title, summary, model: useQwen ? "qwen" : SUMMARY_MODEL };
}

export async function readJournal(conv: string, day: string): Promise<JournalEntry | null> {
  const v = await redis().hget<JournalEntry | string>(keys.journal(conv), day);
  return v ? (typeof v === "string" ? (JSON.parse(v) as JournalEntry) : v) : null;
}

/** A day's entry from its log, not saved. */
export async function buildEntry(day: string, raw: LogEntry[], opts: { qwenOnly?: boolean; names?: NameMap } = {}): Promise<JournalEntry | "empty" | "waiting"> {
  const names = opts.names ?? ((n: string) => n);
  const entries = raw.map((e) => (e.bot ? e : { ...e, from: names(e.from) }));
  if (!entries.some((e) => !e.reaction && !e.bot)) return "empty";
  const made = await summarize(transcript(entries), opts.qwenOnly ?? false);
  if (!made) return "waiting";
  return { day, ...made, links: links(entries), stats: stats(entries), at: Date.now() };
}

/**
 * Writes (or rewrites) the journal entry for one day. "empty": the day had no
 * chat. "waiting": `qwenOnly` and Qwen can't take it now (PC asleep, GPU busy).
 */
export async function writeJournal(conv: string, day: string, opts: { qwenOnly?: boolean } = {}): Promise<JournalEntry | "empty" | "waiting"> {
  const entry = await buildEntry(day, await readDay(conv, day), { ...opts, names: nameMap() });
  if (typeof entry === "string") return entry;
  await redis().hset(keys.journal(conv), { [day]: JSON.stringify(entry) });
  await refreshDashboard("journal");
  return entry;
}
