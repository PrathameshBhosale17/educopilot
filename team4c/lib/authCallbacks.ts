import { randomUUID } from "crypto";

/**
 * Task 7 — Auth.js callbacks, kept free of NextAuth itself so they are unit-testable.
 *
 * Defect fixed (verified live in the browser): logging out cleared the session cookie, but a
 * session-refreshing response already in flight before the click re-set a copy of the old cookie
 * afterwards, so the "logged-out" browser could open the dashboard and workspaces again (JWT
 * sessions are stateless, so the copy was still valid). Now:
 *   - every new sign-in gets a random session id (`sid`) inside its JWT;
 *   - `events.signOut` records that `sid` as revoked until the token's own expiry;
 *   - the `jwt` callback returns null for a revoked `sid`, which makes Auth.js delete the cookie and
 *     treat the request as signed out — so a re-set stale copy is useless.
 * Task 8: tokens without a `sid` (issued before this mechanism existed) are rejected, because they can
 * never be revoked; their holders sign in once more.
 */
export interface SessionRevocationStore {
  revoke(sid: string, expiresAt: Date): Promise<void>;
  isRevoked(sid: string): Promise<boolean>;
}

/** Default lifetime used when a token carries no `exp` (Auth.js default session maxAge: 30 days). */
const DEFAULT_SESSION_SECONDS = 30 * 24 * 60 * 60;

/**
 * Task 10: a revocation record is kept this long AFTER the token's own expiry. MongoDB's TTL monitor deletes
 * records by the DATABASE server's clock, while each app instance checks `exp` by its OWN clock (plus Auth.js's
 * small clock tolerance). Without a margin, an instance whose clock runs behind the database's could still
 * accept a logged-out token after its revocation record was deleted. One hour covers any realistic skew; the
 * records are tiny (an opaque id and a date).
 */
export const REVOCATION_RETENTION_MARGIN_SECONDS = 60 * 60;

interface TokenLike {
  [key: string]: unknown;
  id?: unknown;
  sid?: unknown;
  exp?: unknown;
}

export function createJwtCallback(store: SessionRevocationStore, newSid: () => string = randomUUID) {
  return async function jwt<T extends TokenLike>({ token, user }: { token: T; user?: { id?: string | null } | null }): Promise<T | null> {
    if (user) {
      // A fresh sign-in: new identity claims and a new, unrevoked session id.
      token.id = user.id;
      token.sid = newSid();
      return token;
    }
    // Task 8: a token without a session id (issued before Task 7) cannot be revoked, so a stale copy of it
    // could outlive "Log out" for its whole 30-day lifetime (verified live: such a token was accepted).
    // It is rejected; the holder signs in once and gets a revocable session.
    if (typeof token.sid !== "string" || !token.sid) {
      return null;
    }
    if (await store.isRevoked(token.sid)) {
      return null;
    }
    return token;
  };
}

export function createSignOutEvent(store: SessionRevocationStore, now: () => number = Date.now) {
  return async function signOut(message: { token?: TokenLike | null } | { session?: unknown }): Promise<void> {
    const token = "token" in message ? message.token : null;
    if (!token || typeof token.sid !== "string") {
      return;
    }
    const expSeconds = typeof token.exp === "number" ? token.exp : Math.floor(now() / 1000) + DEFAULT_SESSION_SECONDS;
    await store.revoke(token.sid, new Date((expSeconds + REVOCATION_RETENTION_MARGIN_SECONDS) * 1000));
  };
}
