// One-off: fill the chat log and journal for past days from the phone's
// history (the read_history RPC), so the dashboard's journal doesn't start
// empty. Run locally with the bot's production env (Redis, Blob, Gateway):
//
//   set -a; . ./.env.local; set +a
//   QWEN_BASE_URL= npx tsx scripts/journal-backfill.mts <conversationId> 14 [--redo]
//
// --redo rewrites the backfilled days (their log and entry) instead of skipping them.
// QWEN_BASE_URL= leaves Qwen alone: summaries go to Claude Haiku
// (about a cent a day). Days that already have a log or an entry are skipped.

import { fetchHistory } from "../agent/lib/history";
import { localDay, readDay, type LogEntry } from "../agent/lib/chatlog";
import { buildEntry, nameMap, readJournal, type JournalEntry } from "../agent/lib/journal";
import { isBotText, stripBotMarker } from "../agent/lib/models";
import { keys, redis } from "../agent/lib/redis";
import { refreshDashboard } from "../agent/lib/dashboard";

const conv = process.argv[2];
const days = Number(process.argv[3] ?? 14);
const redo = process.argv.includes("--redo");
if (!conv) throw new Error("usage: journal-backfill.mts <conversationId> [days]");

const today = localDay(Date.now());
const oldest = localDay(Date.now() - days * 86_400_000);
const byDay = new Map<string, LogEntry[]>();
let cursor: string | undefined;
for (let page = 0; page < 200; page++) {
  const res = await fetchHistory(conv, { count: 50, cursor });
  if (!res) throw new Error("the phone didn't answer");
  for (const m of res.messages) {
    const day = localDay(m.ts);
    if (day >= today || day < oldest) continue;
    // History shows the bot's sends as from "Bot (you)", sometimes without the marker.
    const fromBot = isBotText(m.text) || /^bot\b/i.test(m.sender.trim());
    const e: LogEntry = fromBot ? { ts: m.ts, from: "bot", bot: true, text: stripBotMarker(m.text) } : { ts: m.ts, from: m.sender, text: m.text };
    byDay.set(day, [...(byDay.get(day) ?? []), e]);
  }
  cursor = res.nextCursor;
  const last = res.messages.at(-1);
  console.log(`page ${page + 1}: ${res.messages.length} messages, back to ${last ? localDay(last.ts) : "?"}`);
  if (!cursor || (last && localDay(last.ts) < oldest)) break;
}

const names = nameMap();
for (const [day, entries] of [...byDay].sort()) {
  if (redo) await redis().del(keys.chatlog(conv, day));
  if (!redo && (await readJournal(conv, day))) {
    console.log(`${day}: already has an entry`);
    continue;
  }
  if (!(await readDay(conv, day)).length) {
    const key = keys.chatlog(conv, day);
    await redis().rpush(key, ...entries.sort((a, b) => a.ts - b.ts).map((e) => JSON.stringify(e)));
    await redis().expire(key, 90 * 86_400);
  }
  const entry = await buildEntry(day, entries, { names });
  if (typeof entry === "string") {
    console.log(`${day}: ${entry}`);
    continue;
  }
  await redis().hset(keys.journal(conv), { [day]: JSON.stringify(entry satisfies JournalEntry) });
  console.log(`${day}: ${entry.title}`);
}
await refreshDashboard("journal");
