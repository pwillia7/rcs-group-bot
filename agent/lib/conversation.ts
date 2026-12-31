// Which group conversation a call belongs to. The channel (channels/gmessages.ts)
// names its space and its continuation token "gmessages:<conversation id>".

const PREFIX = "gmessages:";

/** The conversation a tool was called from; "" outside the group chat. */
export function conversationOf(ctx: { conversation?: { space?: { id?: string } | null } | null }): string {
  const id = ctx.conversation?.space?.id ?? "";
  return id.startsWith(PREFIX) ? id.slice(PREFIX.length) : "";
}

/**
 * The same from a channel's continuation token, which may come without the
 * prefix, and with the name of a session beside the group's own.
 */
export const conversationFrom = (token: string | undefined): string => (token?.startsWith(PREFIX) ? token.slice(PREFIX.length) : (token ?? "")).replace(/#.*$/, "");

/**
 * The address of a session that posts to the group but has its own queue, for
 * work that is due at a set time. In the group's own session it would wait
 * behind every request that is queued there.
 */
export const besideAddress = (conv: string, name: string): string => `${conv}#${name}`;
