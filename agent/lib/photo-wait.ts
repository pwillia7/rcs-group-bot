// Whether a message addressed to the bot is about a photo, and how long to
// wait for that photo.
//
// RCS sends "bot what's this" and its photo as two messages, text first. The
// photo usually lands within ~1 s; your own photos upload from the phone
// first, and the connector flags them (keys.photoPending) a couple of seconds
// after the text, so without a wait the bot answers about an older photo.
// Only messages that point at a picture wait; an ordinary question starts at
// once (an upload already flagged is always waited for).

/** How sure we are that the message is about a picture it doesn't carry. */
export type PhotoRef = "explicit" | "ambiguous" | "none";

const PHOTO_NOUN = String.raw`(?:photo|pic|picture|image|screenshot|selfie|meme|snap|shot|one)s?`;
/** "this weekend", "these days": not a picture. */
const TIME_WORD = String.raw`(?:week|weekend|weekends|morning|afternoon|evening|night|year|month|time|times|season|summer|winter|spring|fall|autumn|days|weeks|months|years|semester|quarter|holiday|christmas|thanksgiving|halloween|monday|tuesday|wednesday|thursday|friday|saturday|sunday)`;
const EDIT_VERB = String.raw`(?:make|turn|edit|photoshop|caption|rate|roast|describe|enhance|fix|crop|colorize|colourize|animate|upscale|restore|draw|paint|redo|remix)`;

const EXPLICIT = [
  // "this photo", "that pic", "these ones"
  new RegExp(String.raw`\b(?:this|that|these|those)\s+${PHOTO_NOUN}\b`, "i"),
  // "what's this", "who is this", "what are these", "where is this"
  new RegExp(String.raw`\b(?:what|who|where)(?:'s|’s|s)?(?:\s+(?:is|are|was|were))?\s+(?:this|these)\b`, "i"),
  // "is this real", "are these fake"
  /\b(?:is|are|was|were)\s+(?:this|these)\s+(?:real|fake|legit|ai|photoshopped|edited|true|accurate)\b/i,
  // "make this a painting", "rate these"
  new RegExp(String.raw`\b${EDIT_VERB}\s+(?:this|these)\b`, "i"),
  // "thoughts on this?", "bot this"
  /\b(?:this|these)\s*[?!.]*\s*$/i,
  // "who is that?", "what's that"
  /\b(?:what|who)(?:'s|’s|s)?(?:\s+(?:is|are|was))?\s+(?:that|those)\s*[?!.]*\s*$/i,
];

const AMBIGUOUS = [
  /\b(?:this|these)\b/i,
  new RegExp(String.raw`\b${EDIT_VERB}\s+(?:it|him|her|them|that|those|me|us)\b`, "i"),
  // "my new selfie", "sam's pic", "the photo": an existing picture, not "make a picture of…"
  new RegExp(String.raw`\b(?:my|his|her|their|your|our|the|\w+'s|\w+’s)\s+(?:\w+\s+)?${PHOTO_NOUN.replace("|one", "")}\b`, "i"),
  /\b(?:outfit|haircut|tattoo|fit|drip)\b/i,
];

/**
 * How strongly `text` (the message without the leading "bot") points at a
 * picture. "explicit": "what's this", "make this a painting". "ambiguous":
 * a "this" that might be a picture, "rate my outfit", "make it darker", or a
 * message too short to tell ("bot thoughts?"). "none": anything else.
 */
export function classifyPhotoRef(text: string): PhotoRef {
  const t = text.replace(new RegExp(String.raw`\b(?:this|these)\s+${TIME_WORD}\b`, "gi"), " ").trim();
  if (EXPLICIT.some((re) => re.test(t))) return "explicit";
  if (AMBIGUOUS.some((re) => re.test(t))) return "ambiguous";
  if (t.split(/\s+/).filter((w) => /\w/.test(w)).length <= 3) return "ambiguous";
  return "none";
}

/** A photo sent with the text shows up within ~1 s. */
export const PHOTO_GRACE_MS = 1_500;
/** "What's this" with no picture just before: how long to watch for an upload to start. */
export const PHOTO_EXPECT_MS = 8_000;
/** Max wait while the connector fetches a photo (it gives up at 20 s, 60 s for the owner's own uploads: connector/media.go). */
export const PHOTO_WAIT_MS = 62_000;
/** A picture this recent before the message is probably the one "this" means: no extra wait. */
export const RECENT_PICTURE_MS = 2 * 60_000;

export type WaitDeps = {
  /** Is the connector fetching a photo for this conversation right now? */
  pending: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

/**
 * Wait (bounded) for a photo that belongs to the message. A photo already
 * uploading is always waited for; how long to watch for one to start depends
 * on `ref` and whether a picture was posted just before.
 */
export async function waitForPhoto(ref: PhotoRef, recentPicture: boolean, deps: WaitDeps): Promise<{ waitedMs: number; sawPending: boolean }> {
  const start = deps.now();
  let pending = await deps.pending();
  let sawPending = pending;
  const watchMs = ref === "none" ? 0 : ref === "explicit" && !recentPicture ? PHOTO_EXPECT_MS : PHOTO_GRACE_MS;
  // The short grace is one sleep and one check, as before; the long watch checks twice a second.
  const step = watchMs > PHOTO_GRACE_MS ? 500 : watchMs;
  while (!pending && deps.now() - start < watchMs) {
    await deps.sleep(Math.min(step, watchMs - (deps.now() - start)));
    pending = await deps.pending();
    sawPending ||= pending;
  }
  const deadline = deps.now() + PHOTO_WAIT_MS;
  while (pending && deps.now() < deadline) {
    await deps.sleep(750);
    pending = await deps.pending();
  }
  return { waitedMs: deps.now() - start, sawPending };
}
