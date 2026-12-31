import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { gateway, wrapLanguageModel, type LanguageModelMiddleware } from "ai";

import { nightOnClaude, roundOf } from "./overnight-turn";
import { keys, redis } from "./redis";
import { limitTurn } from "./turn-budget";
import { clockId, noteCut, spent } from "./turn-clock";

import { BACKEND_EMOJI, type Backend } from "./bot-marker";
export type { Backend } from "./bot-marker";
export type ModelMode = "auto" | Backend;

const QWEN_BASE_URL = (process.env.QWEN_BASE_URL ?? "").replace(/\/+$/, "");
const QWEN_MODEL = process.env.QWEN_MODEL ?? "qwen3.8-27b";

/** Human-readable model for a backend, e.g. for /status. */
export function modelLabel(backend: Backend): string {
  return backend === "qwen" ? `${QWEN_MODEL} (local, home PC)` : `${FALLBACK_MODEL} (AI Gateway)`;
}
export const FALLBACK_MODEL = process.env.FALLBACK_MODEL ?? "anthropic/claude-sonnet-5.5";

export { BACKEND_EMOJI, BOT_MARKERS, isBotText, stripBotMarker } from "./bot-marker";

/** Backend that produced the latest model output (one chat, turns run one at a time). */
export type BackendCall = {
  at: number;
  backend: Backend;
  why: string;
  /** Qwen calls: ms from sending the request to the first output part (prefill, plus a model load when cold). */
  firstMs?: number;
};

/**
 * Record who wrote the latest output (for the reply emoji) and log the call
 * with the reason, so the turn log shows which calls Claude really answered:
 * a Qwen call that falls back still runs under the Qwen model id.
 */
async function recordBackend(backend: Backend, why: string, firstMs?: number): Promise<void> {
  try {
    const r = redis();
    const call: BackendCall = { at: Date.now(), backend, why, ...(firstMs != null ? { firstMs } : {}) };
    // One round trip; the list is trimmed only once it's well past 400 (two
    // billed commands per call, not three). last-backend stays: the dashboard reads it.
    const [, len] = await r.pipeline().set(keys.lastBackend, backend, { ex: 86_400 }).lpush(keys.backendLog, JSON.stringify(call)).exec<[unknown, number]>();
    if (len > BACKEND_LOG_TRIM_AT) await r.ltrim(keys.backendLog, 0, BACKEND_LOG_KEEP - 1);
  } catch {
    // best effort: the reply then gets the default marker
  }
}

const BACKEND_LOG_KEEP = 400;
const BACKEND_LOG_TRIM_AT = 450;

/** Why the qwen-slow flag is up (a missed first-token deadline). */
async function slowReason(): Promise<string | null> {
  try {
    const v = await redis().get<string | number>(keys.qwenSlow);
    return v == null ? null : "qwen-slow flag: missed deadline";
  } catch {
    return null;
  }
}

/** What auto mode needs to pick a backend, in one MGET. */
export type RoutingState = { mode: ModelMode; slow: boolean; down: boolean };

async function routingState(): Promise<RoutingState> {
  try {
    const [mode, slow, down] = await redis().mget<[unknown, unknown, unknown]>(keys.modelMode, keys.qwenSlow, keys.qwenDown);
    return { mode: asMode(mode), slow: slow != null, down: down != null };
  } catch {
    return { mode: asMode(null), slow: false, down: false }; // Redis down: the health check decides
  }
}

function asMode(v: unknown): ModelMode {
  if (v === "qwen" || v === "claude" || v === "auto") return v;
  const env = process.env.MODEL_MODE;
  return env === "qwen" || env === "claude" ? env : "auto";
}

/**
 * Routing for one turn, before any network check: an explicit mode wins,
 * then a missed deadline, then a health check that failed in the last
 * QWEN_DOWN_TTL_S. Null: ask the PC.
 */
export function routeWithoutChecks(s: RoutingState): { backend: Backend; why: string } | null {
  if (s.mode !== "auto") return { backend: s.mode, why: `model mode: ${s.mode}` };
  if (s.slow) return { backend: "claude", why: "qwen-slow flag: missed deadline" };
  if (s.down) return { backend: "claude", why: "qwen down (health check failed in the last 2 min)" };
  return null;
}

