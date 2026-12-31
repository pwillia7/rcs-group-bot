import assert from "node:assert/strict";
import { test } from "node:test";

import { besideAddress, conversationFrom } from "../agent/lib/conversation";

test("a session beside the group's posts to the same chat", () => {
  const beside = besideAddress("42", "daily-quote");
  assert.notEqual(beside, "42");
  for (const token of ["42", "gmessages:42", beside, `gmessages:${beside}`]) assert.equal(conversationFrom(token), "42");
  assert.equal(conversationFrom(undefined), "");
});
