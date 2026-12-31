import { defineTool } from "eve/tools";
import { z } from "zod";

import { cancelReminder, formatLocal } from "../lib/reminders";
import { conversationOf } from "../lib/conversation";

export default defineTool({
  description: "Cancel one of this group's reminders or scheduled tasks by id (use list_reminders to find it). Confirm the cancellation to the group.",
  inputSchema: z.object({ id: z.string().min(1) }),
  async execute({ id }, ctx) {
    const conversationId = conversationOf(ctx);
    const r = await cancelReminder(conversationId, id);
    return r
      ? `Cancelled reminder ${r.id} (${formatLocal(r.dueAt)}): ${r.text}. Tell the group in one short line which reminder you cancelled; don't call no_reply.`
      : `No reminder with id ${id}.`;
  },
});
