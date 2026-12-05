import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { afterLoginPath, hasSessionCookieName, loginPath } from "@/lib/callbackUrl";

/** Task 20 (PCA-17): public sign-in pages a signed-in user has no reason to see. */
const AUTH_PAGES = new Set(["/login", "/signup"]);

/**
 * Route protection for Team C's authenticated pages.
 *
 * Named `proxy.ts`, not `middleware.ts` — this Next.js version (16)
 * deprecated and renamed the `middleware.js` file convention to `proxy.js`;
 * the behavior is otherwise identical. See:
 * node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/proxy.md
 *
 * Protects /dashboard and /workspace/* per the Phase 4 spec. Everything
 * else (/, /login, /signup, /api/auth/*) stays public — enforced by the
 * matcher below, not by logic inside the function. (Task 20: /login and
 * /signup are matched too, but only to send an already signed-in user on;
 * they remain public for everyone else.)
 */
export default auth((req) => {
  const isLoggedIn = !!req.auth;

  // Task 20 (PCA-17): a signed-in user opening /login or /signup goes straight on — to the validated
  // callbackUrl if one is given (lib/callbackUrl.ts), otherwise the dashboard. Signed-out users see these
  // pages exactly as before.
  if (AUTH_PAGES.has(req.nextUrl.pathname)) {
    if (!isLoggedIn) return NextResponse.next();
    const target = afterLoginPath(req.nextUrl.searchParams.get("callbackUrl"));
    return NextResponse.redirect(new URL(target, req.nextUrl.origin));
  }

  if (!isLoggedIn) {
    // Task 17: return the user to this page after signing in (validated in-app path only, see
    // lib/callbackUrl.ts), and say "your session expired" when the browser still carries a session
    // cookie that is no longer valid (expired or revoked) — as opposed to never having signed in.
    // Only cookie NAMES are inspected.
    const sessionExpired = hasSessionCookieName(req.cookies.getAll().map((cookie) => cookie.name));
    const target = loginPath({ sessionExpired, callbackPath: `${req.nextUrl.pathname}${req.nextUrl.search}` });
    return NextResponse.redirect(new URL(target, req.nextUrl.origin));
  }

  return NextResponse.next();
});

export const config = {
  matcher: ["/dashboard/:path*", "/workspace/:path*", "/login", "/signup"],
};
