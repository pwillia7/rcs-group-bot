// Messages sent as a reply to another one. The connector looks up the message
// (connector/replies.go); the chat line quotes it, and a photo in it that is
// still kept goes with the turn, so "bot what's this" on an older photo is
// about that photo and not the newest one.

export type ReplyRef = {
  messageId: string;
  found: boolean;
  /** Name as in the chat; "(owner)" after the phone's owner, who the bot's messages are sent as too. */
  sender?: string;
  fromMe?: boolean;
  fromBot?: boolean;
  text?: string;
  attachments?: string[];
  /** Where its photos, or a video's frame sheet, were stashed (same order as `attachments`). */
  mediaKeys?: string[];
  timestamp?: number;
};

const isVideo = (mime: string) => mime.startsWith("video/");
const isPicture = (mime: string) => mime.startsWith("image/") && mime !== "image/gif";

/** The stash keys worth reading: photos, and posted videos' frame sheets. */
export const replyMedia = (ref: ReplyRef | undefined): string[] =>
  (ref?.mediaKeys ?? []).filter((_, i) => isPicture(ref!.attachments?.[i] ?? "") || isVideo(ref!.attachments?.[i] ?? ""));

const who = (ref: ReplyRef) => (ref.fromBot ? "you" : (ref.sender ?? "").replace(/ \(owner\)$/, "") || "someone");

/** For the chat line: ` (replying to Sam, Dec 22, 1:43 PM: "…" [a picture])`. Empty when it isn't a reply. */
export function replyText(ref: ReplyRef | undefined, tz: string, max = 300): string {
  if (!ref) return "";
  if (!ref.found) return " (replying to an earlier message that couldn't be looked up)";
  const time = ref.timestamp ? `, ${new Date(ref.timestamp).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "";
  const text = (ref.text ?? "").replace(/\s+/g, " ").trim();
  const quote = text ? ` "${text.length > max ? `${text.slice(0, max)}…` : text}"` : "";
  const media = (ref.attachments ?? []).map((m) => (m === "image/gif" ? " [a GIF]" : isPicture(m) ? " [a picture]" : isVideo(m) ? " [a video]" : ` [${m}]`)).join("");
  return ` (replying to ${who(ref)}${time}:${quote}${media})`;
}

/** The note that says what "this" is. `attached`: how many of the turn's pictures, the first ones, are from that message. */
export function repliedNote(ref: ReplyRef | undefined, attached: number): string {
  if (!ref) return "";
  if (attached)
    return `\n\nThey sent this as a reply to an earlier message. The first ${attached === 1 ? "attached picture is" : `${attached} attached pictures are`} from it: "this", "that" and "it" mean that, not a newer picture.`;
  if (!ref.found) return "\n\nThey sent this as a reply to a message you can't see. If what they mean isn't clear without it, ask.";
  if (replyMedia(ref).length) return "\n\nThey sent this as a reply to a picture or video you don't have (photos are kept 3 days). If the request needs it, say so and ask them to send it again; don't use another one instead.";
  return "\n\nThey sent this as a reply to the message quoted above: \"this\", \"that\" and \"it\" mean that message.";
}
