// A turn that keeps calling tools holds up everyone else's requests. Every 20
// tool results the model is told how far in it is, and after HARD it gets no
// more tools and has to answer with what it has.
//
// The notes depend only on a result's place after the last user message, so
// the same history always reads the same and Qwen keeps its prompt cache.
// The request's workers share the 100. The other limit is time: 6 minutes of
// work, 20 for a page or a code change (both in turn-clock.ts).
// Off, both: TURN_BUDGET=off.

import type { LanguageModelMiddleware } from "ai";

import { overnightOn } from "./overnight-turn";

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
type Prompt = CallOptions["prompt"];

export const FIRST = 30;
export const EVERY = 20;
export const HARD = 100;
const on = () => process.env.TURN_BUDGET !== "off";

/** They have to start with "bot", or the message never reaches it. */
const keepGoing = () =>
  overnightOn()
    ? 'If anything is left to do, end with one short question in your own words: should you finish it overnight (you work on it between 1 and 6 AM, results at 8 AM)? Add that "bot keep going" gets another round now. If they say yes to overnight, queue it with the `overnight` tool then. For a change to your own code, offer only "bot keep going".'
    : 'If anything is left to do, end with one short line in your own words: you ran out of time on this, and they can say "bot keep going" for another round.';

const ONLY_OVERNIGHT =
  "They have had their big jobs or \"keep going\" rounds for today, so if anything is left to do, say that and end with one short question: should you finish it overnight (you work on it between 1 and 6 AM, results at 8 AM)? If they say yes, queue it with the `overnight` tool then. Don't offer to keep going now. A change to your own code can't go overnight: for those, just say what's left.";

const note = (n: number) =>
  n >= HARD
    ? `[System note: ${n} tool calls for this request, and that's the limit: no more tools. Reply now with what you have, send any link you already made, and say plainly what isn't done.]`
    : `[System note: ${n} tool calls so far for this request, and other people's requests wait until you're done. Finish the smallest version that does what they asked. Don't polish or check again what already works.]`;

/** Notes at the 30th, 50th, 70th, 90th and 100th tool result after a user message. `used`: results in the turn so far. */
export function withTurnBudget(prompt: Prompt): { prompt: Prompt; used: number } {
  if (!on()) return { prompt, used: 0 };
  let used = 0;
  const out: Prompt = [];
  for (const m of prompt) {
    if (m.role === "user") used = 0;
    if (m.role !== "tool") {
      out.push(m);
      continue;
    }
    const before = used;
    used += m.content.filter((p) => p.type === "tool-result").length;
    let due = 0;
    for (let n = before + 1; n <= used; n++) if (n === HARD || (n < HARD && n >= FIRST && (n - FIRST) % EVERY === 0)) due = n;
    const last = m.content.findLastIndex((p) => p.type === "tool-result");
    const part = m.content[last];
    if (!due || part?.type !== "tool-result") {
      out.push(m);
      continue;
    }
    const o = part.output;
    // Text and JSON results can carry the note; a picture's content gets it as another text part.
    const output =
      o.type === "text" || o.type === "error-text"
        ? { ...o, value: `${o.value}\n\n${note(due)}` }
        : o.type === "content"
          ? { ...o, value: [...o.value, { type: "text" as const, text: note(due) }] }
          : { type: "text" as const, value: `${JSON.stringify("value" in o ? o.value : null)}\n\n${note(due)}` };
    out.push({ ...m, content: m.content.map((p, i) => (i === last ? { ...part, output } : p)) });
  }
  return { prompt: out, used };
}

/** What a request ran out of, its background workers included (turn-clock.ts). */
export type Spent = ({ minutes: number } | { calls: number }) & { /** An overnight round (lib/overnight.ts). */ night?: boolean; /** Their big jobs or rounds for today are used up (lib/big-work.ts). */ usedUp?: boolean; /** A "keep going" past the day's last one: no work at all. */ noRounds?: boolean };

const NO_ROUNDS =
  "[System note: they have used their 3 \"keep going\" rounds for today (they start again at 6 AM), so you do no work on this now and have no tools. Tell them that in a sentence or two, say what is still left, and end with one short question: should you finish it overnight (you work on it between 1 and 6 AM, results at 8 AM)? If they say yes, queue it with the `overnight` tool then. Don't say you did or started anything now.]";

const outOf = (s: Spent) =>
  s.noRounds
    ? NO_ROUNDS
    : s.night
    ? `[System note: ${"calls" in s ? `${s.calls} tool calls` : `${s.minutes} minutes`} in this overnight round, background workers included, and that's the end of it: no more tools. Write the report now: it starts with DONE, NOT DONE or BLOCKED, then what is finished, with links, and what exactly is left. Count something as finished only if it's published.]`
    : `[System note: ${"calls" in s ? `${s.calls} tool calls` : `${s.minutes} minutes`} on this request, background workers included, and that's the limit: no more tools. Reply to the person now, in a few sentences: what you found or did, and plainly what you couldn't. Send any link you already made. ${s.usedUp ? ONLY_OVERNIGHT : keepGoing()}]`;

/** The call's params with the notes in, and no tools once a limit is reached. `over`: what the request ran out of. */
export function limitTurn<P extends { prompt: Prompt; toolChoice?: CallOptions["toolChoice"]; tools?: unknown }>(params: P, over: Spent | null = null): P {
  const { prompt, used } = withTurnBudget(params.prompt);
  if (!over && used >= HARD) over = { calls: used };
  // At the end, so everything before it still comes from Qwen's prompt cache.
  if (over) return { ...params, prompt: [...prompt, { role: "user", content: [{ type: "text", text: outOf(over) }] }], ...(params.tools ? { toolChoice: { type: "none" as const } } : {}) };
  return { ...params, prompt };
}
