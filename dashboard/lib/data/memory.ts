// The bot's long-term notes: the eve file-memory document it keeps per chat
// (agent/memory/group.ts in the bot repo), stored in its private Blob store
// under eve/memory/file/<scope>/MEMORY.md. The bot doesn't announce edits, so
// this refreshes on a timer: at most once every 10 minutes.

import { get, list } from "@vercel/blob";
import { cacheLife, cacheTag } from "next/cache";

import { botBlobToken } from "./clients";
import { TAGS } from "./tags";

export type Note = { n: number; text: string };
export type Notes = { notes: Note[]; updatedAt: number; chars: number };

/** eve's format: a "<!-- eve-memory-file-v1 … -->" header, then one "N: text" line per note. */
function parse(text: string): Note[] {
  const notes: Note[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("<!--") || !line.trim()) continue;
    const m = /^(\d+):\s?(.*)$/.exec(line);
    if (m) notes.push({ n: Number(m[1]), text: m[2] });
    else if (notes.length) notes[notes.length - 1].text += `\n${line}`;
    else notes.push({ n: 0, text: line });
  }
  return notes;
}

export async function readNotes(): Promise<Notes | null> {
  "use cache: remote";
  cacheTag(TAGS.memory);
  cacheLife({ stale: 60, revalidate: 600, expire: 3600 });
  const token = botBlobToken();
  const { blobs } = await list({ prefix: "eve/memory/file/", token, limit: 50 });
  // One document per chat; the group's is the one the bot keeps editing.
  const doc = blobs.filter((b) => b.pathname.endsWith("/MEMORY.md")).sort((a, b) => +new Date(b.uploadedAt) - +new Date(a.uploadedAt))[0];
  if (!doc) return null;
  const res = await get(doc.pathname, { access: "private", token });
  if (!res?.stream) return null;
  const text = await new Response(res.stream).text();
  return { notes: parse(text), updatedAt: +new Date(doc.uploadedAt), chars: text.length };
}
