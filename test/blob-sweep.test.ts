import assert from "node:assert/strict";
import { test } from "node:test";

import { KEEP_MEDIA_MS, sweepExpired } from "../agent/lib/blob-sweep";

const DAY = 24 * 3600_000;

test("sweepExpired: reads every page and deletes only media past a day", async () => {
  const now = 100 * DAY;
  const blob = (name: string, ageMs: number) => ({ url: `https://x/${name}`, pathname: name, uploadedAt: new Date(now - ageMs) });
  const pages = [
    { blobs: [blob("bot-media/a.png", 2 * DAY), blob("bot-media/b.png", DAY / 2)], cursor: "c1", hasMore: true },
    { blobs: [blob("bot-media/c.jpg", DAY + 1), blob("bot-media/d.mp4", KEEP_MEDIA_MS - 1000)], cursor: "c2", hasMore: true },
    // a store that returns something outside the prefix must not lose it
    { blobs: [blob("notes/group.md", 30 * DAY), blob("bot-media/e.jpg", 10 * DAY)], hasMore: false },
  ];
  const seen: (string | undefined)[] = [];
  const deleted: string[][] = [];
  const r = await sweepExpired(now, {
    list: async ({ cursor }) => (seen.push(cursor), pages[seen.length - 1]),
    del: async (urls) => void deleted.push(urls),
  });
  assert.deepEqual(seen, [undefined, "c1", "c2"]);
  assert.deepEqual(deleted, [["https://x/bot-media/a.png", "https://x/bot-media/c.jpg", "https://x/bot-media/e.jpg"]]);
  assert.deepEqual(r, { scanned: 6, deleted: 3 });
});

test("sweepExpired: nothing old, no delete call; deletes in batches of 1000", async () => {
  const now = 100 * DAY;
  let dels = 0;
  await sweepExpired(now, { list: async () => ({ blobs: [], hasMore: false }), del: async () => void dels++ });
  assert.equal(dels, 0);
  const many = Array.from({ length: 2500 }, (_, i) => ({ url: `u${i}`, pathname: `bot-media/${i}`, uploadedAt: new Date(0) }));
  const sizes: number[] = [];
  await sweepExpired(now, { list: async () => ({ blobs: many, hasMore: false }), del: async (u) => void sizes.push(u.length) });
  assert.deepEqual(sizes, [1000, 1000, 500]);
});
