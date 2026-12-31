// The bot's live state, from keys it (and its connector) already keep in
// Redis: nothing here calls the bot or Qwen, so looking at the dashboard never
// wakes a self-hosted model. Cached for 10 s across all visitors, so the
// page costs at most ~6 Redis round trips a minute however many have it open.

import { cacheLife, cacheTag } from "next/cache";

import { CONVERSATION, PREFIX, readRedis } from "./clients";
import { TAGS } from "./tags";
import { jobRows, type Job, type JobRow } from "../overnight";

export type Reminder = { id: string; conversationId: string; text: string; by: string; dueAt: number; repeat: string };
export type Poll = {
  id: string;
  question: string;
  options: { letter: string; label: string }[];
  votes: Record<string, number>;
  closed: boolean;
  createdAt: number;
};
export type Status = {
  at: number;
  connector: { state: string; reason?: string; since?: number; heartbeat?: number };
  mode: string;
  lastBackend: string | null;
  qwenStandIn: boolean;
  /** Why Claude stands in: Qwen missed a deadline, or its health check failed (skipped for 2 min). */
  standInWhy: "slow" | "down" | null;
  today: { messages: number; last?: { from: string; ts: number } };
  reminders: Reminder[];
  polls: Poll[];
  /** Long jobs for the night. */
  overnight: JobRow[];
};

const parse = <T>(v: T | string | null): T | null =>
  v == null
    ? null
    : typeof v === "string"
      ? (() => {
          try {
            return JSON.parse(v) as T;
          } catch {
            return v as T;
          }
        })()
      : v;

function today(): string {
  const tz = process.env.BOT_TIMEZONE ?? "America/Chicago";
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

export async function readStatus(): Promise<Status> {
  "use cache: remote";
  cacheTag(TAGS.status);
  cacheLife({ stale: 10, revalidate: 10, expire: 60 });
  const r = readRedis();
  const p = PREFIX;
  const log = `${p}:chatlog:${CONVERSATION}:${today()}`;
  const [[state, heartbeat, mode, lastBackend, qwenSlow, qwenDown, round], count, last, reminders, polls, jobs] = await Promise.all([
    r.mget<[unknown, unknown, unknown, unknown, unknown, unknown, unknown]>(
      `${p}:state`,
      `${p}:heartbeat`,
      `${p}:model-mode`,
      `${p}:last-backend`,
      `${p}:qwen-slow`,
      `${p}:qwen-down`,
      `${p}:overnight-running:${CONVERSATION}`,
    ),
    r.llen(log),
    r.lindex(log, -1),
    r.zrange<unknown[]>(`${p}:reminders`, Date.now(), "+inf", { byScore: true, offset: 0, count: 20 }),
    r.hgetall<Record<string, unknown>>(`${p}:polls:${CONVERSATION}`),
    r.hgetall<Record<string, unknown>>(`${p}:overnight:${CONVERSATION}`),
  ]);
  const st = parse<{ state: string; reason?: string; at?: number }>(state as string);
  const lastEntry = parse<{ from: string; ts: number }>(last as string);
  return {
    at: Date.now(),
    connector: {
      state: st?.state ?? "unknown",
      reason: st?.reason,
      since: st?.at ? st.at * 1000 : undefined,
      heartbeat: heartbeat ? Number(heartbeat) * 1000 : undefined,
    },
    mode: typeof mode === "string" ? mode : "auto",
    lastBackend: typeof lastBackend === "string" ? lastBackend : null,
    qwenStandIn: qwenSlow != null || qwenDown != null,
    standInWhy: qwenSlow != null ? "slow" : qwenDown != null ? "down" : null,
    today: { messages: count, last: lastEntry ?? undefined },
    reminders: reminders.map((m) => parse<Reminder>(m as string)).filter((x): x is Reminder => !!x && x.conversationId === CONVERSATION),
    polls: Object.values(polls ?? {})
      .map((v) => parse<Poll>(v as string))
      .filter((x): x is Poll => !!x && !x.closed),
    overnight: jobRows(
      Object.values(jobs ?? {})
        .map((v) => parse<Job>(v as string))
        .filter((x): x is Job => !!x),
      typeof round === "string" ? round : null,
    ),
  };
}
