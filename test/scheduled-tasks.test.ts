// Reminders post their text; tasks start a bot turn.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.KV_REST_API_URL = "http://redis.test";
process.env.KV_REST_API_TOKEN = "t";

import { fireDueReminders, taskPrompt, type Reminder } from "../agent/lib/reminders";

const realFetch = globalThis.fetch;
let set = new Map<string, number>();
let outbox: { text: string }[] = [];

/** Upstash's REST API for the few commands reminders use. */
beforeEach(() => {
  set = new Map();
  outbox = [];
  const run = ([cmd, , ...a]: any[]): unknown => {
    switch (String(cmd).toLowerCase()) {
      case "zrange": return [...set].filter(([, s]) => s <= Number(a[1])).map(([m]) => m);
      case "zrem": return set.delete(typeof a[0] === "string" ? a[0] : JSON.stringify(a[0])) ? 1 : 0;
      case "zadd": return set.set(typeof a[1] === "string" ? a[1] : JSON.stringify(a[1]), Number(a[0])) && 1;
      case "lpush": return outbox.push(JSON.parse(a[0]));
      default: return 1;
    }
  };
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    return Response.json(Array.isArray(body[0]) ? body.map((c: any[]) => ({ result: run(c) })) : { result: run(body) });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const DAY = 86_400_000;
const put = (r: Partial<Reminder>) => {
  const full: Reminder = { id: "abc", conversationId: "1", text: "Post the weather", by: "Pat", dueAt: Date.now() - 1000, repeat: "daily", ...r };
  set.set(JSON.stringify(full), full.dueAt);
  return full;
};
const left = () => [...set.keys()].map((m) => JSON.parse(m) as Reminder);

test("a task starts a turn, posts nothing itself and comes back the next day as a task", async () => {
  const r = put({ kind: "task" });
  const started: { prompt: string; key: string }[] = [];
  assert.equal(await fireDueReminders(async (_, prompt, key) => started.push({ prompt, key })), 1);
  assert.deepEqual(started, [{ prompt: taskPrompt(r), key: `reminder:abc:${r.dueAt}` }]);
  assert.match(started[0].prompt, /The task: Post the weather/);
  assert.equal(outbox.length, 0);
  assert.deepEqual(left(), [{ ...r, dueAt: r.dueAt + DAY }]);
});

test("a reminder still posts its text and starts nothing", async () => {
  put({ repeat: "none", text: "Game at 7" });
  await fireDueReminders(async () => assert.fail("no turn for a reminder"));
  assert.equal(outbox[0]?.text, "⏰ Reminder (from Pat): Game at 7");
  assert.equal(set.size, 0);
});

test("a task that couldn't start is kept for the next minute, and after half an hour waits for its next time", async () => {
  const fail = async () => {
    throw new Error("down");
  };
  const fresh = put({ kind: "task" });
  assert.equal(await fireDueReminders(fail), 0);
  assert.deepEqual(left(), [fresh]);
  set.clear();
  const old = put({ kind: "task", dueAt: Date.now() - 31 * 60_000 });
  await fireDueReminders(fail);
  assert.deepEqual(left(), [{ ...old, dueAt: old.dueAt + DAY }]);
});
