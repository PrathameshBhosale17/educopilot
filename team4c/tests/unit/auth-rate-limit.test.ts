// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AUTH_RATE_LIMIT_POLICIES,
  clearLoginAttemptsForEmail,
  clientAddress,
  configuredLimit,
  normalizeEmail,
  takeLoginAttempt,
  takeSignupAttempt,
} from "@/lib/authRateLimit";
import { resetRateLimitsForTests } from "@/lib/rateLimit";

/**
 * lib/authRateLimit.ts — the sign-in and sign-up limit policies. Limits
 * are set explicitly per test (under Vitest they default to 0, i.e. off),
 * and every call passes an explicit `now`.
 */

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
const VARIABLES = [
  "AUTH_LOGIN_EMAIL_LIMIT",
  "AUTH_LOGIN_IP_LIMIT",
  "AUTH_LOGIN_GLOBAL_LIMIT",
  "AUTH_SIGNUP_EMAIL_LIMIT",
  "AUTH_SIGNUP_IP_LIMIT",
  "AUTH_SIGNUP_GLOBAL_LIMIT",
  "AUTH_TRUSTED_PROXY_HOPS",
];

function requestFrom(ip?: string, extraHeaders: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { ...extraHeaders };
  if (ip) headers["x-forwarded-for"] = ip;
  return new Request("http://localhost/api/auth/callback/credentials", { method: "POST", headers });
}

beforeEach(() => {
  resetRateLimitsForTests();
});

afterEach(() => {
  for (const name of VARIABLES) delete process.env[name];
  resetRateLimitsForTests();
});

describe("approved policies", () => {
  it("defines the approved limits and windows", () => {
    expect(AUTH_RATE_LIMIT_POLICIES.loginEmail).toMatchObject({ defaultLimit: 10, windowMs: 15 * MINUTE });
    expect(AUTH_RATE_LIMIT_POLICIES.loginIp).toMatchObject({ defaultLimit: 30, windowMs: 15 * MINUTE });
    expect(AUTH_RATE_LIMIT_POLICIES.loginGlobal).toMatchObject({ defaultLimit: 300, windowMs: MINUTE });
    expect(AUTH_RATE_LIMIT_POLICIES.signupEmail).toMatchObject({ defaultLimit: 5, windowMs: 60 * MINUTE });
    expect(AUTH_RATE_LIMIT_POLICIES.signupIp).toMatchObject({ defaultLimit: 10, windowMs: 60 * MINUTE });
    expect(AUTH_RATE_LIMIT_POLICIES.signupGlobal).toMatchObject({ defaultLimit: 100, windowMs: 60 * MINUTE });
  });
});

describe("configuredLimit — safe environment parsing", () => {
  it("is 0 (off) under Vitest when unset or empty", () => {
    expect(configuredLimit("loginEmail")).toBe(0);
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "   ";
    expect(configuredLimit("loginEmail")).toBe(0);
  });

  it("uses the approved default outside tests when unset", () => {
    const original = process.env.NODE_ENV;
    try {
      (process.env as Record<string, string>).NODE_ENV = "production";
      expect(configuredLimit("loginEmail")).toBe(10);
      expect(configuredLimit("loginIp")).toBe(30);
      expect(configuredLimit("loginGlobal")).toBe(300);
      expect(configuredLimit("signupEmail")).toBe(5);
      expect(configuredLimit("signupIp")).toBe(10);
      expect(configuredLimit("signupGlobal")).toBe(100);
    } finally {
      (process.env as Record<string, string>).NODE_ENV = original as string;
    }
  });

  it("accepts whole numbers, including 0 to disable", () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = " 25 ";
    expect(configuredLimit("loginEmail")).toBe(25);
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "0";
    expect(configuredLimit("loginEmail")).toBe(0);
  });

  it.each(["-1", "abc", "1.5", "1e3", "10x", "1000001", "NaN"])(
    "ignores the invalid value %j and uses the approved default",
    (value) => {
      process.env.AUTH_SIGNUP_IP_LIMIT = value;
      expect(configuredLimit("signupIp")).toBe(10);
    }
  );
});

describe("clientAddress", () => {
  it("uses the first X-Forwarded-For entry by default (spoofable: best effort only)", () => {
    expect(clientAddress(requestFrom("203.0.113.5, 10.0.0.1"))).toBe("203.0.113.5");
  });

  it("falls back to X-Real-IP, then to a shared 'unknown' bucket", () => {
    expect(clientAddress(requestFrom(undefined, { "x-real-ip": "198.51.100.9" }))).toBe("198.51.100.9");
    expect(clientAddress(requestFrom())).toBe("unknown");
    expect(clientAddress(undefined)).toBe("unknown");
  });

  it("with AUTH_TRUSTED_PROXY_HOPS, uses the entry appended by the outermost trusted proxy", () => {
    process.env.AUTH_TRUSTED_PROXY_HOPS = "1";
    // A client-forged first entry is ignored; the proxy appended the real one.
    expect(clientAddress(requestFrom("1.2.3.4, 203.0.113.5"))).toBe("203.0.113.5");
    process.env.AUTH_TRUSTED_PROXY_HOPS = "2";
    expect(clientAddress(requestFrom("1.2.3.4, 203.0.113.5, 10.0.0.1"))).toBe("203.0.113.5");
    expect(clientAddress(requestFrom("10.0.0.1"))).toBe("unknown");
  });

  it("ignores an invalid AUTH_TRUSTED_PROXY_HOPS value", () => {
    process.env.AUTH_TRUSTED_PROXY_HOPS = "lots";
    expect(clientAddress(requestFrom("203.0.113.5, 10.0.0.1"))).toBe("203.0.113.5");
  });
});

