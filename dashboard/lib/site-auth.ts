// The whole site takes the group's passcode (DASHBOARD_PASSCODE): it shows the
// group's chat journal, links and the bot's memory. Signing in sets an HttpOnly cookie derived from the passcode,
// so changing the passcode signs everyone out. proxy.ts checks it on every
// request; pages and routes check again with signedIn().

import { createHmac, timingSafeEqual } from "node:crypto";

import { cookies } from "next/headers";

export const COOKIE = "dashboard";
const passcode = () => process.env.DASHBOARD_PASSCODE ?? "";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The cookie value for the current passcode. */
export function token(): string {
  return createHmac("sha256", passcode()).update("gallery-site-v1").digest("hex");
}

export function passcodeMatches(given: string): boolean {
  return passcode().length >= 4 && same(given.trim(), passcode());
}

/** For proxy.ts, which has the cookie from the request. */
export function cookieValid(value: string | undefined): boolean {
  return passcode().length >= 4 && same(value ?? "", token());
}

export async function signedIn(): Promise<boolean> {
  // Read the cookie first, always: it's what makes pages and routes render per
  // request (an early return made the build prerender them signed out).
  const got = (await cookies()).get(COOKIE)?.value;
  return cookieValid(got);
}

/** Where to go after signing in: a path on this site only. */
export function safeNext(next: unknown): string {
  const s = typeof next === "string" ? next : "";
  return s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/signin") ? s : "/";
}

// Admin controls (/admin) take a second passcode, ADMIN_PASSCODE: the group
// passcode lets friends look, this one lets you change how the bot runs.
// Unset = no admin at all.
export const ADMIN_COOKIE = "dashboard-admin";
const adminPasscode = () => process.env.ADMIN_PASSCODE ?? "";

export function adminToken(): string {
  return createHmac("sha256", adminPasscode()).update("gallery-admin-v1").digest("hex");
}

export function adminPasscodeMatches(given: string): boolean {
  return adminPasscode().length >= 8 && same(given.trim(), adminPasscode());
}

export async function isAdmin(): Promise<boolean> {
  const got = (await cookies()).get(ADMIN_COOKIE)?.value;
  return (await signedIn()) && adminPasscode().length >= 8 && same(got ?? "", adminToken());
}

export const adminConfigured = () => adminPasscode().length >= 8;
