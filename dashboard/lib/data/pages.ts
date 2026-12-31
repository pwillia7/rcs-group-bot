// Every page the bot made, from the index it keeps in Redis. Cached under
// TAGS.docs, which the bot expires when it makes or changes one.

import { cacheLife, cacheTag } from "next/cache";

import { livePages, type BotPage } from "../pages";
import { CONVERSATION, PREFIX, readRedis } from "./clients";
import { TAGS } from "./tags";

export async function readPages(): Promise<BotPage[]> {
  "use cache: remote";
  cacheTag(TAGS.docs);
  cacheLife({ stale: 60, revalidate: 3600, expire: 86_400 });
  const raw = (await readRedis().hgetall<Record<string, BotPage | string>>(`${PREFIX}:doc-index:${CONVERSATION}`)) ?? {};
  return livePages(
    Object.values(raw).map((v) => (typeof v === "string" ? (JSON.parse(v) as BotPage) : v)),
    Date.now(),
  );
}
