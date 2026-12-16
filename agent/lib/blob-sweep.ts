// Deletes pictures the bot posted (make_meme, imagemagick: bot-media/ in the
// Blob store) once they're past KEEP_MEDIA_MS. Run by schedules/media-cleanup.ts.
// It used to run before every post, reading only the first page of the list.

import { del, list } from "@vercel/blob";

export const MEDIA_PREFIX = "bot-media/";
/** The chat already has the picture; the stored copy only backs its link (valid an hour). */
export const KEEP_MEDIA_MS = 24 * 3600_000;
const DELETE_BATCH = 1000;

type Listed = { blobs: { url: string; pathname: string; uploadedAt: Date }[]; cursor?: string; hasMore: boolean };
export type SweepIo = {
  list: (opts: { prefix: string; cursor?: string; limit: number }) => Promise<Listed>;
  del: (urls: string[]) => Promise<void>;
};
const blobIo: SweepIo = { list: (opts) => list(opts), del: (urls) => del(urls) };

/** Delete media older than `keepMs`, every page. Safe to rerun: a blob already gone is just not listed. */
export async function sweepExpired(now = Date.now(), io: SweepIo = blobIo, keepMs = KEEP_MEDIA_MS): Promise<{ scanned: number; deleted: number }> {
  let cursor: string | undefined;
  let scanned = 0;
  const expired: string[] = [];
  do {
    const page = await io.list({ prefix: MEDIA_PREFIX, cursor, limit: 1000 });
    scanned += page.blobs.length;
    for (const b of page.blobs) {
      // The prefix filter is the store's; check again so nothing else (the notes document) can match.
      if (b.pathname.startsWith(MEDIA_PREFIX) && now - new Date(b.uploadedAt).getTime() > keepMs) expired.push(b.url);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < expired.length; i += DELETE_BATCH) await io.del(expired.slice(i, i + DELETE_BATCH));
  return { scanned, deleted: expired.length };
}
