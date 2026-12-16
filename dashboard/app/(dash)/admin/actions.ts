"use server";

import { updateTag } from "next/cache";
import { cookies } from "next/headers";

import { PREFIX, writeRedis } from "@/lib/data/clients";
import { TAGS } from "@/lib/data/tags";
import { ADMIN_COOKIE, adminPasscodeMatches, adminToken, isAdmin } from "@/lib/site-auth";

export type Result = { ok?: string; error?: string };

export async function adminSignIn(_: Result, form: FormData): Promise<Result> {
  const given = String(form.get("passcode") ?? "");
  if (!adminPasscodeMatches(given)) {
    // Never the value: only enough to tell autofill or a typo from a missing setting.
    console.warn(`[admin] sign-in refused (given ${given.trim().length} chars, configured ${process.env.ADMIN_PASSCODE?.length ?? 0})`);
    await new Promise((r) => setTimeout(r, 1500));
    return { error: "That's not the admin passcode." };
  }
  (await cookies()).set(ADMIN_COOKIE, adminToken(), { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 30 * 24 * 3600 });
  return { ok: "Signed in." };
}

export async function adminSignOut(): Promise<void> {
  (await cookies()).delete({ name: ADMIN_COOKIE, path: "/" });
}

async function guard(): Promise<string | null> {
  return (await isAdmin()) ? null : "Sign in as admin first.";
}

/** The same switch as the chat's mode command (agent/lib/models.ts setModelMode). */
export async function setMode(_: Result, form: FormData): Promise<Result> {
  const denied = await guard();
  if (denied) return { error: denied };
  const mode = String(form.get("mode"));
  if (!["auto", "qwen", "claude"].includes(mode)) return { error: "Unknown mode." };
  await writeRedis().set(`${PREFIX}:model-mode`, mode);
  updateTag(TAGS.status);
  return { ok: `Model set to ${mode}.` };
}

export async function clearStandIn(_: Result): Promise<Result> {
  const denied = await guard();
  if (denied) return { error: denied };
  await writeRedis().del(`${PREFIX}:qwen-slow`, `${PREFIX}:qwen-down`);
  updateTag(TAGS.status);
  return { ok: "Cleared: the next message tries Qwen again." };
}
