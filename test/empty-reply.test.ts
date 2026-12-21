import assert from "node:assert/strict";
import { test } from "node:test";

import { retryEmptyReply } from "../agent/lib/models";

type Part = { type: string; delta?: string; id?: string };
const streamOf = (parts: Part[]) =>
  new ReadableStream<Part>({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  });
async function collect(s: ReadableStream<Part>) {
  const out: Part[] = [];
  const r = s.getReader();
  for (;;) {
    const n = await r.read();
    if (n.done) return out;
    out.push(n.value);
  }
}
const thinking: Part[] = [
  { type: "stream-start" },
  { type: "reasoning-start", id: "r" },
  { type: "reasoning-delta", id: "r", delta: "I should answer with the tragedy..." },
  { type: "reasoning-end", id: "r" },
];
const answer: Part[] = [
  { type: "stream-start" },
  { type: "response-metadata" },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: "Not from a Jedi." },
  { type: "text-end", id: "t" },
  { type: "finish" },
];

test("a call that only reasoned is retried and the retry's answer follows in the same stream", async () => {
  let retries = 0;
  const logs: string[] = [];
  const out = await collect(
    retryEmptyReply(streamOf([...thinking, { type: "finish" }]), async () => (retries++, streamOf(answer)), (m) => logs.push(m)),
  );
  assert.equal(retries, 1);
  assert.deepEqual(
    out.map((p) => p.type),
    ["stream-start", "reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end", "finish"],
  );
  assert.match(logs[0], /no reply \(\d+ chars of reasoning only\)/);
});

test("a reply or a tool call goes through untouched", async () => {
  const fail = async (): Promise<ReadableStream<Part>> => assert.fail("retried");
  const replied = [...thinking, ...answer.slice(2)];
  assert.equal((await collect(retryEmptyReply(streamOf(replied), fail))).length, replied.length);
  const tool = [...thinking, { type: "tool-input-start", id: "c" }, { type: "tool-call", id: "c" }, { type: "finish" }];
  assert.equal((await collect(retryEmptyReply(streamOf(tool), fail))).length, tool.length);
});

test("only dots counts as no reply", async () => {
  let retries = 0;
  const dots = [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "…" }, { type: "text-end", id: "t" }, { type: "finish" }];
  const out = await collect(retryEmptyReply(streamOf(dots), async () => (retries++, streamOf(answer)), () => undefined));
  assert.equal(retries, 1);
  assert.ok(out.some((p) => p.delta === "Not from a Jedi."));
});

test("if the retry fails, the original finish goes through", async () => {
  const out = await collect(
    retryEmptyReply(streamOf([...thinking, { type: "finish" }]), async () => {
      throw new Error("PC asleep");
    }, () => undefined),
  );
  assert.equal(out.at(-1)?.type, "finish");
});
