// Posts a picture the bot made (make_meme, imagemagick) to the chat: stores it
// in the project's Blob store and gives the connector a link to it. A private
// store gets a presigned link that works for an hour; a public store a plain
// one. Files older than a day are deleted on the next post.

import { randomUUID } from "node:crypto";

import { del, issueSignedToken, list, presignUrl, put } from "@vercel/blob";

import { replyEmoji } from "./models";
import { pushOutbox } from "./redis";

const PREFIX = "bot-media/";
const KEEP_MS = 24 * 3600_000;

async function cleanup(): Promise<void> {
  try {
    const { blobs } = await list({ prefix: PREFIX });
    const old = blobs.filter((b) => Date.now() - new Date(b.uploadedAt).getTime() > KEEP_MS);
    if (old.length) await del(old.map((b) => b.url));
  } catch (error) {
    console.warn("[post-picture] cleanup failed", error);
  }
}

async function store(bytes: Uint8Array, mimeType: string, ext: string): Promise<string> {
  const pathname = `${PREFIX}${randomUUID()}.${ext}`;
  try {
    const blob = await put(pathname, Buffer.from(bytes), { access: "private", contentType: mimeType });
    const validUntil = Date.now() + 3600_000;
    const token = await issueSignedToken({ pathname: blob.pathname, operations: ["get"], validUntil });
    const { presignedUrl } = await presignUrl(token, { operation: "get", pathname: blob.pathname, access: "private", validUntil });
    return presignedUrl;
  } catch {
    // A public store refuses private files.
    const blob = await put(pathname, Buffer.from(bytes), { access: "public", contentType: mimeType });
    return blob.url;
  }
}

export async function postPicture(opts: { conv: string; bytes: Uint8Array; mimeType: string; ext: string; caption?: string }): Promise<void> {
  await cleanup();
  const url = await store(opts.bytes, opts.mimeType, opts.ext);
  const emoji = await replyEmoji();
  await pushOutbox({ id: `picture:${randomUUID()}`, conversationId: opts.conv, mediaUrl: url, text: opts.caption ? `${emoji} ${opts.caption}` : emoji });
}
