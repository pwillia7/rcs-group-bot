import { defineTool } from "eve/tools";
import { z } from "zod";

import { conversationOf } from "../lib/conversation";
import { addJob, cancelJob, describeJob, listJobs, MAX_JOBS, resumeJob, startsWhen } from "../lib/overnight";
import { overnightOn } from "../lib/overnight-turn";

export default defineTool({
  description: [
    "The queue of long jobs you do overnight, between 1 and 6 AM, when nobody is waiting: page overhauls, going through weeks of chat, anything with many pieces. You work on them in rounds and the group gets one summary at 8 AM.",
    "`add` queues a job, only after someone said yes to overnight. `list` shows the queue (\"what's queued?\"). `cancel` drops a job. `resume` gives a paused job another go or adds to a queued one, with `task` for what's new.",
    "Not for something wanted at a set time (that's `set_reminder`).",
  ].join(" "),
  inputSchema: z.object({
    action: z.enum(["add", "list", "cancel", "resume"]),
    title: z.string().min(1).max(80).optional().describe("add: a few words the group will recognize."),
    task: z
      .string()
      .min(1)
      .max(6000)
      .optional()
      .describe("add: complete instructions to yourself, since you may not have this chat in mind then: everything they asked for in their own words, the link of every page involved, what is already done, and what is left. resume: only what's new."),
    by: z.string().max(60).optional().describe("add: chat name of whoever asked for it."),
    id: z.string().max(20).optional().describe("cancel and resume: the job's id from `list`."),
  }),
  async execute({ action, title, task, by, id }, ctx) {
    const conv = conversationOf(ctx);
    if (!conv) return "Overnight jobs only work inside the group chat.";
    if (action === "list") {
      const jobs = await listJobs(conv);
      return jobs.length ? jobs.map(describeJob).join("\n") : "Nothing is queued for overnight.";
    }
    const caller = ctx.session.auth.current;
    if (caller?.principalType !== "user") return "Only someone in the chat can change the overnight queue. Go on with the job you have.";
    if (action === "add") {
      if (!overnightOn()) return "Not queued: overnight work is off for this bot. Do one round now; \"bot keep going\" gets another.";
      if (!title || !task) return "Not queued: `add` needs `title` and `task`.";
      const got = await addJob(conv, { title, task, by: by?.trim() || String(caller.attributes?.name ?? "") || "someone" });
      if (got === "full") return `Not queued: there are already ${MAX_JOBS} jobs. Ask which one to drop.`;
      if ("already" in got) return `That one is queued already (${describeJob(got.already)}). Use \`resume\` with its id to add to it.`;
      return `Queued as ${got.id}, starts ${startsWhen()}. Confirm it in one short line, and that the results come at 8 AM.`;
    }
    if (!id) return `\`${action}\` needs the job's \`id\`; \`list\` shows them.`;
    const job = action === "cancel" ? await cancelJob(conv, id) : await resumeJob(conv, id, task);
    if (!job) return `There's no open job ${id}; \`list\` shows them.`;
    return action === "cancel" ? `Dropped "${job.title}". Confirm it in one short line.` : `"${job.title}" is queued again, goes on ${startsWhen()}. Confirm it in one short line.`;
  },
});
