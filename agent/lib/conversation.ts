// Which group conversation a call belongs to. The channel (channels/gmessages.ts)
// names its space and its continuation token "gmessages:<conversation id>".

const PREFIX = "gmessages:";

/** The conversation a tool was called from; "" outside the group chat. */
export function conversationOf(ctx: { conversation?: { space?: { id?: string } | null } | null }): string {
  const id = ctx.conversation?.space?.id ?? "";
  return id.startsWith(PREFIX) ? id.slice(PREFIX.length) : "";
}

/** The same from a channel's continuation token, which may come without the prefix. */
export const conversationFrom = (token: string | undefined): string => (token?.startsWith(PREFIX) ? token.slice(PREFIX.length) : (token ?? ""));
