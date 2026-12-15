// No imports on purpose: redis.ts (in the workflow bundle) uses stripBotMarker.

export type Backend = "qwen" | "claude";

/**
 * Each model reply is marked with its backend's emoji so the group can tell who
 * is talking. Non-model messages (reminders, polls, commands) keep the
 * connector's 🤖. The connector must treat every emoji here as a bot marker
 * (BOT_PREFIX + BOT_EXTRA_MARKERS) so it doesn't forward the bot's own messages
 * or add a second prefix.
 */
export const BACKEND_EMOJI: Record<Backend, string> = {
  qwen: process.env.QWEN_EMOJI ?? "🦙",
  claude: process.env.CLAUDE_EMOJI ?? "🤖",
};
export const BOT_MARKERS = [...new Set(["🤖", ...Object.values(BACKEND_EMOJI)])];
export const isBotText = (text: string) => BOT_MARKERS.some((m) => text.trimStart().startsWith(m));
/** Drop a marker the model wrote itself, so a reply never shows two. */
export function stripBotMarker(text: string): string {
  const t = text.trimStart();
  const m = BOT_MARKERS.find((m) => t.startsWith(m));
  return m ? t.slice(m.length).trimStart() : text;
}

