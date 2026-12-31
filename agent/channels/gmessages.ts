import { createHmac, timingSafeEqual } from "node:crypto";

import { defineChannel, POST } from "eve/channels";
import { calls } from "eve/events";

import { coverAsk, DONE, dropAsks, LOST, noteAsk, PAUSED, settleAsk } from "../lib/asks";
import { claimRound, limitsOn } from "../lib/big-work";
import { logEntry } from "../lib/chatlog";
import { claimInbound, finishInbound, releaseInbound, restoreBacklog, takeBacklog } from "../lib/inbound";
import { claimKeepGoing, isKeepGoing, releaseKeepGoing, waitingKeepGoing, wantsRound } from "../lib/keep-going";
import { classifyPhotoRef, RECENT_PICTURE_MS, waitForPhoto } from "../lib/photo-wait";
import { getModelMode, isBotText, isNoReplyText, modelLabel, stripBotMarker, pickBackend, qwenHealthy, qwenSlow, replyEmoji, setModelMode, type ModelMode } from "../lib/models";
import { keepReport, roundRunning, settleRound } from "../lib/overnight";
import { besideAddress, conversationFrom } from "../lib/conversation";
import { roundOf } from "../lib/overnight-turn";
import { clockId, wasCut } from "../lib/turn-clock";
import { keys, pushCapped, pushOutbox, redis, type ConnectorState } from "../lib/redis";
import { repliedNote, replyMedia, replyText, type ReplyRef } from "../lib/replies";
import { toRcsText } from "../lib/rcs-format";
import { applyIntent, findPoll, parseIntent } from "../lib/polls";
import { TRIGGER } from "../lib/trigger";
import { requestAttributes, requestIssuer, type RequestAttributes } from "../lib/waiting";

// Inbound event posted by the Go connector (connector/bridge.go InboundEvent).
type InboundEvent = {
  type: "message" | "alert" | "reaction";
  /** type "reaction": the emoji. `text` is then the bot message it's on. */
  reaction?: string;
  conversationId?: string;
  conversationName?: string;
  isGroup?: boolean;
  messageId?: string;
  sender?: { id: string; name: string; number?: string; isMe: boolean };
  text?: string;
  attachments?: string[];
  /** Stashed images; `videoFrames` marks a posted video's frame sheet (connector/video.go). */
  media?: { key: string; mimeType: string; width: number; height: number; videoFrames?: boolean }[];
  replyToMessageId?: string;
  /** The message it replies to, looked up on the phone (connector/replies.go). */
  replyTo?: ReplyRef;
  participants?: string[];
  timestamp?: number;
  alert?: string;
};

type State = {
  conversationId: string;
  conversationName: string;
  isGroup: boolean;
};

const BACKLOG_MAX = 40;
const MAX_IMAGES = 4; // images attached per turn (most recent)
const MAX_SMS_CHUNK = 1500;
const BACKLOG_TTL_S = 3 * 24 * 3600;
// "bot make a list" … "of movies for friday": an un-"bot" message from the same person this soon
// after their request joins the running turn instead of waiting as backlog.
const FOLLOW_UP_MS = 45_000;
const TZ = process.env.BOT_TIMEZONE ?? "America/New_York";

