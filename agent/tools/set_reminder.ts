import { defineTool } from "eve/tools";
import { z } from "zod";

import { addReminder, formatLocal, nowLocal, parseLocal, TZ } from "../lib/reminders";
import { conversationOf } from "../lib/conversation";

export default defineTool({
  description: [
    "Schedule something for this group chat at a given time (optionally repeating). Two kinds:",
    "`kind: \"reminder\"` posts `text` word for word and does nothing else (\"remind us about the game at 7\").",
    "`kind: \"task\"` makes you do `text` at that time, with all your tools, and post the result: anything you have to look up, write or make then (\"every morning post the weather\", \"each Friday sum up the week's chat\"). If the text tells you to do something, it's a task.",
    `Give the time either as \`inMinutes\`, or as \`at\` = local wall-clock time "YYYY-MM-DDTHH:mm" in ${TZ}.`,
    "Message timestamps tell you the current date and time. Confirm the exact time back to the group.",
  ].join(" "),
  inputSchema: z.object({
    kind: z.enum(["reminder", "task"]).describe("reminder: post the text as it is. task: do what the text says at that time."),
    text: z
      .string()
      .min(1)
      .max(1500)
      .describe("reminder: the message to post. task: complete instructions to yourself, since you won't have this chat in mind then: what to look up and with which tool, what to make, what to post with it, and every detail they asked for."),
    by: z.string().max(60).optional().describe("Chat name of whoever asked for it, from the message you're answering."),
    at: z.string().optional().describe(`Local time in ${TZ}, "YYYY-MM-DDTHH:mm" (e.g. "2026-11-20T19:00").`),
    inMinutes: z.number().int().min(1).max(60 * 24 * 366).optional().describe("Alternative to `at`: minutes from now."),
    repeat: z.enum(["none", "daily", "weekdays", "weekly"]).optional().describe("Repeat schedule (default none)."),
  }),
  async execute({ kind, text, by: asker, at, inMinutes, repeat = "none" }, ctx) {
    const conversationId = conversationOf(ctx);
    if (!conversationId) return "Reminders only work inside the group chat.";

    const dueAt = inMinutes ? Date.now() + inMinutes * 60_000 : at ? parseLocal(at) : null;
    if (!dueAt) return `Couldn't understand the time. It's now ${nowLocal()}. Use at="YYYY-MM-DDTHH:mm" or inMinutes.`;
    if (dueAt < Date.now() - 60_000) return `That time is in the past. It's now ${nowLocal()}.`;
    if (dueAt > Date.now() + 366 * 86_400_000) return "Reminders can be at most a year out.";

    // A due task runs without a person behind it; it can't schedule more of itself.
    if (kind === "task" && ctx.session.auth.current?.principalType !== "user") return "A scheduled task can't set up another task. Just do this one.";

    // A turn can answer several people (messages join a running one), so the session's name may be someone else's.
    const by = asker?.trim() || String(ctx.session.auth.current?.attributes?.name ?? "") || "someone";
    const r = await addReminder({ conversationId, text, by, dueAt, repeat, ...(kind === "task" ? { kind } : {}) });
    return `${kind === "task" ? "Task" : "Reminder"} ${r.id} set for ${formatLocal(r.dueAt)}${repeat !== "none" ? `, repeating ${repeat}` : ""}. Confirm the time back to the group in one short line; don't call no_reply.`;
  },
});
