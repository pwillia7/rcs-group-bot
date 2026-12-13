import { defineTool } from "eve/tools";
import { z } from "zod";

import { cancelReminder, formatLocal } from "../lib/reminders";

export default defineTool({
  description: "Cancel one of this group's reminders by id (use list_reminders to find it). Confirm the cancellation to the group.",
  inputSchema: z.object({ id: z.string().min(1) }),
  async execute({ id }, ctx) {
    const spaceId = ctx.conversation?.space?.id ?? "";
    const conversationId = spaceId.startsWith("gmessages:") ? spaceId.slice("gmessages:".length) : "";
    const r = await cancelReminder(conversationId, id);
    return r
      ? `Cancelled reminder ${r.id} (${formatLocal(r.dueAt)}): ${r.text}. Tell the group in one short line which reminder you cancelled; don't call no_reply.`
      : `No reminder with id ${id}.`;
  },
});
