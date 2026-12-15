import { NextResponse, type NextRequest } from "next/server";

import { COOKIE, cookieValid } from "@/lib/site-auth";

// Everything needs the passcode except the sign-in page, the bot's
// /api/revalidate (it has its own secret) and Next's static files.
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith("/signin")) return NextResponse.next();
  if (cookieValid(request.cookies.get(COOKIE)?.value)) return NextResponse.next();
  const url = new URL("/signin", request.url);
  const { pathname, search } = request.nextUrl;
  if (pathname !== "/") url.searchParams.set("next", pathname + search);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!api/revalidate|_next/static|icon.svg|favicon.ico|robots.txt).*)"],
};
