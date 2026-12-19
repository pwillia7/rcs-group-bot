// Day bookmarks into the phone's copy of the group chat, so stupid_quote can
// jump to a random old day with one history call. The group sends ~300
// messages a day, and history only pages back 100 at a time from the newest,
// so without bookmarks the quote tool never got past the last day or two.
//
// schedules/history-index.ts builds it a few times a night: each run first
// bookmarks the days since the last run, then keeps walking back from where
// the previous run stopped until the phone has nothing older.

import { localDay } from "./chatlog";
import { fetchHistory, type HistoryMessage } from "./history";
import { keys, redis } from "./redis";

const PAGE = 100;

type CrawlState = { cursor?: string; done?: boolean };

/** day ("2026-12-14") -> cursor; history paged from that cursor starts at that day's newest messages (or slightly newer). */
export async function readHistoryIndex(conv: string): Promise<Record<string, string>> {
  return (await redis().hgetall<Record<string, string>>(keys.historyIndex(conv))) ?? {};
}

export async function readCrawlState(conv: string): Promise<CrawlState> {
  return (await redis().get<CrawlState>(keys.historyIndexState(conv))) ?? {};
}

/** Pages through history for up to `budgetMs`, bookmarking every day it sees. Safe to rerun; resumes where it stopped. */
export async function crawlHistory(conv: string, budgetMs: number): Promise<{ pages: number; added: number; done: boolean; oldest?: string }> {
  const r = redis();
  const lock = keys.historyIndexLock(conv);
  if (!(await r.set(lock, "1", { nx: true, px: budgetMs + 60_000 }))) return { pages: 0, added: 0, done: false };
  try {
    const deadline = Date.now() + budgetMs;
    const known = new Set(Object.keys(await readHistoryIndex(conv)));
    let pages = 0;
    let added = 0;
    let oldest: string | undefined;

    // A page fetched from `cursor` holds messages older than it, so `cursor`
    // is a bookmark for every day on the page. The newest page has no cursor
    // and is never bookmarked; its days get one on a later run.
    const record = async (cursor: string, msgs: HistoryMessage[]) => {
      const fields: Record<string, string> = {};
      for (const m of msgs) {
        const day = localDay(m.ts);
        if (!oldest || day < oldest) oldest = day;
        if (known.has(day)) continue;
        known.add(day);
        fields[day] = cursor;
      }
      if (Object.keys(fields).length) {
        await r.hset(keys.historyIndex(conv), fields);
        added += Object.keys(fields).length;
      }
    };
    const fetchPage = async (cursor?: string) => {
      const page = await fetchHistory(conv, { count: PAGE, cursor, timeoutMs: 30_000 });
      if (!page || (page.error && page.messages.length === 0)) {
        console.warn(`[history-index] page failed: ${page?.error ?? "phone didn't answer"}`);
        return null;
      }
      pages++;
      return page;
    };

    // 1. New days since the last run: walk back from the newest message until a
    //    page holds only days that already have a bookmark.
    if (known.size) {
      let cursor: string | undefined;
      while (Date.now() < deadline) {
        const page = await fetchPage(cursor);
        if (!page) break;
        const fresh = page.messages.some((m) => !known.has(localDay(m.ts)));
        if (cursor) await record(cursor, page.messages);
        if (!fresh || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
    }

    // 2. Keep walking back into older history.
    const state = await readCrawlState(conv);
    if (!state.done) {
      let cursor = state.cursor;
      while (Date.now() < deadline) {
        const page = await fetchPage(cursor);
        if (!page) break;
        if (cursor) await record(cursor, page.messages);
        if (!page.nextCursor) {
          state.done = true;
          delete state.cursor;
          await r.set(keys.historyIndexState(conv), state);
          break;
        }
        cursor = state.cursor = page.nextCursor;
        await r.set(keys.historyIndexState(conv), state);
      }
    }
    return { pages, added, done: !!state.done, oldest };
  } finally {
    await r.del(lock);
  }
}
