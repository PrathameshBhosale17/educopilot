import { signIn } from "next-auth/react";

/**
 * Task 8 — credentials sign-in with one retry on a CSRF race.
 *
 * Verified root cause (cold dev-server start, reproduced with a cookie-level probe): on a first visit several
 * `GET /api/auth/session` requests go out in parallel without a CSRF cookie and EACH response mints a new
 * CSRF token cookie. Normally they all land before `signIn()` reads the token; when they are slow (the auth
 * route compiling after a restart, or a very slow first page load) the last one overwrites the cookie after
 * `signIn()` read the previous token, the POST body and cookie disagree and Auth.js answers
 * `error=MissingCSRF` — which the login page used to show as "Invalid email or password.".
 *
 * By the time that answer arrives the cookie has settled, so ONE retry fetches a matching token. The server
 * still validates every request (CSRF protection is unchanged), and a CSRF failure is rejected before the
 * credentials are checked, so the retry does not count against the login rate limit.
 */
export const CSRF_ERROR = "MissingCSRF";

export async function signInWithCredentials(email: string, password: string) {
  const attempt = () => signIn("credentials", { email, password, redirect: false });
  const first = await attempt();
  if (first?.error !== CSRF_ERROR) {
    return first;
  }
  return attempt();
}
