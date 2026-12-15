/** The group's time zone (the bot's BOT_TIMEZONE). */
export const TZ = process.env.BOT_TIMEZONE ?? "America/Chicago";

const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts });

/** "Dec 14, 2026" */
export const day = (ms: number | string) => fmt({ month: "short", day: "numeric", year: "numeric" }).format(new Date(ms));
/** "Mon, Dec 14" */
export const weekday = (ms: number | string) => fmt({ weekday: "short", month: "short", day: "numeric" }).format(new Date(ms));
/** "Dec 14, 3:05 PM" */
export const dayTime = (ms: number | string) => fmt({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
/** "3:05 PM" */
export const time = (ms: number | string) => fmt({ hour: "numeric", minute: "2-digit" }).format(new Date(ms));
/** "2026-12-14" in the group's time zone. */
export const isoDay = (ms: number | string) => fmt({ year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms)).replace(/(\d+)\/(\d+)\/(\d+)/, "$3-$1-$2");
