// One request, one turn. Requests that arrive while the bot is busy wait in
// eve's queue and each gets its own turn. Two things would mix them up:
//   - eve joins queued messages from one principal into one turn, whatever
//     their attributes, and the model may then answer only one of them.
//     `requestIssuer` makes each request its own principal.
//   - read_history shows the phone as it is now, with requests that are still
//     waiting, and the model may do one of those instead. `hideWaiting`
//     leaves them out.

import { isBotText } from "./bot-marker";
import { TRIGGER } from "./trigger";

/** Part of eve's principal: the same for a request and its follow-ups, different for every other request. */
export const requestIssuer = (requestId: string) => `request:${requestId}`;

/** Auth attributes of a message to the bot: its id and when it was sent. */
export const requestAttributes = (messageId: string, sentAt: number) => ({ request: messageId, sentAt: String(sentAt) });
export type RequestAttributes = ReturnType<typeof requestAttributes>;

type Ctx = { session: { auth: { current?: { attributes?: Readonly<Record<string, unknown>> } | null } } };

/** The message this turn answers; empty for a scheduled post. */
export function requestOf(ctx: Ctx): { id?: string; sentAt?: number } {
  const a = ctx.session.auth.current?.attributes ?? {};
  return { id: typeof a.request === "string" && a.request ? a.request : undefined, sentAt: Number(a.sentAt) || undefined };
}

export const WAITING_TEXT = "[a newer message to you, not shown: it gets its own turn after this one]";

/** History without the requests sent after the one being answered (`sentAt`, ms): those wait for their own turn. */
export function hideWaiting<M extends { ts: number; text: string }>(messages: M[], sentAt: number | undefined): M[] {
  if (!sentAt) return messages;
  return messages.map((m) => (m.ts > sentAt && !isBotText(m.text) && TRIGGER.test(m.text) ? { ...m, text: WAITING_TEXT } : m));
}

/** What a tool that posts right away (send_gif, make_meme, imagemagick) tells the model next. */
export const postedNext = (what: string) =>
  `If ${what} was all this message asked for, call no_reply now. If it also asked for something in words, reply with just that; don't comment on ${what}.`;
