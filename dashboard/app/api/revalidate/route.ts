import { timingSafeEqual } from "node:crypto";

import { revalidateTag } from "next/cache";

import { ALL_TAGS } from "@/lib/data/tags";

// The bot calls this after it changes something the dashboard shows:
// POST with "Authorization: Bearer <DASHBOARD_REVALIDATE_SECRET>" and a JSON
// body {"tags": ["journal", ...]} (lib/data/tags.ts; agent/lib/dashboard.ts).
export async function POST(request: Request) {
  const secret = process.env.DASHBOARD_REVALIDATE_SECRET ?? "";
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (secret.length < 16 || a.length !== b.length || !timingSafeEqual(a, b)) return new Response("Not found", { status: 404 });

  const body = (await request.json().catch(() => null)) as { tags?: unknown } | null;
  const asked = Array.isArray(body?.tags) ? body.tags.filter((t): t is string => typeof t === "string") : [];
  const tags = asked.filter((t) => ALL_TAGS.includes(t));
  if (!tags.length) return Response.json({ error: "no known tags", known: ALL_TAGS }, { status: 400 });
  // expire 0: the next visit renders fresh instead of getting the old data once more.
  for (const tag of tags) revalidateTag(tag, { expire: 0 });
  return Response.json({ revalidated: tags });
}
