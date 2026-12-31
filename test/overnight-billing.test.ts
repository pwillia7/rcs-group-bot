// An overnight round never pays for Claude unless the owner allowed it.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

process.env.QWEN_BASE_URL = "http://pc.test";
process.env.AI_GATEWAY_API_KEY = "x";
process.env.KV_REST_API_URL = "http://redis.test";
process.env.KV_REST_API_TOKEN = "t";
const asked: string[] = [];
globalThis.fetch = (async (to: string | URL | Request, init?: RequestInit) => {
  const url = String(to instanceof Request ? to.url : to);
  if (url.startsWith("http://redis.test")) {
    const body = JSON.parse(String(init?.body)) as unknown[];
    return Response.json(Array.isArray(body[0]) ? body.map(() => ({ result: null })) : { result: null });
  }
  asked.push(new URL(url).host);
  throw new TypeError("fetch failed");
}) as typeof fetch;
const { pickBackend, qwenModel } = await import("../agent/lib/models");

const call = (request: string) =>
  qwenModel({ request, conv: "c" }).doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }).then(() => undefined, () => undefined);
beforeEach(() => {
  asked.length = 0;
  delete process.env.OVERNIGHT;
});
const onlyPc = () => asked.length > 0 && asked.every((h) => h === "pc.test");

test("a round whose Qwen fails doesn't go to Claude; a person's message does", async () => {
  await call("overnight:ab:1");
  assert.ok(onlyPc(), asked.join());
  await call("1234");
  assert.ok(!onlyPc(), "falls back for people");
});

test("a round starts on Qwen even when it's down, unless Claude is allowed", async () => {
  assert.equal(await pickBackend({ request: "overnight:ab:1" }), "qwen");
  assert.equal(await pickBackend({ request: "1234" }), "claude");
  process.env.OVERNIGHT = "on";
  assert.equal(await pickBackend({ request: "overnight:ab:1" }), "claude");
  asked.length = 0;
  await call("overnight:ab:1");
  assert.ok(!onlyPc(), "allowed");
});
