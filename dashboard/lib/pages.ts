// The pages and apps the bot made with its document tool (its agent/lib/docs.ts
// keeps the index). Pure, so the tests can use it.

export type BotPage = { id: string; title: string; url: string; html?: boolean; by?: string; createdAt: number; updatedAt: number };

/** The bot keeps a page this long after its last change. */
const KEPT_MS = 365 * 24 * 3600_000;

/** Pages that still open, last changed first. The index itself never expires. */
export const livePages = (all: BotPage[], now: number): BotPage[] =>
  all.filter((p) => p.url.startsWith("https://") && now - p.updatedAt < KEPT_MS).sort((a, b) => b.updatedAt - a.updatedAt);
