import { createHash } from "crypto";

import { createRateLimiter, type RateLimiter } from "@/lib/rateLimit";

/**
 * Task 2: rate limits for sign-in (Auth.js credentials `authorize()`, see
 * lib/credentialsAuthorize.ts) and sign-up (app/api/auth/signup/route.ts).
 *
 * Each attempt is checked against three independent limits, in this order,
 * BEFORE any database lookup or bcrypt work:
 *   1. an overall backstop for the whole application (one key, so it cannot
 *      be flushed by flooding other keys),
 *   2. the client's address,
 *   3. the normalized email (skipped when no email was supplied).
 * Each limit has its own counter store (lib/rateLimit.ts createRateLimiter),
 * so flooding one cannot evict another's counters.
 *
 * | Limit                      | Default | Window     | Variable                 |
 * |----------------------------|--------:|------------|--------------------------|
 * | Sign-in, per email         |      10 | 15 minutes | AUTH_LOGIN_EMAIL_LIMIT   |
 * | Sign-in, per client address|      30 | 15 minutes | AUTH_LOGIN_IP_LIMIT      |
 * | Sign-in, overall           |     300 | 1 minute   | AUTH_LOGIN_GLOBAL_LIMIT  |
 * | Sign-up, per email         |       5 | 1 hour     | AUTH_SIGNUP_EMAIL_LIMIT  |
 * | Sign-up, per client address|      10 | 1 hour     | AUTH_SIGNUP_IP_LIMIT     |
 * | Sign-up, overall           |     100 | 1 hour     | AUTH_SIGNUP_GLOBAL_LIMIT |
 *
 * A variable set to 0 disables that limit. An unset or empty variable uses
 * the default, except under Vitest (NODE_ENV=test) where it means 0, the
 * same convention as CHAT_RATE_LIMIT_PER_MINUTE, so unrelated tests are
 * unaffected. Anything that is not a whole number from 0 to 1,000,000 is
 * ignored and the default is used.
 *
 * Privacy: emails and addresses are only ever used as SHA-256 hashes inside
 * the counter keys. Nothing here logs anything.
 *
 * Limitations (see lib/rateLimit.ts): counters are per server process,
 * reset on restart, and give no cross-instance protection.
 *
 * Client address: by default the FIRST `X-Forwarded-For` entry. Next.js only
 * fills that header from the socket address when the request does not
 * already carry one, so when the app is reached directly a client can send
 * any value. The per-address limits are therefore a best-effort brake, NOT
 * a reliable identity: the per-email and overall limits are the protection
 * that cannot be bypassed by changing headers. Behind a known proxy chain
 * that appends to the header, set AUTH_TRUSTED_PROXY_HOPS to the number of
 * trusted proxies to use the entry they appended instead.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_CONFIGURED_LIMIT = 1_000_000;
const MAX_TRUSTED_PROXY_HOPS = 10;

interface LimitPolicy {
  variable: string;
  defaultLimit: number;
  windowMs: number;
}

export const AUTH_RATE_LIMIT_POLICIES = {
  loginEmail: { variable: "AUTH_LOGIN_EMAIL_LIMIT", defaultLimit: 10, windowMs: 15 * MINUTE_MS },
  loginIp: { variable: "AUTH_LOGIN_IP_LIMIT", defaultLimit: 30, windowMs: 15 * MINUTE_MS },
  loginGlobal: { variable: "AUTH_LOGIN_GLOBAL_LIMIT", defaultLimit: 300, windowMs: MINUTE_MS },
  signupEmail: { variable: "AUTH_SIGNUP_EMAIL_LIMIT", defaultLimit: 5, windowMs: HOUR_MS },
  signupIp: { variable: "AUTH_SIGNUP_IP_LIMIT", defaultLimit: 10, windowMs: HOUR_MS },
  signupGlobal: { variable: "AUTH_SIGNUP_GLOBAL_LIMIT", defaultLimit: 100, windowMs: HOUR_MS },
} as const satisfies Record<string, LimitPolicy>;

type PolicyName = keyof typeof AUTH_RATE_LIMIT_POLICIES;

const limiters: Record<PolicyName, RateLimiter> = {
  loginEmail: createRateLimiter({ windowMs: AUTH_RATE_LIMIT_POLICIES.loginEmail.windowMs }),
  loginIp: createRateLimiter({ windowMs: AUTH_RATE_LIMIT_POLICIES.loginIp.windowMs }),
  loginGlobal: createRateLimiter({ windowMs: AUTH_RATE_LIMIT_POLICIES.loginGlobal.windowMs }),
  signupEmail: createRateLimiter({ windowMs: AUTH_RATE_LIMIT_POLICIES.signupEmail.windowMs }),
  signupIp: createRateLimiter({ windowMs: AUTH_RATE_LIMIT_POLICIES.signupIp.windowMs }),
  signupGlobal: createRateLimiter({ windowMs: AUTH_RATE_LIMIT_POLICIES.signupGlobal.windowMs }),
};

const GLOBAL_KEY = "all";

export interface RateLimitDecision {
  limited: boolean;
  /** Seconds until another attempt is allowed (0 when not limited). */
  retryAfterSeconds: number;
}

