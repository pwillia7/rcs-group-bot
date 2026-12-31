// How long a request has been worked on, without the minutes its slow tools
// took (a long look through the history). The tool-call limit is in
// turn-budget.ts.
//
// One clock per request, shared by the turn and the background workers it
// starts, or each worker would get a limit of its own.
//
// A Redis hash per request, started afresh by hooks/turn-start.ts and filled by
// hooks/turn-clock.ts: `start`, then `s:<call>` = "<kind>:<ms>" when a tool call
// is asked for and `e:<call>` = ms when it's done. Read before each model call.

import { localTime, NIGHT_END, NIGHT_START, roundOf } from "./overnight-turn";
import { claimBig, limitsOn, roundsLeft } from "./big-work";
import { keys, redis } from "./redis";
import { HARD, type Spent } from "./turn-budget";

const MIN = 60_000;
/** One round; the bot then asks whether to finish the rest overnight (lib/overnight.ts). */
export const LIMIT_MS = 6 * MIN;
/** One page or a code change. Work on several pages gets LIMIT_MS. An overnight round gets this too. */
export const BUILD_LIMIT_MS = 20 * MIN;
/** A turn that only waited (a cold model) has done nothing yet: let it. */
export const MIN_CALLS = 3;

/** Their running time isn't counted. Add tools of your own that wait on something slow. */
const SLOW = new Set(["make_meme", "imagemagick", "read_history", "stupid_quote"]);
/** Not work of their own: a worker's calls are counted themselves. */
const UNCOUNTED = new Set(["agent"]);
const BUILD = new Set(["document", "write_file", "edit_file", "pr_editor", "self-modification-remote__modify"]);
export type CallKind = "slow" | "build" | "other";
/** Looking a page up isn't building one. A long page's input is kept elsewhere, so no input means it was written. */
const looksUp = (name: string, input: unknown) => name === "document" && ["read", "list"].includes(String((input as { action?: unknown } | undefined)?.action));
export const callKind = (name: string, input?: unknown): CallKind => (SLOW.has(name) ? "slow" : BUILD.has(name) && !looksUp(name, input) ? "build" : "other");

/**
 * Which page a `document` call writes, for telling one page from many: a new
 * one by title, else by id. Also what goes after the time in its field.
 */
export function pageOf(name: string, input: unknown): string {
  if (name !== "document" || looksUp(name, input)) return "";
  const { action, id, title } = (input ?? {}) as { action?: unknown; id?: unknown; title?: unknown };
  if (action === "create") return `new ${String(title ?? "").trim().toLowerCase()}`;
  return String(id ?? "").match(/[0-9a-f]{24}/)?.[0] ?? "";
}

/** A new page, its own later fixes and a link to it from another page are still one page. */
function onePage(pages: Set<string>): boolean {
  const made = [...pages].filter((p) => p.startsWith("new ")).length;
  return made <= 1 && pages.size - made <= 2;
}

export type Clock = Record<string, string | number>;

/** The clock a turn or worker runs on: its request's, or its own chat's when it has none (a scheduled turn). */
export const clockId = (request: unknown, conv: string | undefined): string | undefined => (typeof request === "string" && request ? `request:${request}` : conv);

/** The hash field for a call that starts; `u:` ones count for time, not as a tool call. */
export const startField = (callId: string, name: string) => `${UNCOUNTED.has(name) ? "u" : "s"}:${callId}`;

/** Working time so far, and what the turn is allowed. Null without a start (no chat turn). */
export function readClock(clock: Clock | null, now: number): { ms: number; limit: number; calls: number } | null {
  const start = Number(clock?.start);
  if (!clock || !(start > 0)) return null;
  const slow: [number, number][] = [];
  const pages = new Set<string>();
  let calls = 0, building = false;
  for (const [field, value] of Object.entries(clock)) {
    if (!/^[su]:/.test(field)) continue;
    const [kind, at, ...page] = String(value).split(":"), end = Number(clock[`e:${field.slice(2)}`]) || undefined;
    if (end && field.startsWith("s:")) calls++;
    if (kind === "build") building = true;
    if (page.length) pages.add(page.join(":"));
    if (kind === "slow") slow.push([Number(at), end ?? now]);
  }
  // Calls made together overlap: each minute counts once.
  let waiting = 0, upTo = 0;
  for (const [from, to] of slow.sort((a, b) => a[0] - b[0])) {
    if (to <= upTo) continue;
    waiting += to - Math.max(from, upTo);
    upTo = to;
  }
  return { ms: now - start - waiting, limit: building && onePage(pages) ? BUILD_LIMIT_MS : LIMIT_MS, calls };
}

/** The request ran into a limit, so a turn that ends normally still isn't done. The message's last reaction shows it (asks.ts). */
export const noteCut = (id: string | undefined): Promise<unknown> =>
  id ? redis().hset(keys.turnClock(id), { cut: "limit" }).catch((error) => console.warn("[turn-clock] cut not noted", error)) : Promise.resolve();
export const wasCut = async (id: string): Promise<boolean> => (await redis().hget(keys.turnClock(id), "cut")) !== null;

/** What the request ran out of, or null. Never fails a turn. */
export async function spent(id: string | undefined, now = Date.now()): Promise<Spent | null> {
  if (!id || process.env.TURN_BUDGET === "off") return null;
  try {
    const clock = await redis().hgetall<Clock>(keys.turnClock(id));
    const c = readClock(clock, now);
    if (!c) return null;
    const night = roundOf(id.replace(/^request:/, "")) !== null;
    if (clock?.noRounds) return { minutes: 0, noRounds: true };
    // No "keep going" on offer once theirs are used up.
    const usedUp = async () => (!night && limitsOn() && clock?.who && !(await roundsLeft(String(clock.who), now)) ? { usedUp: true } : {});
    if (c.calls >= HARD) return { calls: c.calls, night, ...(await usedUp()) };
    if (night) {
      // Morning ends a round whatever it's doing: people want their answers.
      const { minutes } = localTime(now), over = minutes < NIGHT_START || minutes >= NIGHT_END;
      return over || c.ms >= BUILD_LIMIT_MS ? { minutes: Math.round(c.ms / MIN), night } : null;
    }
    if (c.ms < LIMIT_MS || c.calls < MIN_CALLS) return null;
    const minutes = Math.round(c.ms / MIN);
    if (c.ms >= c.limit) return { minutes, ...(await usedUp()) };
    // Past a normal round on one page: one of the person's big jobs of the day.
    return limitsOn() && clock?.who && !(await claimBig(String(clock.who), id.replace(/^request:/, ""), now)) ? { minutes, usedUp: true } : null;
  } catch (error) {
    console.warn("[turn-clock] not read", error);
    return null;
  }
}
