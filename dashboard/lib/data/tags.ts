// Cache tags for every kind of data on the dashboard. Each cached reader in
// lib/data tags its result with one of these; the bot (agent/lib/dashboard.ts)
// or a server action here expires a tag when that data changes, so pages can
// cache for a long time without going stale. /api/revalidate only accepts
// tags listed here.

export const TAGS = {
  /** The bot's build manifest: instructions, tools, skills, changelog (scripts/dashboard-manifest.mjs). */
  manifest: "bot-manifest",
  /** The chat's daily journal (agent/lib/journal.ts). */
  journal: "journal",
  /** Live state (connector, model, reminders, polls): mostly time-based, 15 s. */
  status: "status",
  /** Documents and pages the bot made (agent/lib/docs.ts). */
  docs: "docs",
  /** The bot's long-term notes (eve file memory). */
  memory: "memory",
} as const;

export type Tag = (typeof TAGS)[keyof typeof TAGS];

export const ALL_TAGS: readonly string[] = Object.values(TAGS);
