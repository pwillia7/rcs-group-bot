import assert from "node:assert/strict";
import { test } from "node:test";

import { dropOldPictures, routeWithoutChecks } from "../agent/lib/models";

test("routing: explicit modes win over everything", () => {
  assert.equal(routeWithoutChecks({ mode: "qwen", slow: true, down: true })?.backend, "qwen");
  assert.equal(routeWithoutChecks({ mode: "claude", slow: false, down: false })?.backend, "claude");
});

test("routing: auto skips Qwen after a missed deadline or a recent failed health check", () => {
  assert.deepEqual(routeWithoutChecks({ mode: "auto", slow: true, down: false }), { backend: "claude", why: "qwen-slow flag: missed deadline" });
  assert.match(routeWithoutChecks({ mode: "auto", slow: false, down: true })!.why, /qwen down/);
  assert.equal(routeWithoutChecks({ mode: "auto", slow: false, down: false }), null, "otherwise ask the PC");
});

test("dropOldPictures: only this turn's message keeps its pictures", () => {
  const pic = { type: "file" as const, data: "x", mediaType: "image/jpeg" };
  const prompt = [
    { role: "system" as const, content: "sys" },
    { role: "user" as const, content: [{ type: "text" as const, text: "old" }, pic] },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] },
    { role: "user" as const, content: [{ type: "text" as const, text: "new" }, pic] },
  ] as unknown as Parameters<typeof dropOldPictures>[0];
  const out = dropOldPictures(prompt) as unknown as { content: { type: string; text?: string }[] }[];
  assert.deepEqual(out[1].content, [{ type: "text", text: "old" }, { type: "text", text: "[photo, no longer attached]" }]);
  assert.equal(out[3].content[1].type, "file");
});
