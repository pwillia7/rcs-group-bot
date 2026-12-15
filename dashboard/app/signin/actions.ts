"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { COOKIE, passcodeMatches, safeNext, token } from "@/lib/site-auth";

export async function signIn(_: { error?: string }, form: FormData): Promise<{ error?: string }> {
  if (!passcodeMatches(String(form.get("passcode") ?? ""))) {
    await new Promise((r) => setTimeout(r, 1500)); // slows guessing
    return { error: "That's not the passcode." };
  }
  (await cookies()).set(COOKIE, token(), { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 180 * 24 * 3600 });
  redirect(safeNext(form.get("next")));
}

export async function signOut(): Promise<void> {
  (await cookies()).delete({ name: COOKIE, path: "/" });
  redirect("/signin");
}
