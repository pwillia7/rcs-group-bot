import assert from "node:assert/strict";
import { test } from "node:test";

import { chooseReaction, LIVE_MS, listAsks, noteAsk, settleAsks } from "../agent/lib/asks";
import { isOneEmoji } from "../agent/tools/react";
import type { OutboxItem } from "../agent/lib/redis";
import { FakeRedis } from "./fake-redis";

function setup() {
  const f = new FakeRedis();
  const sent: OutboxItem[] = [];
  const opts = (now = f.clock.now) => ({ r: f.asRedis(), send: async (i: OutboxItem) => void sent.push(i), now });
  const said = () => sent.splice(0).map((i) => `${i.action} ${i.emoji} ${i.messageId}`);
  return { f, opts, said };
}

test("a question behind someone else's request gets ⏳, then 👀 when its turn comes; reactions stay on", async () => {
  const { opts, said } = setup();
  assert.deepEqual(await noteAsk("c", { messageId: "first", sender: "gm:a" }, false, opts(0)), { waiting: false });
  assert.deepEqual(await noteAsk("c", { messageId: "second", sender: "gm:b" }, false, opts(60_000)), { waiting: true });
  assert.deepEqual(said(), ["add 👀 first", "add ⏳ second"]);

  await settleAsks("c", ["gm:a"], { "gm:b": 1 }, opts(90_000));
  assert.deepEqual(said(), ["switch 👀 second"], "👀 stays on the answered message");

  await settleAsks("c", ["gm:b"], {}, opts(120_000));
  assert.deepEqual(said(), []);
  assert.deepEqual(await listAsks("c", opts().r), []);
});

test("a retried webhook reacts once", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "m1", sender: "gm:a" }, false, opts());
  await noteAsk("c", { messageId: "m1", sender: "gm:a" }, false, opts());
  assert.deepEqual(said(), ["add 👀 m1"]);
});

test("a sender's later message still queued stays tracked", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "a1", sender: "gm:a" }, false, opts(0));
  await noteAsk("c", { messageId: "b1", sender: "gm:b" }, false, opts(1));
  await noteAsk("c", { messageId: "a2", sender: "gm:a" }, false, opts(2));
  said();
  await settleAsks("c", ["gm:a"], { "gm:b": 1, "gm:a": 1 }, opts(3));
  assert.deepEqual(said(), ["switch 👀 b1"]);
  assert.deepEqual((await listAsks("c", opts().r)).map((a) => `${a.messageId} ${a.emoji}`), ["b1 👀", "a2 ⏳"]);
});

test("an ask whose turn never settled stops counting after an hour", async () => {
  const { opts } = setup();
  await noteAsk("c", { messageId: "old", sender: "gm:a" }, false, opts(0));
  assert.deepEqual(await noteAsk("c", { messageId: "new", sender: "gm:b" }, false, opts(LIVE_MS + 1)), { waiting: false });
  await settleAsks("c", ["gm:b"], {}, opts(LIVE_MS + 2));
  assert.deepEqual(await listAsks("c", opts().r), []);
});

test("an ask still ⏳ when its turn settles ends on 👀", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "w", sender: "gm:a" }, true, opts(0));
  said();
  await settleAsks("c", ["gm:a"], {}, opts(1));
  assert.deepEqual(said(), ["switch 👀 w"]);
});

test("react: the bot's emoji replaces 👀 and is what the message ends on", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "m", sender: "gm:a" }, false, opts(0));
  said();
  assert.equal(((await chooseReaction("c", "gm:a", "😂", opts(1))) as { messageId: string }).messageId, "m");
  assert.deepEqual(said(), ["switch 😂 m"]);
  await settleAsks("c", ["gm:a"], {}, opts(2));
  assert.deepEqual(said(), []);
  // Nobody's mention behind the turn: nothing to react to.
  assert.equal(await chooseReaction("c", "gm:other", "👍", opts(3)), undefined);
});

test("isOneEmoji takes one emoji, flags and ZWJ sequences included, and nothing else", () => {
  for (const ok of ["😂", "👍🏽", "🇺🇸", "❤️", "🧑‍🍳", "🫡"]) assert.ok(isOneEmoji(ok), ok);
  for (const bad of ["", "ok", "😂😂", "a😂", "1"]) assert.ok(!isOneEmoji(bad), bad);
});

test("react: with two requests open from the same person it reacts to neither", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "first", sender: "gm:p" }, false, opts(0));
  await noteAsk("c", { messageId: "second", sender: "gm:p" }, false, opts(1));
  said();
  assert.equal(await chooseReaction("c", "gm:p", "😂", opts(2)), "several");
  assert.deepEqual(said(), []);
});

test("a turn that knows its message reacts on it, even when the same person has another waiting", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "m1", sender: "gm:a" }, false, opts(0));
  await noteAsk("c", { messageId: "m2", sender: "gm:a" }, false, opts(1000));
  said();
  assert.equal(await chooseReaction("c", "gm:a", "😂", opts(2000)), "several");
  await chooseReaction("c", "gm:a", "😂", { ...opts(2000), messageId: "m2" });
  assert.deepEqual(said(), ["switch 😂 m2"]);
});