/** Emoji for the backend that wrote the latest model output; 🤖-style default if unknown. */
export async function replyEmoji(): Promise<string> {
  try {
    const b = await redis().get<string>(keys.lastBackend);
    if (b === "qwen" || b === "claude") return BACKEND_EMOJI[b];
  } catch {
    // Redis down
  }
  return BACKEND_EMOJI.claude;
}
// llama-server: -c 204800 --parallel 2 → ~102k per slot. Use the same window for
// both backends so a mid-session switch never overflows Qwen.
export const CONTEXT_WINDOW = Number(process.env.MODEL_CONTEXT_WINDOW ?? 100_000);

const qwenProvider = createOpenAICompatible({
  name: "qwen",
  baseURL: `${QWEN_BASE_URL}/v1`,
  apiKey: process.env.QWEN_API_KEY,
  includeUsage: true,
});

/**
 * Qwen health: llama-server's /health needs no API key. The Funnel TLS handshake
 * alone takes 1.5-4 s on roughly one call in six (measured 2026-11-23), so a
 * short timeout sent healthy-Qwen turns to Claude. Allow 5 s and retry once:
 * a real outage (PC off, server down) still costs at most ~10 s per turn.
 */
export async function qwenHealthy(timeoutMs = 5000, attempts = 2): Promise<boolean> {
  if (!QWEN_BASE_URL) return false;
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${QWEN_BASE_URL}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return true;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? `${error.name}: ${error.message}` : error;
    }
  }
  console.warn(`[models] qwen health check failed ${attempts}x (${lastError}); using gateway`);
  return false;
}

export async function getModelMode(): Promise<ModelMode> {
  try {
    return asMode(await redis().get<string>(keys.modelMode));
  } catch {
    return asMode(null); // Redis down: the env default
  }
}

export async function setModelMode(mode: ModelMode): Promise<void> {
  await redis().set(keys.modelMode, mode);
}

/**
 * How long Qwen gets to produce its first token (text, reasoning or a tool call)
 * before the call is cancelled and rerun on Claude. Normal cold path: model
 * reload after idle sleep 30-50 s + prefill at ~900 tok/s, so ~100 s worst case
 * on a long uncached prompt. A shared GPU (ComfyUI generating) drops prefill to
 * ~50 tok/s and a 17k prompt then takes ~6 min, which this catches.
 */
const QWEN_FIRST_TOKEN_TIMEOUT_MS = Number(process.env.QWEN_FIRST_TOKEN_TIMEOUT_MS ?? 150_000);
/** After a missed deadline, skip Qwen this long so later calls don't wait again. */
const QWEN_SLOW_TTL_S = Number(process.env.QWEN_SLOW_TTL_S ?? 600);

export async function qwenSlow(): Promise<boolean> {
  try {
    return (await redis().get(keys.qwenSlow)) != null;
  } catch {
    return false;
  }
}

/**
 * After a failed health check (the PC off, the tunnel down), skip the check for
 * this long: every turn otherwise waits up to ~10 s for it before Claude
 * answers. Short, so a one-off blip costs at most a couple of minutes of Claude.
 */
const QWEN_DOWN_TTL_S = Number(process.env.QWEN_DOWN_TTL_S ?? 120);

async function markQwenDown(): Promise<void> {
  try {
    await redis().set(keys.qwenDown, Date.now(), { ex: QWEN_DOWN_TTL_S });
  } catch {
    // best effort
  }
}

async function markQwenSlow(): Promise<void> {
  try {
    await redis().set(keys.qwenSlow, Date.now(), { ex: QWEN_SLOW_TTL_S });
  } catch {
    // best effort: without the flag the next call just waits for the deadline again
  }
}

/** Decide the backend for one turn. */
export async function pickBackend(info: CallInfo = {}): Promise<Backend> {
  if (qwenOrNothing(info)) return "qwen";
  const decided = routeWithoutChecks(await routingState());
  if (decided) {
    if (decided.backend === "claude" && !decided.why.startsWith("model mode")) console.log(`[models] turn starts on gateway: ${decided.why}`);
    return decided.backend;
  }
  if (await qwenHealthy()) return "qwen";
  await markQwenDown();
  return "claude";
}

