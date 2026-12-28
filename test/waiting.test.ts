import assert from "node:assert/strict";
import { test } from "node:test";

import { dropNoReplyText, isNoReplyText } from "../agent/lib/models";
import { hideWaiting, requestAttributes, requestIssuer, requestOf, WAITING_TEXT } from "../agent/lib/waiting";

// The queue tests run eve's own input queue, so an eve upgrade that changes how it joins messages fails here.
const { SessionInputQueue } = await import(new URL("../node_modules/eve/dist/src/execution/session/input-queue.js", import.meta.url).href);

const message = (sender: string, request: string, text: string) => ({
  auth: { authenticator: "gm-connector", issuer: requestIssuer(request), principalType: "user", principalId: `gm:${sender}`, attributes: requestAttributes(request, 1) },
  payloads: [{ message: text }],
});
/** Every turn eve would run for these deliveries, as the texts in it. */
function turns(...deliveries: ReturnType<typeof message>[]): string[][] {
  const q = new SessionInputQueue([]);
  for (const d of deliveries) q.enqueueDelivery(d);
  const out: string[][] = [];
  for (let t = q.takeNext(); t; t = q.takeNext()) out.push(t.delivery.payloads.map((p: { message: string }) => p.message));
  return out;
}

test("two waiting requests from one person run as two turns", () => {
  assert.deepEqual(turns(message("a", "m1", "make a meme"), message("a", "m2", "who won last night")), [["make a meme"], ["who won last night"]]);
});

test("a follow-up joins its own waiting request, not the person's other one", () => {
  assert.deepEqual(turns(message("a", "m1", "make a meme"), message("a", "m2", "make a list"), message("a", "m2", "of movies")), [["make a meme"], ["make a list", "of movies"]]);
});

test("read_history hides requests sent after the one being answered, and nothing else", () => {
  const history = [
    { ts: 1, text: "Bot make a meme" },
    { ts: 10, text: "Bot recap today" },
    { ts: 11, text: "lol the bot is so slow" },
    { ts: 12, text: "Bot redo the meme" },
    { ts: 13, text: "🤖 bot here, a caption" },
  ];
  const { sentAt } = requestOf({ session: { auth: { current: { attributes: requestAttributes("m", 10) } } } });
  assert.deepEqual(hideWaiting(history, sentAt).map((m) => m.text), history.map((m) => (m.ts === 12 ? WAITING_TEXT : m.text)));
  assert.deepEqual(hideWaiting(history, requestOf({ session: { auth: { current: null } } }).sentAt), history, "a scheduled post hides nothing");
});

test("only the tool's name counts as no_reply text, and it isn't shown back to the model", () => {
  for (const t of ["no_reply", "`no_reply`", " No_Reply. ", "no-reply", "no_reply()"]) assert.ok(isNoReplyText(t), t);
  for (const t of ["No reply.", "no", "", "I called no_reply on purpose"]) assert.ok(!isNoReplyText(t), t);
  const user = { role: "user" as const, content: [{ type: "text" as const, text: "hi" }] };
  assert.deepEqual(dropNoReplyText([user, { role: "assistant", content: [{ type: "text", text: "no_reply" }] }]), [user]);
});