describe("normalizeEmail", () => {
  it("trims and lower-cases, and treats non-strings as empty", () => {
    expect(normalizeEmail("  Student@Example.COM ")).toBe("student@example.com");
    expect(normalizeEmail(42)).toBe("");
    expect(normalizeEmail(undefined)).toBe("");
  });
});

describe("takeLoginAttempt", () => {
  it("limits attempts per normalized email, regardless of case or spacing", () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "2";
    expect(takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0).limited).toBe(false);
    expect(takeLoginAttempt(" A@X.com ", requestFrom("2.2.2.2"), T0).limited).toBe(false);
    const blocked = takeLoginAttempt("a@x.com", requestFrom("3.3.3.3"), T0);
    expect(blocked.limited).toBe(true);
    expect(blocked.retryAfterSeconds).toBe(15 * 60);
    // Another account is unaffected.
    expect(takeLoginAttempt("b@x.com", requestFrom("3.3.3.3"), T0).limited).toBe(false);
  });

  it("cannot be bypassed by changing the forwarded address", () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "3";
    for (let i = 0; i < 3; i++) {
      expect(takeLoginAttempt("victim@x.com", requestFrom(`198.51.100.${i}`), T0).limited).toBe(false);
    }
    expect(takeLoginAttempt("victim@x.com", requestFrom("203.0.113.250"), T0).limited).toBe(true);
  });

  it("limits attempts per client address across different emails", () => {
    process.env.AUTH_LOGIN_IP_LIMIT = "2";
    expect(takeLoginAttempt("a@x.com", requestFrom("9.9.9.9"), T0).limited).toBe(false);
    expect(takeLoginAttempt("b@x.com", requestFrom("9.9.9.9"), T0).limited).toBe(false);
    expect(takeLoginAttempt("c@x.com", requestFrom("9.9.9.9"), T0).limited).toBe(true);
    expect(takeLoginAttempt("c@x.com", requestFrom("8.8.8.8"), T0).limited).toBe(false);
  });

  it("applies the overall backstop to everyone, with a 1-minute window", () => {
    process.env.AUTH_LOGIN_GLOBAL_LIMIT = "3";
    for (let i = 0; i < 3; i++) {
      expect(takeLoginAttempt(`u${i}@x.com`, requestFrom(`7.7.7.${i}`), T0).limited).toBe(false);
    }
    const blocked = takeLoginAttempt("new@x.com", requestFrom("6.6.6.6"), T0 + 1_000);
    expect(blocked).toEqual({ limited: true, retryAfterSeconds: 59 });
    expect(takeLoginAttempt("new@x.com", requestFrom("6.6.6.6"), T0 + MINUTE).limited).toBe(false);
  });

  it("frees the per-email counter after a 15-minute window", () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "1";
    takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0);
    expect(takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0 + 14 * MINUTE).limited).toBe(true);
    expect(takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0 + 15 * MINUTE).limited).toBe(false);
  });

  it("clearLoginAttemptsForEmail resets only that account's counter", () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "1";
    process.env.AUTH_LOGIN_IP_LIMIT = "100";
    takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0);
    takeLoginAttempt("b@x.com", requestFrom("1.1.1.1"), T0);

    clearLoginAttemptsForEmail(" A@x.com ");

    expect(takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0).limited).toBe(false);
    expect(takeLoginAttempt("b@x.com", requestFrom("1.1.1.1"), T0).limited).toBe(true);
  });

  it("does nothing when every limit is 0", () => {
    for (let i = 0; i < 1_000; i++) {
      expect(takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0).limited).toBe(false);
    }
  });
});

describe("takeSignupAttempt", () => {
  it("limits per email (5 per hour by default policy) independently of sign-in", () => {
    process.env.AUTH_SIGNUP_EMAIL_LIMIT = "2";
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "1";
    takeLoginAttempt("a@x.com", requestFrom("1.1.1.1"), T0); // uses the sign-in counter only
    expect(takeSignupAttempt("a@x.com", requestFrom("1.1.1.1"), T0).limited).toBe(false);
    expect(takeSignupAttempt("A@x.com", requestFrom("2.2.2.2"), T0).limited).toBe(false);
    const blocked = takeSignupAttempt("a@x.com", requestFrom("3.3.3.3"), T0);
    expect(blocked).toEqual({ limited: true, retryAfterSeconds: 60 * 60 });
  });

  it("limits per client address and applies the overall backstop", () => {
    process.env.AUTH_SIGNUP_IP_LIMIT = "1";
    expect(takeSignupAttempt("a@x.com", requestFrom("5.5.5.5"), T0).limited).toBe(false);
    expect(takeSignupAttempt("b@x.com", requestFrom("5.5.5.5"), T0).limited).toBe(true);

    resetRateLimitsForTests();
    delete process.env.AUTH_SIGNUP_IP_LIMIT;
    process.env.AUTH_SIGNUP_GLOBAL_LIMIT = "2";
    expect(takeSignupAttempt("a@x.com", requestFrom("1.1.1.1"), T0).limited).toBe(false);
    expect(takeSignupAttempt("b@x.com", requestFrom("2.2.2.2"), T0).limited).toBe(false);
    expect(takeSignupAttempt("c@x.com", requestFrom("3.3.3.3"), T0).limited).toBe(true);
  });

  it("still applies the address and overall limits when no email was supplied", () => {
    process.env.AUTH_SIGNUP_IP_LIMIT = "1";
    expect(takeSignupAttempt(undefined, requestFrom("5.5.5.5"), T0).limited).toBe(false);
    expect(takeSignupAttempt(undefined, requestFrom("5.5.5.5"), T0).limited).toBe(true);
  });
});
