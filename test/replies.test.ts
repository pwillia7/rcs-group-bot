import assert from "node:assert/strict";
import { test } from "node:test";

import { repliedNote, replyMedia, replyText, type ReplyRef } from "../agent/lib/replies";

const ref = (r: Partial<ReplyRef> = {}): ReplyRef => ({ messageId: "10", found: true, sender: "Sam", timestamp: Date.UTC(2026, 11, 22, 19, 5), ...r });

test("the chat line quotes the message and says who wrote it", () => {
  assert.equal(replyText(ref({ text: "the moon\nis hollow" }), "America/Chicago"), ' (replying to Sam, Dec 22, 1:05 PM: "the moon is hollow")');
  assert.match(replyText(ref({ fromBot: true, attachments: ["video/mp4"] }), "America/Chicago"), /replying to you, .*: \[a video\]\)/);
  assert.match(replyText(ref({ sender: "Pat (owner)", text: "x" }), "America/Chicago"), /replying to Pat,/);
  assert.equal(replyText(undefined, "America/Chicago"), "");
});

test("its photos and frame sheets are read, GIFs and other files aren't", () => {
  const r = ref({ attachments: ["image/gif", "image/jpeg", "video/mp4", "audio/mp3"], mediaKeys: ["a", "b", "c", "d"] });
  assert.deepEqual(replyMedia(r), ["b", "c"]);
  assert.deepEqual(replyMedia(undefined), []);
});

test("the note says what \"this\" is, or that it's gone", () => {
  const photo = ref({ attachments: ["image/jpeg"], mediaKeys: ["k"] });
  assert.match(repliedNote(photo, 1), /first attached picture is from it/);
  assert.match(repliedNote(photo, 0), /you don't have.*send it again/);
  assert.match(repliedNote(ref({ text: "hi" }), 0), /mean that message/);
  assert.match(repliedNote(ref({ found: false }), 0), /can't see.*ask/);
  assert.equal(repliedNote(undefined, 0), "");
});