function verify(raw: string, ts: string | null, sig: string | null, secret = process.env.GM_WEBHOOK_SECRET): boolean {
  if (!secret || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // replay window
  const expected = createHmac("sha256", secret).update(`${ts}.${raw}`).digest();
  const given = Buffer.from(sig, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function formatLine(evt: InboundEvent): string {
  const time = new Date(evt.timestamp ?? Date.now()).toLocaleString("en-US", {
    timeZone: TZ,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const who = evt.sender?.isMe ? `${evt.sender.name || "Owner"} (the phone's owner)` : evt.sender?.name || "Someone";
  // A posted video arrives as a picture of its frames (connector/video.go).
  const sheets = evt.media?.filter((m) => m.videoFrames).length ?? 0;
  const photos = (evt.media?.length ?? 0) - sheets;
  // Media we couldn't attach (other files, or images that failed to convert, e.g. HEIC)
  let videosShown = sheets;
  const unattached = (evt.attachments ?? []).filter((m) => {
    if (m.startsWith("video/") && videosShown > 0) return videosShown--, false;
    return !m.startsWith("image/") || photos === 0;
  });
  const attachments =
    (photos ? ` [sent ${photos === 1 ? "a photo" : `${photos} photos`}, attached]` : "") +
    (sheets ? ` [sent ${sheets === 1 ? "a video" : `${sheets} videos`}: attached as a picture of 4 frames, start to end]` : "") +
    (unattached.length ? ` [sent ${unattached.join(", ")}]` : "");
  return `[${time}] ${who}${replyText(evt.replyTo, TZ)}: ${evt.text ?? ""}${attachments}`;
}

/** `[time] Sam reacted 👎 to your message: "…"` */
function reactionLine(evt: InboundEvent): string {
  const time = new Date(evt.timestamp ?? Date.now()).toLocaleString("en-US", {
    timeZone: TZ,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const who = evt.sender?.isMe ? `${evt.sender.name || "Owner"} (the phone's owner)` : evt.sender?.name || "Someone";
  const text = (evt.text ?? "").replace(/\s+/g, " ").trim();
  const media = (evt.attachments ?? []).length > 0;
  const what = text
    ? `your message${media ? " (with media)" : ""}: "${text.length > 120 ? `${text.slice(0, 117)}...` : text}"`
    : media
      ? "something you posted (a picture, GIF or video)"
      : "one of your messages";
  return `[${time}] ${who} reacted ${evt.reaction} to ${what}`;
}

/** Keep an un-addressed line as context for the next time the bot is mentioned. */
async function rememberLine(conv: string, line: string) {
  await pushCapped(keys.recent(conv), [line], BACKLOG_MAX, BACKLOG_TTL_S);
}

/** Split a long reply on paragraph/sentence boundaries so each RCS bubble stays readable. */
/**
 * One-time note on the first message after a redeploy. Without it the model
 * trusts its own earlier "that PR is still pending" over its tool list, since
 * nothing in the conversation says the code changed.
 */
async function deployNote(conv: string): Promise<string> {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA;
  if (!sha) return "";
  const prev = await redis().get<string>(keys.deployNoted(conv));
  if (prev === sha) return "";
  await redis().set(keys.deployNoted(conv), sha);
  const lines = (process.env.VERCEL_GIT_COMMIT_MESSAGE ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  // "Merge pull request #2 from …" + PR title → "PR #2: <title>"
  const pr = lines[0]?.match(/^Merge pull request (#\d+)/);
  const summary = pr ? `PR ${pr[1]} merged: ${lines[1] ?? ""}` : (lines[0] ?? "");
  return (
    `[System note: you were redeployed since your last reply${summary ? ` (${summary.slice(0, 200)})` : ""}. ` +
    `Anything you earlier called pending or a draft may be live now: check your tool list, not past messages.]\n\n`
  );
}

/**
 * A message that waited behind an earlier request (the channel queues turns)
 * still carries its own timestamp; without this the model answers it as of
 * then.
 */
function waitedNote(sentAt: number): string {
  const time = new Date(sentAt).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
  return `[System note: this message was sent at ${time}, while you were busy with an earlier request, and waited until you finished it. It's later now than its timestamp. Do what this message asks; every other request gets its own turn.]\n\n`;
}

function chunk(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_SMS_CHUNK) {
    const window = rest.slice(0, MAX_SMS_CHUNK);
    const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("\n"));
    const at = cut > MAX_SMS_CHUNK / 3 ? cut + 1 : MAX_SMS_CHUNK;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function reply(conversationId: string, text: string, id: string) {
  await pushOutbox({ id, conversationId, text });
}

/** Bot commands handled without the model. Returns true when handled. */
async function handleCommand(evt: InboundEvent, text: string, end: () => Promise<unknown>): Promise<boolean> {
  const match = text.match(/^\/(\w+)\s*(.*)$/s);
  if (!match) return false;
  const [, command, arg] = match;
  const conv = evt.conversationId!;
  const id = `cmd:${evt.messageId}`;
  switch (command.toLowerCase()) {
    case "model": {
      const wanted = arg.trim().toLowerCase();
      if (wanted === "auto" || wanted === "qwen" || wanted === "claude") {
        await setModelMode(wanted as ModelMode);
        await reply(
          conv,
          `Model mode set to ${wanted}.` +
            (wanted === "auto" ? ` Qwen when the home PC is up, else ${modelLabel("claude")}.` : ` Using ${modelLabel(wanted as "qwen" | "claude")}.`),
          id,
        );
      } else {
        await reply(conv, `Model mode is ${await getModelMode()}. Use /model auto|qwen|claude.`, id);
      }
      return true;
    }
    case "status": {
      const [mode, healthy, slow, backend] = await Promise.all([getModelMode(), qwenHealthy(), qwenSlow(), pickBackend()]);
      const qwen = !healthy ? "down" : slow ? "up but slow (GPU busy?), skipped for a few minutes" : "up";
      await reply(conv, `Mode: ${mode}. Qwen: ${qwen}. Next reply uses: ${modelLabel(backend)}.`, id);
      return true;
    }
    case "new":
    case "reset": {
      await end().catch(() => undefined);
      await redis().del(keys.recent(conv));
      await dropAsks(conv).catch((err) => console.warn("[gmessages] marking dropped requests failed", err));
      await reply(conv, "Started a fresh conversation (long-term memory is kept).", id);
      return true;
    }
    case "help":
      await reply(
        conv,
        "Start a message with \"bot\" (or \"hey bot\", \"@bot\") to talk to me. Commands: /status, /model auto|qwen|claude, /new, /help.",
        id,
      );
      return true;
    default:
      return false;
  }
}

/** Per-sender identity from the HMAC-verified connector. `isOwner` gates owner-only capabilities such as self-modification (draft PRs). */
// `issuer` makes each request its own principal for eve, so two waiting requests
// from one person don't run as one turn (lib/waiting.ts); `principalId` stays the person's.
function senderAuth(evt: InboundEvent, requestId = evt.messageId ?? "") {
  return {
    authenticator: "gm-connector",
    issuer: requestIssuer(requestId),
    principalType: "user" as const,
    principalId: `gm:${evt.sender?.id ?? "unknown"}`,
    attributes: { isOwner: evt.sender?.isMe === true ? "true" : "false", name: evt.sender?.name ?? "" },
  };
}

function channelState(evt: InboundEvent): State {
  return { conversationId: evt.conversationId ?? "", conversationName: evt.conversationName ?? "", isGroup: evt.isGroup ?? true };
}

/** keys.openRequest */
type OpenRequest = { sender: string; at: number; attributes: RequestAttributes };

/** The open request this un-"bot" message adds to: same person, moments after it. */
async function followUpTo(evt: InboundEvent): Promise<OpenRequest | null> {
  const open = await redis().get<OpenRequest>(keys.openRequest(evt.conversationId!));
  if (!open || !evt.sender?.id || open.sender !== evt.sender.id || !open.attributes) return null;
  const at = evt.timestamp ?? Date.now();
  return at >= open.at && at - open.at <= FOLLOW_UP_MS ? open : null;
}

export default defineChannel<State>({
  // One turn at a time per group; overlapping mentions queue instead of interrupting.
  turnPolicy: "queue",
  state: { conversationId: "", conversationName: "", isGroup: true },
  space({ state }) {
    if (!state.conversationId) return undefined;
    return {
      id: `gmessages:${state.conversationId}`,
      type: state.isGroup ? "shared" : "direct",
      visibility: "private",
    };
  },
  audience: () => "private",

  // Proactive sessions (schedules): start/resume the group's conversation, or with `beside` a session next to it
  // that doesn't wait for the group's queue (lib/conversation.ts); replies go out via `events` below.
  async receive({ message, target, ...send }, { from }) {
    const t = target as { conversationId: string; conversationName?: string; isGroup?: boolean; beside?: string };
    return await from(t.beside ? besideAddress(t.conversationId, t.beside) : t.conversationId).send(message, {
      ...send,
      state: { conversationId: t.conversationId, conversationName: t.conversationName ?? "", isGroup: t.isGroup ?? true },
    });
  },

  routes: [
    POST("/gm/events", async (request, { from }) => {
      const raw = await request.text();
      if (!verify(raw, request.headers.get("x-gm-timestamp"), request.headers.get("x-gm-signature"))) {
        return new Response("unauthorized", { status: 401 });
      }
      const evt = JSON.parse(raw) as InboundEvent;

      if (evt.type === "alert") {
        console.error(`[gmessages] connector alert: ${evt.alert}`);
        return new Response("ok");
      }
      if (evt.type === "reaction" && evt.conversationId && evt.reaction) {
        // Feedback on something the bot sent. Context for the next mention, never a turn of its own.
        await rememberLine(evt.conversationId, reactionLine(evt));
        await logEntry(evt.conversationId, {
          ts: evt.timestamp ?? Date.now(),
          from: evt.sender?.name || "Someone",
          ...(evt.sender?.isMe ? { me: true } : {}),
          text: (evt.text ?? "").slice(0, 300),
          reaction: evt.reaction,
        }).catch((err) => console.warn("[gmessages] chat log failed", err));
        return new Response(null, { status: 202 });
      }
      if (evt.type !== "message" || !evt.conversationId || !evt.messageId) {
        return new Response("ignored");
      }

      const conv = evt.conversationId;
      const text = (evt.text ?? "").trim();
      const line = formatLine(evt);
      const triggered = TRIGGER.test(text) || text.startsWith("/");
      // A retried webhook for a message being (or already) handled does nothing.
      // Only addressed messages: the rest are quick and cheap to repeat.
      if (triggered) {
        const claim = await claimInbound(evt.messageId);
        if (claim === "done") return new Response(null, { status: 202 });
        if (claim === "busy") return new Response("in progress", { status: 503 }); // retried later
      }
      let failed = false;
      try {

        // The day's log for the dashboard's journal (lib/chatlog.ts). The bot's own
        // messages never get here (the connector drops them); pushOutbox logs those.
        await logEntry(conv, {
          ts: evt.timestamp ?? Date.now(),
          from: evt.sender?.name || "Someone",
          ...(evt.sender?.isMe ? { me: true } : {}),
          text,
          ...(evt.attachments?.length ? { media: evt.attachments } : {}),
        }).catch((err) => console.warn("[gmessages] chat log failed", err));

        // Poll intents (vote / add / status / close) are handled without the model and stay silent
        // unless the message clearly matches. Skip the bot's own messages and slash commands.
        if (!isBotText(text) && !text.startsWith("/") && text) {
          try {
            const poll = await findPoll(conv);
            const intent = parseIntent(text.replace(TRIGGER, " "), poll);
            if (intent) {
              const reply_ = await applyIntent(conv, evt.sender?.name || evt.sender?.id || "Someone", intent);
              if (reply_) {
                await reply(conv, reply_, `poll:${evt.messageId}`);
                return new Response(null, { status: 202 });
              }
            }
          } catch (err) {
            console.error("[gmessages] poll handling failed", err);
          }
        }

        const open = !triggered && text && !evt.media?.length && !isBotText(text) ? await followUpTo(evt) : null;
        if (open) {
          // Steer: eve adds it to the running turn (a tool already running finishes first).
          // With the request's own issuer it joins that request, running or still waiting, and no other.
          const auth = senderAuth(evt, open.attributes.request);
          console.log(`[gmessages] follow-up from ${evt.sender?.name ?? "?"} steered into the running turn`);
          await from(conv).send(`Follow-up from the same person, part of the request you're working on:\n${line}`, {
            auth: { ...auth, attributes: { ...auth.attributes, ...open.attributes } },
            idempotencyKey: `gm:${evt.messageId}`,
            turnPolicy: "steer",
            state: channelState(evt),
          });
          return new Response(null, { status: 202 });
        }

        if (!triggered) {
          // Not addressed: remember it as context for the next time the bot is mentioned.
          const at = evt.timestamp ?? Date.now();
          await Promise.all([
            pushCapped(keys.recent(conv), [line], BACKLOG_MAX, BACKLOG_TTL_S),
            pushCapped(
              keys.recentMedia(conv),
              (evt.media ?? []).map((m) => JSON.stringify({ ...m, from: evt.sender?.name ?? "", at })),
              MAX_IMAGES,
              BACKLOG_TTL_S,
            ),
          ]);
          return new Response(null, { status: 202 });
        }

        const source = from(conv);
        const commandText = text.replace(TRIGGER, " ").trim();
        if (await handleCommand(evt, text.startsWith("/") ? text : commandText, () => source.end({ reason: "/new" }))) {
          return new Response(null, { status: 202 });
        }

        const sender = senderAuth(evt).principalId;
        const keepGoing = !evt.media?.length && isKeepGoing(commandText);
        if (keepGoing && !(await claimKeepGoing(conv, sender, evt.messageId))) {
          console.log("[gmessages] a repeated keep-going: the one waiting covers it");
          await coverAsk(conv, { messageId: evt.messageId, sender }, await waitingKeepGoing(conv, sender));
          return new Response(null, { status: 202 });
        }
        // A few rounds a day each; past that the turn only offers overnight (lib/turn-clock.ts).
        const noRounds =
          limitsOn() &&
          !evt.media?.length &&
          wantsRound(commandText) &&
          !(await claimRound(sender, evt.messageId).catch((err) => {
            console.warn("[gmessages] keep-going not counted", err);
            return true;
          }));

        const received = Date.now();
        await pushOutbox({ id: `typing:${evt.messageId}`, kind: "typing", conversationId: conv });
        const at = evt.timestamp ?? Date.now();
        // 👀 on the message now, or ⏳ when it waits behind another request or an
        // overnight round (lib/asks.ts). Never fails the request.
        const { waiting } = await noteAsk(conv, { messageId: evt.messageId, sender: senderAuth(evt).principalId }, await roundRunning(conv).catch(() => false)).catch((err) => {
          console.warn("[gmessages] reacting failed", err);
          return { waiting: false };
        });
        // "bot what's this" + a photo, sent together, arrive as two messages: the
        // text first, the photo a moment later (longer for your own photos, which
        // upload from the phone first). Only a message that points at a picture
        // waits for one to start arriving (lib/photo-wait.ts); one already on its
        // way is always waited for.
        const ref = evt.media?.length ? "none" : classifyPhotoRef(commandText);
        const before = await redis().llen(keys.recent(conv));
        // Independent of the photo: started now, used after the wait.
        const prep = deployNote(conv);
        prep.catch(() => undefined); // awaited below; don't report it as unhandled meanwhile
        let waited = { waitedMs: 0, sawPending: false };
        if (!evt.media?.length) {
          // A photo posted just before is probably the one "this" means: no need to watch for an upload.
          // "What's this" as a reply is about that message.
          const recent =
            ref === "explicit" &&
            (Boolean(evt.replyTo) || await redis()
              .lrange<string | { at?: number }>(keys.recentMedia(conv), -1, -1)
              .then(([m]) => {
                const last = typeof m === "string" ? (JSON.parse(m) as { at?: number }) : m;
                return last?.at != null && at - last.at < RECENT_PICTURE_MS;
              })
              .catch(() => false));
          waited = await waitForPhoto(ref, recent, {
            pending: async () => String(await redis().get(keys.photoPending(conv))) === "1",
            sleep,
            now: Date.now,
          });
        }

        // One atomic read-and-clear of the lines and photos since the bot last
        // spoke (a line pushed between a separate LRANGE and DEL was lost).
        const { lines, media } = await takeBacklog(conv);
        const backlog = lines.slice(0, before);
        const sentAfter = lines.slice(before);

        // Images: the ones posted since the bot last spoke, plus any on this message.
        // First, those of the message it replies to: that is what "this" means.
        const replied = replyMedia(evt.replyTo).slice(0, MAX_IMAGES);
        const newer = [...media, ...(evt.media ?? [])].map((m) => m.key).filter((k) => !replied.includes(k));
        const refs = [...replied, ...(replied.length < MAX_IMAGES ? newer.slice(-(MAX_IMAGES - replied.length)) : [])];
        const blobs = refs.length ? await redis().mget<(string | null)[]>(...refs.map((k) => keys.media(k))) : [];
        const repliedCount = blobs.slice(0, replied.length).filter(Boolean).length;
        const files = blobs.flatMap((b64) => (b64 ? [{ type: "file" as const, data: Buffer.from(b64, "base64"), mediaType: "image/jpeg" }] : []));
        const note = await prep;
        const message =
          note +
          (waiting ? waitedNote(at) : "") +
          (backlog.length || sentAfter.length
            ? [
                backlog.length ? `Messages in the group since you last spoke:\n${backlog.join("\n")}\n\n` : "",
                `New message addressed to you:\n${line}`,
                sentAfter.length ? `\n\nSent right after it (part of the same request):\n${sentAfter.join("\n")}` : "",
              ].join("")
            : line) +
          repliedNote(evt.replyTo, repliedCount);
        const attributes = { ...requestAttributes(evt.messageId, at), ...(noRounds ? { noRounds: "1" } : {}) };
        try {
          await source.send(files.length ? [{ type: "text" as const, text: message }, ...files] : message, {
            // eve joins adjacent queued messages from one principal into one
            // turn; each "bot ..." is its own request, so senderAuth gives each
            // its own issuer. Different attributes alone don't keep them apart.
            auth: { ...senderAuth(evt), attributes: { ...senderAuth(evt).attributes, ...attributes } },
            idempotencyKey: `gm:${evt.messageId}`,
            state: channelState(evt),
          });
        } catch (err) {
          // The session never got them: keep the lines and photos for the retry or the next mention.
          if (keepGoing) await releaseKeepGoing(conv, sender, evt.messageId).catch(() => undefined);
          await restoreBacklog(conv, lines, media).catch((e) => console.warn("[gmessages] restoring the backlog failed", e));
          throw err;
        }
        // Timings only: nothing from the message itself.
        console.log(
          `[gmessages] timing ${JSON.stringify({ ref, waitMs: waited.waitedMs, sawPending: waited.sawPending, pictures: files.length, toSessionMs: Date.now() - received, sinceSentMs: received - at })}`,
        );
        // Only after the send: a follow-up that arrived before it is already in `sentAfter`.
        // Nothing after the send may fail the request: a retry would take the next backlog.
        await redis()
          .set(keys.openRequest(conv), JSON.stringify({ sender: evt.sender?.id ?? "", at, attributes } satisfies OpenRequest), { px: FOLLOW_UP_MS * 4 })
          .catch((err) => console.warn("[gmessages] marking the open request failed", err));
        return new Response(null, { status: 202 });
      } catch (err) {
        failed = true;
        console.error(`[gmessages] handling message ${evt.messageId} failed`, err);
        // Let the connector's retry start over: it retries a 5xx.
        if (triggered) await releaseInbound(evt.messageId).catch(() => undefined);
        return new Response("failed", { status: 500 });
      } finally {
        if (triggered && !failed) await finishInbound(evt.messageId).catch((err) => console.warn("[gmessages] marking message done failed", err));
      }
    }),

    // ---- admin routes for the desktop gm-cookies helper (HMAC with GM_ADMIN_SECRET) ----
    POST("/gm/admin/state", async (request) => {
      const raw = await request.text();
      const h = request.headers;
      if (!verify(raw, h.get("x-gm-timestamp"), h.get("x-gm-signature"), process.env.GM_ADMIN_SECRET)) {
        return new Response("unauthorized", { status: 401 });
      }
      // Polled every 2 min by gm-cookies: one MGET, not three GETs (billed per command).
      const [state, heartbeat, cookiesAt] = await redis().mget<[ConnectorState | null, number | string | null, number | string | null]>(
        keys.state,
        keys.heartbeat,
        keys.cookiesAt,
      );
      return Response.json({ ...(state ?? { state: "unknown", at: 0 }), heartbeat: Number(heartbeat ?? 0), cookiesAt: Number(cookiesAt ?? 0) });
    }),
    // Debug: recent events of a conversation's session (admin HMAC). Body: { conversationId, limit? }
    POST("/gm/admin/transcript", async (request, { resolveSession, attachSession }) => {
      const raw = await request.text();
      const h = request.headers;
      if (!verify(raw, h.get("x-gm-timestamp"), h.get("x-gm-signature"), process.env.GM_ADMIN_SECRET)) {
        return new Response("unauthorized", { status: 401 });
      }
      const { conversationId, limit = 80 } = JSON.parse(raw) as { conversationId: string; limit?: number };
      const session = await resolveSession(conversationId);
      if (!session) return Response.json({ error: "no active session" }, { status: 404 });
      const events: unknown[] = [];
      for await (const event of attachSession(session.id).stream({ follow: false })) {
        const e = event as unknown as { type?: string; data?: Record<string, unknown> };
        const d = e.data ?? {};
        const text = typeof d.value === "string" ? d.value : typeof d.message === "string" ? d.message : undefined;
        events.push({
          type: e.type,
          kind: d.kind,
          phase: d.phase,
          tool: (d.capability as { name?: string } | undefined)?.name ?? d.toolName ?? d.name,
          input: d.input === undefined ? undefined : JSON.stringify(d.input).slice(0, 300),
          outcome: d.outcome,
          output: d.output === undefined ? undefined : (typeof d.output === "string" ? d.output : JSON.stringify(d.output)).slice(0, 500),
          model: d.modelId ?? d.model,
          text: text?.slice(0, 600),
          error: d.error,
        });
      }
      return Response.json({ sessionId: session.id, events: events.slice(-limit) });
    }),
    // Debug: a stashed image (base64 JPEG) by message id. Body: { messageId, index? }
    POST("/gm/admin/media", async (request) => {
      const raw = await request.text();
      const h = request.headers;
      if (!verify(raw, h.get("x-gm-timestamp"), h.get("x-gm-signature"), process.env.GM_ADMIN_SECRET)) {
        return new Response("unauthorized", { status: 401 });
      }
      const { messageId, index = 0 } = JSON.parse(raw) as { messageId: string; index?: number };
      const b64 = await redis().get<string>(keys.media(`media:${messageId}:${index}`));
      if (!b64) return new Response("not found", { status: 404 });
      return new Response(Buffer.from(b64, "base64"), { headers: { "content-type": "image/jpeg" } });
    }),
    POST("/gm/admin/cookies", async (request) => {
      const raw = await request.text();
      const h = request.headers;
      if (!verify(raw, h.get("x-gm-timestamp"), h.get("x-gm-signature"), process.env.GM_ADMIN_SECRET)) {
        return new Response("unauthorized", { status: 401 });
      }
      const body = JSON.parse(raw) as { cookies?: Record<string, string>; force?: boolean; refresh?: boolean };
      if (!body.cookies || typeof body.cookies !== "object") return new Response("missing cookies", { status: 400 });
      // Handed straight to the connector, which consumes it within seconds.
      await pushOutbox({ id: `cookies:${Date.now()}`, kind: "cookies", conversationId: "", cookies: body.cookies, force: body.force === true, refresh: body.refresh === true });
      return new Response(null, { status: 202 });
    }),
  ],

  events: {
    async "turn.settled"(event, ctx) {
      // The request is answered: later messages go back to being backlog.
      const conversationId = conversationFrom(ctx.channel.continuation?.token);
      if (!conversationId) return;
      const request = ctx.session.auth.current?.attributes?.request;
      if (roundOf(request))
        await settleRound(conversationId, String(request), event.data.outcome === "completed")
          .then((job) => console.log(`[overnight] round ${request} ${event.data.outcome}: ${job ? `${job.status}${job.why ? ` (${job.why})` : ""}` : "its job is gone"}`))
          .catch((err) => console.warn("[overnight] settling a round failed", err));
      // Unless a newer request replaced it: that one still waits, and takes its own follow-ups.
      const open = await redis().get<OpenRequest>(keys.openRequest(conversationId));
      const settled = ctx.session.auth.current?.attributes?.request;
      if (open && (!open.attributes?.request || open.attributes.request === settled)) await redis().del(keys.openRequest(conversationId));
      // ✅ on the message it answered, or what else became of it (lib/asks.ts).
      try {
        // Not when a background worker of the request ends.
        const id = typeof settled === "string" && !roundOf(settled) && !ctx.session.parent ? settled : undefined;
        const emoji = event.data.outcome !== "completed" ? LOST : id && (await wasCut(clockId(id, conversationId)!)) ? PAUSED : DONE;
        // `react` and then `no_reply`: the reaction was the answer, so it stays.
        const onlyReacted = calls(ctx.view, { kind: "tool", turnId: event.data.turnId }).some((c) => c.name === "no_reply");
        const n = await settleAsk(conversationId, id, emoji, { onlyReacted });
        if (id) console.log(`[gmessages] request ${event.data.outcome}: ${n} message(s) marked ${emoji}`);
      } catch (err) {
        console.warn("[gmessages] marking the request done failed", err);
      }
    },
    async "content.completed"(event, ctx) {
      const data = event.data as { kind?: string; phase?: string; value?: unknown };
      if (data.kind !== "text" || data.phase !== "reply" || typeof data.value !== "string") return;
      const conversationId = conversationFrom(ctx.channel.continuation?.token);
      if (!conversationId || !data.value.trim()) return;
      // The model sometimes writes "no_reply" as text instead of calling the tool.
      if (isNoReplyText(data.value)) {
        console.warn(`[gmessages] not sending the no_reply tool's name: ${JSON.stringify(data.value)}`);
        return;
      }
      // An overnight round's report waits for the 8 AM summary.
      const request = ctx.session.auth.current?.attributes?.request;
      if (roundOf(request)) return await keepReport(conversationId, String(request), data.value);
      const base = `${ctx.session.id}:${ctx.position.line}:${ctx.position.index}`;
      const parts = chunk(toRcsText(data.value));
      // Mark who wrote it (Qwen or Claude); the connector skips its own 🤖 then.
      const emoji = await replyEmoji();
      for (const [i, text] of parts.entries()) {
        await reply(conversationId, `${emoji} ${stripBotMarker(text)}`, `${base}:${i}`);
      }
    },
  },
});