/** Stream parts that mean the model is actually producing output. */
const PROGRESS_PARTS = new Set([
  "text-start",
  "text-delta",
  "reasoning-start",
  "reasoning-delta",
  "tool-input-start",
  "tool-input-delta",
  "tool-call",
  "finish",
  "error",
]);

export class QwenFirstTokenTimeout extends Error {
  constructor() {
    super(`qwen produced no output within ${QWEN_FIRST_TOKEN_TIMEOUT_MS} ms`);
  }
}

/**
 * Start a Qwen stream and wait for its first real output part. Resolves with a
 * stream that replays what was buffered and then continues; rejects (and aborts
 * the request, which frees the llama-server slot) if the deadline passes first.
 */
export async function qwenStreamWithDeadline(
  model: Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0]["model"],
  params: Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0]["params"],
  /** Called with the ms to the first output part (how warm Qwen was), for the turn log. */
  onFirst?: (ms: number) => void,
) {
  const started = Date.now();
  const deadline = new AbortController();
  const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, deadline.signal]) : deadline.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort(new QwenFirstTokenTimeout());
  }, QWEN_FIRST_TOKEN_TIMEOUT_MS);
  // The caller cancelling isn't Qwen being slow.
  params.abortSignal?.addEventListener("abort", () => clearTimeout(timer), { once: true });

  try {
    const result = await model.doStream({ ...params, abortSignal: signal });
    const reader = result.stream.getReader();
    const buffered: Awaited<ReturnType<typeof reader.read>>["value"][] = [];
    let done = false;
    // llama-server may send headers before prefill finishes, so the deadline
    // covers reading too; aborting the signal errors the pending read.
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      buffered.push(next.value);
      if (PROGRESS_PARTS.has(next.value.type)) break;
    }
    clearTimeout(timer);
    onFirst?.(Date.now() - started);
    const stream = new ReadableStream({
      start(controller) {
        for (const part of buffered) controller.enqueue(part);
        if (done) controller.close();
      },
      async pull(controller) {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return { ...result, stream };
  } catch (error) {
    clearTimeout(timer);
    if (timedOut) {
      deadline.abort();
      throw new QwenFirstTokenTimeout();
    }
    throw error;
  }
}

type Prompt = CallParams["prompt"];
const isPicture = (part: { type: string; mediaType?: string }) => part.type === "file" && /^image/.test(part.mediaType ?? "");

/**
 * Pictures stay attached only on the newest user message (this turn's). A
 * local model's vision encoder can take tens of seconds a picture whenever the
 * prompt isn't cached (after idle sleep or a restart), so old photos in the
 * history push cold turns past the first-token deadline; on Claude each is
 * ~1k input tokens a call. The text around them stays.
 */
export function dropOldPictures(prompt: Prompt): Prompt {
  let current = -1;
  for (let i = prompt.length - 1; i >= 0; i--)
    if (prompt[i].role === "user") {
      current = i;
      break;
    }
  return prompt.map((m, i) => {
    if (m.role !== "user" || i === current || !m.content.some(isPicture)) return m;
    return { ...m, content: m.content.map((part) => (isPicture(part) ? { type: "text" as const, text: "[photo, no longer attached]" } : part)) };
  }) as Prompt;
}

/** Which request a call works on, for its time limit: the message's id, or the chat for a scheduled turn. */
export type CallInfo = { request?: string; conv?: string };

/** An overnight round (lib/overnight.ts) isn't worth paying Claude for: it fails, and the next one tries again. */
const qwenOrNothing = (info: CallInfo) => roundOf(info.request) !== null && !nightOnClaude();

async function prepared(params: CallParams, info: CallInfo): Promise<CallParams> {
  const id = clockId(info.request, info.conv);
  const over = await spent(id);
  if (over) await noteCut(id);
  if (over) console.log(`[models] request out of ${"calls" in over ? `tool calls (${over.calls})` : `time (${over.minutes} min)`}: no more tools`);
  return limitTurn({ ...params, prompt: dropNoReplyText(dropOldPictures(params.prompt)) }, over);
}

/**
 * Qwen -> Claude fallback.
 * - Qwen fails before answering (PC asleep, Funnel hiccup): rerun the call on Claude.
 * - Qwen sends nothing for QWEN_FIRST_TOKEN_TIMEOUT_MS (GPU shared with ComfyUI,
 *   stuck prefill): cancel it, rerun on Claude, and flag Qwen slow so the rest of
 *   the turn and the next turns skip it for QWEN_SLOW_TTL_S.
 * A caller cancelling the call (params.abortSignal) is passed through, not retried.
 */
const fallbackToGateway = (info: CallInfo): LanguageModelMiddleware => ({
  specificationVersion: "v4",
  transformParams: ({ params }) => prepared(params, info),
  wrapGenerate: async ({ doGenerate, params }) => {
    const slow = await slowReason();
    if (slow) {
      if (qwenOrNothing(info)) throw new Error(slow);
      console.log(`[models] call on gateway: ${slow}`);
      return gatewayGenerate(params, slow);
    }
    try {
      const result = await doGenerate();
      await recordBackend("qwen", "qwen");
      return result;
    } catch (error) {
      if (params.abortSignal?.aborted || qwenOrNothing(info)) throw error;
      console.warn("[models] qwen generate failed; falling back to gateway", error);
      return gatewayGenerate(params, `qwen failed: ${errorText(error)}`);
    }
  },
  wrapStream: async ({ model, params }) => {
    const slow = await slowReason();
    if (slow) {
      if (qwenOrNothing(info)) throw new Error(slow);
      console.log(`[models] call on gateway: ${slow}`);
      return gatewayStream(params, slow);
    }
    try {
      let firstMs: number | undefined;
      const result = await qwenStreamWithDeadline(model, params, (ms) => (firstMs = ms));
      await recordBackend("qwen", "qwen", firstMs);
      // A reply that came out as reasoning only gets one more go (retryEmptyReply);
      // if Qwen can't, Claude answers, as for any failed Qwen call.
      const again = async () => {
        try {
          return (await qwenStreamWithDeadline(model, thinkingOff(params))).stream;
        } catch (error) {
          if (params.abortSignal?.aborted || qwenOrNothing(info)) throw error;
          return (await gatewayStream(params, `empty qwen reply, retry failed: ${errorText(error)}`)).stream;
        }
      };
      return { ...result, stream: retryEmptyReply(result.stream, again) };
    } catch (error) {
      if (params.abortSignal?.aborted) throw error;
      if (qwenOrNothing(info)) {
        await markQwenSlow(); // the next round waits until this has passed
        throw error;
      }
      let why: string;
      if (error instanceof QwenFirstTokenTimeout) {
        console.warn(`[models] ${error.message}; falling back to gateway for ${QWEN_SLOW_TTL_S}s`);
        await markQwenSlow();
        why = `no first token in ${Math.round(QWEN_FIRST_TOKEN_TIMEOUT_MS / 1000)} s`;
      } else {
        console.warn("[models] qwen stream failed; falling back to gateway", error);
        why = `qwen failed: ${errorText(error)}`;
      }
      return gatewayStream(params, why);
    }
  },
});

/** Text that's only the no_reply tool's name, written instead of called. Plain "No reply." is a real answer. */
export const isNoReplyText = (text: string) => /^\W*no[_-]reply\W*$/i.test(text);

/** The prompt without earlier replies that were only "no_reply" as text, so the model doesn't copy them. */
export function dropNoReplyText(prompt: Prompt): Prompt {
  return prompt.flatMap((m): Prompt => {
    if (m.role !== "assistant") return [m];
    const content = m.content.filter((part) => part.type !== "text" || !isNoReplyText(part.text));
    if (content.length === m.content.length) return [m];
    return content.some((part) => part.type !== "reasoning") ? [{ ...m, content }] : [];
  });
}

/** Text that's only dots ("…"): no answer. */
const isEllipsisOnly = (text: string) => /^[\s.…]*$/.test(text) && /[.…]/.test(text);

/** A stream part as far as the empty-reply check needs it. */
type ReplyPart = { type: string; delta?: string };

/** The call said or did something the channel can use: reply text (not just dots) or a tool call. */
const isUsableOutput = (part: ReplyPart, textSoFar: string) =>
  part.type === "tool-call" || part.type === "tool-input-start" || (part.type === "text-delta" && !isEllipsisOnly(textSoFar) && /\S/.test(textSoFar));

/**
 * When a Qwen call finishes having written only reasoning (no reply text, no
 * tool call), the turn ends in silence: the channel posts reply text only.
 * A local reasoning model sometimes does this, typically late in a long turn.
 * So the finish is held back, `retry` runs the call again (thinking off), and its
 * parts carry on in the same stream, as if the first call had answered. One
 * retry; if it fails the original finish goes through.
 */
export function retryEmptyReply<P extends ReplyPart>(
  stream: ReadableStream<P>,
  retry: () => Promise<ReadableStream<P>>,
  log: (msg: string) => void = (m) => console.warn(m),
): ReadableStream<P> {
  const reader = stream.getReader();
  let text = "";
  let usable = false;
  let reasoningChars = 0;
  let tail: ReadableStreamDefaultReader<P> | undefined;
  return new ReadableStream<P>({
    // Loops until it emits a part or closes: a pull that enqueues nothing isn't called again.
    async pull(controller) {
      for (;;) {
        if (tail) {
          const next = await tail.read();
          if (next.done) return controller.close();
          // The retry's own stream opening; the first call already sent one.
          if (next.value.type === "stream-start" || next.value.type === "response-metadata") continue;
          return controller.enqueue(next.value);
        }
        const next = await reader.read();
        if (next.done) return controller.close();
        const part = next.value;
        if (part.type === "text-delta") text += part.delta ?? "";
        if (part.type === "reasoning-delta") reasoningChars += (part.delta ?? "").length;
        if (!usable && isUsableOutput(part, text)) usable = true;
        if (part.type !== "finish" || usable) return controller.enqueue(part);
        log(`[models] qwen finished with no reply (${reasoningChars} chars of reasoning only); retrying with thinking off`);
        try {
          tail = (await retry()).getReader();
          await reader.cancel().catch(() => undefined);
        } catch (error) {
          log(`[models] retry after an empty reply failed: ${errorText(error)}`);
          return controller.enqueue(part);
        }
      }
    },
    cancel(reason) {
      void tail?.cancel(reason);
      return reader.cancel(reason);
    },
  });
}

/** The same call with thinking off: Qwen writes its answer straight out. */
const thinkingOff = (params: CallParams): CallParams => ({
  ...params,
  providerOptions: { ...params.providerOptions, qwen: { ...params.providerOptions?.qwen, reasoningEffort: "off" } },
});

const errorText = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 120);

