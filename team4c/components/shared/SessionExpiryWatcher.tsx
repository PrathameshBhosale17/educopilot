"use client";

import { useEffect } from "react";
import { useSession } from "next-auth/react";

import { confirmSessionExpired, installSessionExpiryFetchObserver } from "@/lib/sessionExpiry";

/**
 * Task 17 — mounted once in the protected (dashboard) layout only, so the public login/signup pages are
 * never watched (no redirect loop is possible from them).
 *
 * Two signals start the single recovery flow in lib/sessionExpiry.ts:
 *   1. a protected API request answers the session contract (401 {"error":"Unauthorized."});
 *   2. Auth.js's own session state becomes "unauthenticated" (SessionProvider re-checks the session when
 *      the window regains focus). Auth.js also reports that when its session request merely FAILED
 *      (e.g. offline), so this is only a suspicion: `confirmSessionExpired()` asks a protected API and
 *      recovers only if it answers the session contract. An intentional logout is excluded by
 *      lib/sessionExpiry.ts itself.
 */
export function SessionExpiryWatcher() {
  const { status } = useSession();

  useEffect(() => installSessionExpiryFetchObserver(), []);

  useEffect(() => {
    if (status === "unauthenticated") {
      void confirmSessionExpired();
    }
  }, [status]);

  return null;
}
