// What the bot is made of: dashboard/manifest.json, which the bot's production
// build uploads to its private Blob store (scripts/dashboard-manifest.mjs in
// the bot repo) and then expires TAGS.manifest. Read through the bot's Blob token.

import { get } from "@vercel/blob";
import { cacheLife, cacheTag } from "next/cache";

import { botBlobToken } from "./clients";
import { TAGS } from "./tags";

export type Commit = { sha: string; at: string; subject: string; body: string };
export type Manifest = {
  builtAt: number;
  commit: { sha: string; message: string };
  instructions: { path: string; content: string }[];
  tools: { name: string; description: string; ours: boolean }[];
  skills: { name: string; description: string; body: string }[];
  schedules: { name: string; cron: string; timezone: string }[];
  subagents: { name: string; description: string }[];
  changelog: Commit[];
};

export async function readManifest(): Promise<Manifest | null> {
  "use cache: remote";
  cacheTag(TAGS.manifest);
  cacheLife("max");
  const res = await get("dashboard/manifest.json", { access: "private", token: botBlobToken() });
  if (!res?.stream) return null;
  return (await new Response(res.stream).json()) as Manifest;
}
