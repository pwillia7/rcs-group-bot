import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { gateway, wrapLanguageModel, type LanguageModelMiddleware } from "ai";

import { keys, redis } from "./redis";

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
export type BackendCall = { at: number; backend: Backend; why: string };

/**
 * Record who wrote the latest output (for the reply emoji) and log the call
 * with the reason, so the turn log shows which calls Claude really answered:
 * a Qwen call that falls back still runs under the Qwen model id.
 */
async function recordBackend(backend: Backend, why: string): Promise<void> {
  try {
    const r = redis();
    const call: BackendCall = { at: Date.now(), backend, why };
    await Promise.all([r.set(keys.lastBackend, backend, { ex: 86_400 }), r.lpush(keys.backendLog, JSON.stringify(call))]);
    await r.ltrim(keys.backendLog, 0, 399);
  } catch {
    // best effort: the reply then gets the default marker
  }
}

/** Why the qwen-slow flag is up (a missed first-token deadline). */
async function slowReason(): Promise<string | null> {
  try {
    const v = await redis().get<string | number>(keys.qwenSlow);
    return v == null ? null : "qwen-slow flag: missed deadline";
  } catch {
    return null;
  }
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
    const mode = await redis().get<string>(keys.modelMode);
    if (mode === "qwen" || mode === "claude" || mode === "auto") return mode;
  } catch {
    // Redis down: fall through to the env default
  }
  const env = process.env.MODEL_MODE;
  return env === "qwen" || env === "claude" ? env : "auto";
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

async function markQwenSlow(): Promise<void> {
  try {
    await redis().set(keys.qwenSlow, Date.now(), { ex: QWEN_SLOW_TTL_S });
  } catch {
    // best effort: without the flag the next call just waits for the deadline again
  }
}

/** Decide the backend for one turn. */
export async function pickBackend(): Promise<Backend> {
  const mode = await getModelMode();
  if (mode === "claude") return "claude";
  if (mode === "qwen") return "qwen";
  const slow = await slowReason();
  if (slow) {
    console.log(`[models] turn starts on gateway: ${slow}`);
    return "claude";
  }
  return (await qwenHealthy()) ? "qwen" : "claude";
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
) {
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

/**
 * Qwen -> Claude fallback.
 * - Qwen fails before answering (PC asleep, Funnel hiccup): rerun the call on Claude.
 * - Qwen sends nothing for QWEN_FIRST_TOKEN_TIMEOUT_MS (GPU shared with ComfyUI,
 *   stuck prefill): cancel it, rerun on Claude, and flag Qwen slow so the rest of
 *   the turn and the next turns skip it for QWEN_SLOW_TTL_S.
 * A caller cancelling the call (params.abortSignal) is passed through, not retried.
 */
const fallbackToGateway: LanguageModelMiddleware = {
  specificationVersion: "v4",
  wrapGenerate: async ({ doGenerate, params }) => {
    const slow = await slowReason();
    if (slow) {
      console.log(`[models] call on gateway: ${slow}`);
      return gatewayGenerate(params, slow);
    }
    try {
      const result = await doGenerate();
      await recordBackend("qwen", "qwen");
      return result;
    } catch (error) {
      if (params.abortSignal?.aborted) throw error;
      console.warn("[models] qwen generate failed; falling back to gateway", error);
      return gatewayGenerate(params, `qwen failed: ${errorText(error)}`);
    }
  },
  wrapStream: async ({ model, params }) => {
    const slow = await slowReason();
    if (slow) {
      console.log(`[models] call on gateway: ${slow}`);
      return gatewayStream(params, slow);
    }
    try {
      const result = await qwenStreamWithDeadline(model, params);
      await recordBackend("qwen", "qwen");
      return result;
    } catch (error) {
      if (params.abortSignal?.aborted) throw error;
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
};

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

export function qwenModel() {
  return wrapLanguageModel({ model: qwenProvider(QWEN_MODEL), middleware: fallbackToGateway });
}

/** Why a turn picked Claude at its start (pickBackend), as best it can be told afterwards. */
async function claudeTurnReason(): Promise<string> {
  if ((await getModelMode()) === "claude") return "model mode: claude";
  return (await slowReason()) ?? "turn started while Qwen was down or the GPU busy elsewhere";
}

/** Claude for chat turns; records the backend so replies get Claude's emoji. */
export function claudeModel() {
  return wrapLanguageModel({
    model: gateway(FALLBACK_MODEL),
    middleware: {
      specificationVersion: "v4",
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
