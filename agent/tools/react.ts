import { defineTool } from "eve/tools";
import { z } from "zod";

import { chooseReaction } from "../lib/asks";
import { requestOf } from "../lib/waiting";

/** One emoji (a flag, a skin tone or a ZWJ sequence counts as one). */
export function isOneEmoji(s: string): boolean {
  const t = s.trim();
  const graphemes = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(t)];
  return graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(t);
}

// The bot's own reaction on the message that asked it, like a person tapping
// one. It replaces the 👀 the channel put there (lib/asks.ts); only messages
// addressed to the bot, since only those have an id the bot knows.
export default defineTool({
  description:
    "React with one emoji to the message that asked you, the way a person taps a reaction; it replaces your 👀 on it. Use it instead of a one-line reply to a joke, a thanks, an \"ok\" or a \"note that\" (do what they asked, react, then call no_reply). Not alongside a real answer: that message gets a ✅ when you're done. Never as the answer to a request or a question: do that first. Most answers need no reaction.",
  inputSchema: z.object({
    emoji: z.string().min(1).max(16).describe("One emoji, e.g. 😂 👍 ❤️ 🔥 💀 🫡"),
  }),
  async execute({ emoji }, ctx) {
    const e = emoji.trim();
    if (!isOneEmoji(e)) return "Give exactly one emoji.";
    const spaceId = ctx.conversation?.space?.id ?? "";
    const conv = spaceId.startsWith("gmessages:") ? spaceId.slice("gmessages:".length) : "";
    if (!conv) return "Reactions only work in the group chat.";
    const ask = await chooseReaction(conv, ctx.session.auth.current?.principalId, e, { messageId: requestOf(ctx).id });
    if (ask === "several")
      return "Not reacted: they have more than one request open with you, and a reaction can't tell which. Do what this message asks instead.";
    if (!ask) return "Nothing to react to: only a message that addressed you gets a reaction. Reply in text if anything.";
    return `Reacted ${e} to their message.`;
  },
});