/** Reads a limit from the environment (see the table above). */
export function configuredLimit(name: PolicyName): number {
  const { variable, defaultLimit } = AUTH_RATE_LIMIT_POLICIES[name];
  return parseWholeNumber(process.env[variable], defaultLimit, MAX_CONFIGURED_LIMIT);
}

function parseWholeNumber(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === "") {
    return process.env.NODE_ENV === "test" ? 0 : fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const value = Number(trimmed);
  return value <= max ? value : fallback;
}

function trustedProxyHops(): number {
  const raw = process.env.AUTH_TRUSTED_PROXY_HOPS;
  if (raw === undefined || raw.trim() === "" || !/^\d+$/.test(raw.trim())) {
    return 0;
  }
  const value = Number(raw.trim());
  return value <= MAX_TRUSTED_PROXY_HOPS ? value : 0;
}

/**
 * Best-effort client address. Spoofable when the app is reached directly
 * (see the module comment): never treat it as an identity.
 */
export function clientAddress(request: Request | undefined): string {
  const forwarded = request?.headers.get("x-forwarded-for") ?? "";
  const entries = forwarded
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const hops = trustedProxyHops();
  if (hops > 0) {
    return (entries[entries.length - hops] ?? "unknown").slice(0, 64);
  }
  const realIp = request?.headers.get("x-real-ip")?.trim();
  return (entries[0] || realIp || "unknown").slice(0, 64);
}

/** Lower-cased and trimmed, matching how sign-in and sign-up store emails. */
export function normalizeEmail(email: unknown): string {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function hashedKey(kind: "email" | "address", value: string): string {
  return createHash("sha256").update(`${kind}:${value}`).digest("hex");
}

function takeAttempt(
  names: { global: PolicyName; address: PolicyName; email: PolicyName },
  email: string,
  request: Request | undefined,
  now: number
): RateLimitDecision {
  const checks: Array<[PolicyName, string]> = [
    [names.global, GLOBAL_KEY],
    [names.address, hashedKey("address", clientAddress(request))],
  ];
  if (email) {
    checks.push([names.email, hashedKey("email", email)]);
  }
  for (const [name, key] of checks) {
    const wait = limiters[name].take(key, configuredLimit(name), now);
    if (wait > 0) {
      return { limited: true, retryAfterSeconds: wait };
    }
  }
  return { limited: false, retryAfterSeconds: 0 };
}

/** Records one sign-in attempt. Call before any database lookup or bcrypt work. */
export function takeLoginAttempt(email: unknown, request?: Request, now: number = Date.now()): RateLimitDecision {
  return takeAttempt(
    { global: "loginGlobal", address: "loginIp", email: "loginEmail" },
    normalizeEmail(email),
    request,
    now
  );
}

/** After a successful sign-in: forget that account's failed attempts. */
export function clearLoginAttemptsForEmail(email: unknown): void {
  const normalized = normalizeEmail(email);
  if (normalized) {
    limiters.loginEmail.clear(hashedKey("email", normalized));
  }
}

/** Records one sign-up attempt. Call before validation, database lookup or bcrypt work. */
export function takeSignupAttempt(email: unknown, request?: Request, now: number = Date.now()): RateLimitDecision {
  return takeAttempt(
    { global: "signupGlobal", address: "signupIp", email: "signupEmail" },
    normalizeEmail(email),
    request,
    now
  );
}
