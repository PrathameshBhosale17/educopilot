/**
 * Task 17 — post-login return path ("callback URL") handling, shared by proxy.ts, the login page and the
 * client-side session-expiry recovery. Pure functions: no React, no browser or Node APIs beyond URL.
 *
 * Only an in-app, same-origin PATH to a protected area is ever accepted: `/dashboard…` or
 * `/workspace/<id>…`. Anything else (absolute or protocol-relative URLs, backslashes, control
 * characters, other paths such as /api/…, /login…, over-long values) falls back to the default, so a
 * crafted `?callbackUrl=` can never send a user off-site (open redirect) or into a redirect loop.
 */

export const DEFAULT_AFTER_LOGIN_PATH = "/dashboard";
export const SESSION_EXPIRED_REASON = "session-expired";
const MAX_CALLBACK_LENGTH = 2048;
const ALLOWED_PATH = /^\/(?:dashboard(?:\/[^?#]*)?|workspace\/[A-Za-z0-9_-]+(?:\/[^?#]*)?)$/;
const PLACEHOLDER_ORIGIN = "http://callback.invalid";

/** A safe in-app path (pathname + search, no fragment) or null. */
export function safeCallbackPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CALLBACK_LENGTH) return null;
  // Must be a root-relative path; reject "//host", "/\host", backslashes and control/space characters.
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000- \u007f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, PLACEHOLDER_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) return null;
  if (!ALLOWED_PATH.test(url.pathname)) return null;
  return `${url.pathname}${url.search}`;
}

/** Where to go after a successful sign-in. */
export function afterLoginPath(rawCallback: unknown): string {
  return safeCallbackPath(rawCallback) ?? DEFAULT_AFTER_LOGIN_PATH;
}

/** The login page URL, optionally with a safe return path and the "session expired" notice. */
export function loginPath(options: { callbackPath?: string | null; sessionExpired?: boolean } = {}): string {
  const params = new URLSearchParams();
  if (options.sessionExpired) params.set("reason", SESSION_EXPIRED_REASON);
  const callback = safeCallbackPath(options.callbackPath ?? null);
  if (callback) params.set("callbackUrl", callback);
  const query = params.toString();
  return query ? `/login?${query}` : "/login";
}

/**
 * True when the request carries an Auth.js session cookie (plain or __Secure-, possibly chunked).
 * Used by proxy.ts to tell "session expired / revoked" (cookie present but no valid session) apart from
 * "never signed in". Only the cookie NAME is inspected; its value is never read or logged.
 */
export function hasSessionCookieName(cookieNames: Iterable<string>): boolean {
  for (const name of cookieNames) {
    if (/^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/.test(name)) return true;
  }
  return false;
}
