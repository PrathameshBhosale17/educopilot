import bcrypt from "bcrypt";
import { CredentialsSignin } from "next-auth";

import { clearLoginAttemptsForEmail, normalizeEmail, takeLoginAttempt } from "@/lib/authRateLimit";
import { connectToDatabase } from "@/lib/mongodb";
import { UserModel } from "@/models/User";

/**
 * The Auth.js credentials `authorize()` logic (wired up in lib/auth.ts).
 * Kept in its own module so it can be unit-tested without initializing
 * NextAuth.
 *
 * Task 2 additions:
 * - Rate limits (lib/authRateLimit.ts) are checked FIRST, before any
 *   database lookup or bcrypt work. When exceeded, `RateLimitedSignin` is
 *   thrown: Auth.js turns it into its normal failed-sign-in response with
 *   `code=rate_limited`, which `signIn()` in the browser exposes as
 *   `result.code` (see app/(auth)/login/page.tsx). The outcome is the same
 *   whether or not the account exists.
 * - Timing: when no account matches, the password is still compared
 *   against a fixed dummy hash, so an unknown email and a wrong password
 *   take about the same time and return the same result (`null`).
 * - A successful sign-in clears that account's attempt counter.
 */

/** Thrown when a sign-in rate limit is exceeded. `code` is the only detail sent to the browser. */
export class RateLimitedSignin extends CredentialsSignin {
  code = "rate_limited";
}

/**
 * Task 8 (verified live with MongoDB made unreachable through a local fault proxy): a database failure
 * during sign-in escaped as a generic error and the login page said "Invalid email or password." for a
 * correct password. It is now reported as `service_unavailable`. Same for every email, so it reveals
 * nothing about which accounts exist; no error detail is sent to the browser.
 */
export class ServiceUnavailableSignin extends CredentialsSignin {
  code = "service_unavailable";
}

/**
 * A fixed bcrypt hash (cost 12, the same cost the sign-up route uses) of
 * random bytes that were discarded when it was generated, so no password
 * matches it. Computed once, never per request; server-side only.
 */
const DUMMY_PASSWORD_HASH = "$2b$12$j2Lc42FJeW1yX8BmKNEHT.2TLTcwuzPcH1hFYvaKoWH1cjrioxpc.";

export interface AuthorizedUser {
  id: string;
  name: string;
  email: string;
}

export async function authorizeCredentials(
  credentials: Partial<Record<string, unknown>> | undefined,
  request?: Request
): Promise<AuthorizedUser | null> {
  const email = normalizeEmail(credentials?.email);
  const password = typeof credentials?.password === "string" ? credentials.password : "";

  if (takeLoginAttempt(email, request).limited) {
    throw new RateLimitedSignin();
  }

  if (!email || !password) {
    return null;
  }

  // passwordHash has `select: false` in the schema, so it must be
  // explicitly requested here — this is the one place in the app
  // that legitimately needs it.
  let user;
  try {
    await connectToDatabase();
    user = await UserModel.findOne({ email }).select("+passwordHash");
  } catch {
    // Task 8: an unreachable database is not a wrong password (see ServiceUnavailableSignin).
    console.error("[auth] sign-in could not reach the user store");
    throw new ServiceUnavailableSignin();
  }

  // Always run one bcrypt comparison, against the dummy hash when there is
  // no such account, so both failure cases cost the same.
  const passwordMatches = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!user || !passwordMatches) {
    return null;
  }

  clearLoginAttemptsForEmail(email);

  // Never return passwordHash (or anything beyond what's needed) from
  // authorize() — whatever is returned here ends up in the JWT.
  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
  };
}