type CallParams = Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0]["params"];
async function gatewayGenerate(params: CallParams, why: string) {
  await recordBackend("claude", why);
  return gateway(FALLBACK_MODEL).doGenerate(params);
}
async function gatewayStream(params: CallParams, why: string) {
  await recordBackend("claude", why);
  return gateway(FALLBACK_MODEL).doStream(params);
}

/** Qwen without the gateway fallback, for one-off jobs (the journal) that pick their own fallback. */
export function qwenPlainModel() {
  return qwenProvider(QWEN_MODEL);
}

export function qwenModel(info: CallInfo = {}) {
  return wrapLanguageModel({ model: qwenProvider(QWEN_MODEL), middleware: fallbackToGateway(info) });
}

/** Why a turn picked Claude at its start (pickBackend), as best it can be told afterwards. */
async function claudeTurnReason(): Promise<string> {
  return routeWithoutChecks(await routingState())?.why ?? "turn started while Qwen was down";
}

/** Claude for chat turns; records the backend so replies get Claude's emoji. */
export function claudeModel(info: CallInfo = {}) {
  return wrapLanguageModel({
    model: gateway(FALLBACK_MODEL),
    middleware: {
      specificationVersion: "v4",
      // Same as Qwen: pictures only on this turn's message, and a turn that
      // switches backends sees the same history.
      transformParams: ({ params }) => prepared(params, info),
      wrapGenerate: async ({ doGenerate }) => {
        await recordBackend("claude", await claudeTurnReason());
        return doGenerate();
      },
      wrapStream: async ({ doStream }) => {
        await recordBackend("claude", await claudeTurnReason());
        return doStream();
      },
    },
  });
}
