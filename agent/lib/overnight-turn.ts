// Which turns are overnight rounds (lib/overnight.ts), and whether there are any.

/**
 * Long jobs at night: on with your own Qwen, where hours of work are free. With
 * only Claude it's off, because a night of rounds is billed; OVERNIGHT=on
 * allows Claude for it, OVERNIGHT=off turns it off everywhere.
 */
export const nightOnClaude = () => process.env.OVERNIGHT === "on";
export const overnightOn = () => nightOnClaude() || (process.env.OVERNIGHT !== "off" && Boolean(process.env.QWEN_BASE_URL));

const PREFIX = "overnight:";

/** Minutes after local midnight. */
export const NIGHT_START = 60;
/** No round starts after this; 20 minutes later it's 6 AM, when a running one is stopped (turn-clock.ts). */
export const LAST_START = 5 * 60 + 40;
export const NIGHT_END = 6 * 60;

const clockFormat = new Intl.DateTimeFormat("en-CA", { timeZone: process.env.BOT_TIMEZONE ?? "America/Chicago", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
export function localTime(now: number): { day: string; minutes: number } {
  const p = Object.fromEntries(clockFormat.formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** The `request` attribute of a round's turn; its background workers carry it too. */
export const roundRequest = (jobId: string, round: number) => `${PREFIX}${jobId}:${round}`;

/** The round a request attribute names, or null for a message from a person. */
export function roundOf(request: unknown): { jobId: string; round: number } | null {
  const m = typeof request === "string" ? request.match(/^overnight:([0-9a-f]+):(\d+)$/) : null;
  return m ? { jobId: m[1]!, round: Number(m[2]) } : null;
}

/** For tools that post to the chat: what to answer in an overnight round, or "" by day. */
export const notAtNight = (ctx: { session: { auth: { current?: { attributes?: Readonly<Record<string, unknown>> } | null } } }): string =>
  roundOf(ctx.session.auth.current?.attributes?.request) ? "Not done: this is overnight work and nothing is posted to the chat while people sleep. Leave it out and say so in your report." : "";
