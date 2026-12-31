import assert from "node:assert/strict";
import { test } from "node:test";

import { askStarted, chooseReaction, DONE, dropAsks, LIVE_MS, listAsks, LOST, noteAsk, PAUSED, settleAsk } from "../agent/lib/asks";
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

test("a message with nothing ahead gets 👀; a retried webhook reacts once", async () => {
  const { opts, said } = setup();
  assert.deepEqual(await noteAsk("c", { messageId: "m1", sender: "gm:a" }, false, opts()), { waiting: false });
  assert.deepEqual(await noteAsk("c", { messageId: "m1", sender: "gm:a" }, false, opts()), { waiting: false });
  assert.deepEqual(said(), ["add 👀 m1"]);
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

test("react: a turn that knows its message reacts to that one, and leaves the person's waiting request alone", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "joke", sender: "gm:p" }, false, opts(0));
  await noteAsk("c", { messageId: "picture", sender: "gm:p" }, false, opts(1));
  said();
  await chooseReaction("c", "gm:p", "😂", { ...opts(2), messageId: "joke" });
  assert.deepEqual(said(), ["switch 😂 joke"]);
});

test("⏳ while it waits, 👀 when its turn starts, ✅ when it's done", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "first", sender: "gm:a" }, true, opts(0));
  await noteAsk("c", { messageId: "second", sender: "gm:b" }, false, opts(60_000));
  assert.deepEqual(said(), ["add ⏳ first", "add ⏳ second"]);
  await askStarted("c", "first", opts(80_000));
  assert.deepEqual(said(), ["switch 👀 first"]);
  assert.equal(await settleAsk("c", "first", DONE, opts(800_000)), 1);
  assert.deepEqual(said(), ["switch ✅ first"], "the other still waits");
  await askStarted("c", "second", opts(801_000));
  await settleAsk("c", "second", DONE, opts(830_000));
  assert.deepEqual(said(), ["switch 👀 second", "switch ✅ second"]);
  assert.deepEqual(await listAsks("c", opts().r), []);
});

test("two requests from one person: only the finished one gets ✅, also when the other isn't in eve's queue yet", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "a1", sender: "gm:a" }, false, opts(0));
  await askStarted("c", "a1", opts(1));
  await noteAsk("c", { messageId: "a2", sender: "gm:a" }, false, opts(2));
  said();
  await settleAsk("c", "a1", DONE, opts(3));
  assert.deepEqual(said(), ["switch ✅ a1"]);
  assert.deepEqual((await listAsks("c", opts().r)).map((a) => `${a.messageId} ${a.emoji}`), ["a2 ⏳"]);
});

test("a turn that answers nobody's message, or settles twice, marks nothing", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "m", sender: "gm:a" }, false, opts(0));
  said();
  assert.equal(await settleAsk("c", undefined, DONE, opts(1)), 0);
  assert.deepEqual(said(), []);
  await settleAsk("c", "m", LOST, opts(2));
  await settleAsk("c", "m", DONE, opts(3));
  assert.deepEqual(said(), ["switch ❌ m"]);
});

test("one that waited for hours still gets 👀 and ✅, but doesn't make new ones wait meanwhile", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "old", sender: "gm:a" }, true, opts(0));
  assert.deepEqual(await noteAsk("c", { messageId: "new", sender: "gm:b" }, false, opts(LIVE_MS + 1)), { waiting: false });
  await settleAsk("c", "new", DONE, opts(LIVE_MS + 2));
  said();
  await askStarted("c", "old", opts(3 * LIVE_MS));
  await settleAsk("c", "old", DONE, opts(3 * LIVE_MS + 2));
  assert.deepEqual(said(), ["switch 👀 old", "switch ✅ old"]);
  await noteAsk("c", { messageId: "lost", sender: "gm:a" }, false, opts(0));
  await settleAsk("c", undefined, DONE, opts(13 * LIVE_MS));
  assert.deepEqual(await listAsks("c", opts().r), [], "one whose turn never ended is forgotten after 12 hours");
});

test("react: the bot's emoji stays only when it was the whole answer; a limit or a break shows anyway", async () => {
  const { opts, said } = setup();
  const end = async (id: string, emoji: string, onlyReacted: boolean) => {
    await noteAsk("c", { messageId: id, sender: "gm:a" }, false, opts(0));
    await chooseReaction("c", "gm:a", "😂", { ...opts(1), messageId: id });
    said();
    await settleAsk("c", id, emoji, { ...opts(2), onlyReacted });
    return said();
  };
  assert.deepEqual(await end("joke", DONE, true), []);
  assert.deepEqual(await end("answer", DONE, false), ["switch ✅ answer"]);
  assert.deepEqual(await end("long", PAUSED, false), ["switch ⏸️ long"]);
  assert.deepEqual(await end("broke", LOST, true), ["switch ❌ broke"]);
  assert.equal(await chooseReaction("c", "gm:other", "👍", opts(4)), undefined);
});

test("/new marks everything still open ❌", async () => {
  const { opts, said } = setup();
  await noteAsk("c", { messageId: "m1", sender: "gm:a" }, false, opts(0));
  await noteAsk("c", { messageId: "m2", sender: "gm:b" }, false, opts(1));
  said();
  await dropAsks("c", opts());
  assert.deepEqual(said(), ["switch ❌ m1", "switch ❌ m2"]);
  assert.equal(await settleAsk("c", "m1", DONE, opts(2)), 0);
});
