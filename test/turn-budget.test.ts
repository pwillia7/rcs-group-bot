// Long turns (lib/turn-budget.ts, lib/turn-clock.ts).

import assert from "node:assert/strict";
import { test } from "node:test";

import { BUILD_LIMIT_MS, callKind, clockId, pageOf, startField, type Clock, LIMIT_MS, readClock } from "../agent/lib/turn-clock";
import { FIRST, HARD, limitTurn, withTurnBudget } from "../agent/lib/turn-budget";

process.env.QWEN_BASE_URL = "http://pc.test"; // overnight work on

type Params = { prompt: Prompt; tools?: unknown; toolChoice?: { type: "none" } };
type Prompt = Parameters<typeof withTurnBudget>[0];
const user = (text: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text }] });
const result = (i: number): Prompt[number] => ({ role: "tool", content: [{ type: "tool-result", toolCallId: `c${i}`, toolName: "bash", output: { type: "text", value: `out ${i}` } }] });
const turn = (n: number): Prompt => [user("make a page"), ...Array.from({ length: n }, (_, i) => result(i + 1))];
const noted = (p: Prompt) => p.flatMap((m, i) => (JSON.stringify(m).includes("System note") ? [i] : []));

test("ordinary turns are untouched", () => {
  const p = turn(FIRST - 1);
  assert.deepEqual(withTurnBudget(p).prompt, p);
  assert.equal(limitTurn<Params>({ prompt: p, tools: [] }).toolChoice, undefined);
});

test("notes sit at fixed places, so a longer history starts with the same text", () => {
  const long = withTurnBudget(turn(75)).prompt;
  assert.deepEqual(noted(long), [30, 50, 70]);
  assert.deepEqual(withTurnBudget(turn(52)).prompt, long.slice(0, 53));
});

test("a new message starts the count again", () => {
  assert.equal(withTurnBudget([...turn(60), user("next")]).used, 0);
  assert.deepEqual(noted(withTurnBudget([...turn(60), ...turn(20)]).prompt), [30, 50]);
});

test("at the limit there are no more tools", () => {
  const p = limitTurn<Params>({ prompt: turn(HARD), tools: [{}] });
  assert.deepEqual(p.toolChoice, { type: "none" });
  assert.match(JSON.stringify(p.prompt.at(-1)), /that's the limit.*bot keep going/);
});

const min = (m: number) => 1_000_000 + m * 60_000;
const clock = (...calls: [name: string, from: number, to?: number][]): Clock =>
  Object.fromEntries([["start", min(0)], ...calls.flatMap(([name, from, to], i) => [[`s:${i}`, `${callKind(name)}:${min(from)}`], ...(to === undefined ? [] : [[`e:${i}`, min(to)]])])]);

test("the clock counts work, not slow tools, and overlapping ones once", () => {
  assert.equal(readClock(null, min(9)), null);
  assert.equal(readClock({ "s:1": "other:5" }, min(9)), null);
  assert.deepEqual(readClock(clock(["bash", 1, 2], ["web_search", 3, 4]), min(8)), { ms: 8 * 60_000, limit: LIMIT_MS, calls: 2 });
  assert.equal(readClock(clock(["read_history", 1, 6], ["read_history", 2, 7], ["stupid_quote", 9]), min(10))!.ms, 3 * 60_000);
});

test("a slow history search never uses up the time", () => {
  assert.equal(readClock(clock(["bash", 0, 1], ["read_history", 1, 41]), min(42))!.ms, 2 * 60_000);
  assert.equal(readClock(clock(["read_history", 1, 9], ["stupid_quote", 9, 12]), min(13))!.ms, 2 * 60_000);
});

test("a page or a code change gets longer", () => {
  assert.equal(readClock(clock(["bash", 1, 2], ["document", 3, 4]), min(8))!.limit, BUILD_LIMIT_MS);
  assert.equal(readClock(clock(["self-modification-remote__modify", 3]), min(8))!.limit, BUILD_LIMIT_MS);
});

test("looking a page up is not building one", () => {
  assert.equal(callKind("document", { action: "list" }), "other");
  assert.equal(callKind("document", { action: "read", id: "x" }), "other");
  assert.equal(callKind("document", { action: "create", title: "x" }), "build");
  assert.equal(callKind("document", { action: "update", id: "x" }), "build");
  assert.equal(callKind("document"), "build");
  assert.equal(callKind("read_history", { action: "list" }), "slow");
});

test("out of time: no tools, and the note comes last so the cached prompt still fits", () => {
  const before = turn(8), p = limitTurn<Params>({ prompt: before, tools: [{}] }, { minutes: 6 });
  assert.deepEqual(p.toolChoice, { type: "none" });
  assert.deepEqual(p.prompt.slice(0, -1), before);
  assert.match(JSON.stringify(p.prompt.at(-1)), /6 minutes on this request.*overnight.*bot keep going/);
});

test("a request and its workers share one clock; handing out work is not a tool call", () => {
  assert.equal(clockId("135587", "1618"), clockId("135587", "subagent:wrun_1:0"));
  assert.equal(clockId("", "1618"), "1618");
  assert.equal(clockId(undefined, undefined), undefined);
  const c: Clock = { start: min(0) };
  for (const [i, name] of ["bash", "agent", "read_history", "document"].entries()) (c[startField(String(i), name)] = `${callKind(name)}:${min(i)}`), (c[`e:${i}`] = min(i + 1));
  assert.deepEqual(readClock(c, min(9)), { ms: 8 * 60_000, limit: BUILD_LIMIT_MS, calls: 3 });
  assert.match(JSON.stringify(limitTurn<Params>({ prompt: turn(3), tools: [{}] }, { calls: 104 }).prompt.at(-1)), /104 tool calls on this request, background workers included/);
});

test("one page gets the long limit, work on several gets one round", () => {
  const A = "a".repeat(24), B = "b".repeat(24), C = "c".repeat(24);
  const work = (...inputs: Record<string, string>[]): Clock =>
    Object.fromEntries([["start", min(0)], ...inputs.map((i, n) => { const p = pageOf("document", i); return [`s:${n}`, `build:${min(n)}${p ? `:${p}` : ""}`]; })]);
  const limit = (...i: Record<string, string>[]) => readClock(work(...i), min(9))!.limit;
  const create = (title: string) => ({ action: "create", title }), update = (id: string) => ({ action: "update", id: `https://x.test/doc/${id}` });
  assert.equal(limit(create("Quiz: part 1"), create("quiz: part 1"), update(A), update(A), update(B)), BUILD_LIMIT_MS, "a page, its fixes and the hub's link to it");
  assert.equal(limit(create("One"), create("Two")), LIMIT_MS);
  assert.equal(limit(update(A), update(B), update(C)), LIMIT_MS);
  assert.equal(pageOf("document", { action: "read", id: A }), "");
  assert.equal(pageOf("bash", { action: "create", title: "x" }), "");
});

test("an overnight round ends in a report, not in a question", () => {
  const said = JSON.stringify(limitTurn<Params>({ prompt: turn(3), tools: [{}] }, { minutes: 20, night: true }).prompt.at(-1));
  assert.match(said, /starts with DONE, NOT DONE or BLOCKED/);
  assert.doesNotMatch(said, /keep going/);
});
