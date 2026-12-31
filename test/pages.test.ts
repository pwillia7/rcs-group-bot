import assert from "node:assert/strict";
import { test } from "node:test";

import { livePages, type BotPage } from "../dashboard/lib/pages";

const DAY = 24 * 3600_000;
const page = (id: string, updatedAt: number, over: Partial<BotPage> = {}): BotPage => ({ id, title: id, url: `https://bot.example.com/doc/${id}`, createdAt: 0, updatedAt, ...over });

test("pages: last changed first, without the ones that expired or have no web address", () => {
  const now = 400 * DAY;
  const all = [page("old", 390 * DAY), page("new", 399 * DAY), page("expired", 30 * DAY), page("odd", now, { url: "javascript:alert(1)" })];
  assert.deepEqual(livePages(all, now).map((p) => p.id), ["new", "old"]);
});
