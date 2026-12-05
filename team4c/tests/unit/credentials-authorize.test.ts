// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * lib/credentialsAuthorize.ts — the Auth.js credentials `authorize()` logic:
 * rate limits before any database or bcrypt work, the dummy bcrypt
 * comparison for unknown emails, and clearing the account counter after a
 * successful sign-in. MongoDB, the User model and bcrypt are mocked.
 */

vi.mock("@/lib/mongodb", () => ({
  connectToDatabase: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/models/User", () => ({
  UserModel: { findOne: vi.fn() },
}));

vi.mock("bcrypt", () => ({
  default: { compare: vi.fn(), hash: vi.fn() },
}));

// Importing the real `next-auth` entry under Vitest fails on its `next/server`
// import. It re-exports CredentialsSignin from `@auth/core/errors`, so the
// mock supplies that exact class: `instanceof` checks match what Auth.js sees.
vi.mock("next-auth", async () => {
  const { CredentialsSignin } = await import("@auth/core/errors");
  return { CredentialsSignin };
});

import bcrypt from "bcrypt";
import { CredentialsSignin } from "next-auth";

import { authorizeCredentials, RateLimitedSignin } from "@/lib/credentialsAuthorize";
import { connectToDatabase } from "@/lib/mongodb";
import { resetRateLimitsForTests } from "@/lib/rateLimit";
import { UserModel } from "@/models/User";

const mockedCompare = vi.mocked(bcrypt.compare) as unknown as ReturnType<
  typeof vi.fn<(password: string, hash: string) => Promise<boolean>>
>;
const mockedFindOne = vi.mocked(UserModel.findOne);
const mockedConnect = vi.mocked(connectToDatabase);

const USER_HASH = "$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234";
const BCRYPT_HASH_FORMAT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

function existingUser() {
  return {
    _id: { toString: () => "user-id-1" },
    name: "Sample Student",
    email: "student@example.com",
    passwordHash: USER_HASH,
  };
}

/** UserModel.findOne(...).select("+passwordHash") resolving to `user`. */
function findOneResolves(user: ReturnType<typeof existingUser> | null) {
  mockedFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue(user) } as never);
}

function requestFrom(ip: string): Request {
  return new Request("http://localhost/api/auth/callback/credentials", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTests();
});

afterEach(() => {
  delete process.env.AUTH_LOGIN_EMAIL_LIMIT;
  delete process.env.AUTH_LOGIN_IP_LIMIT;
  delete process.env.AUTH_LOGIN_GLOBAL_LIMIT;
  resetRateLimitsForTests();
});

describe("authorizeCredentials — normal behaviour", () => {
  it("returns the user (without the password hash) for correct credentials", async () => {
    findOneResolves(existingUser());
    mockedCompare.mockResolvedValue(true);

    const user = await authorizeCredentials(
      { email: "  Student@Example.com ", password: "correct horse" },
      requestFrom("1.1.1.1")
    );

    expect(user).toEqual({ id: "user-id-1", name: "Sample Student", email: "student@example.com" });
    expect(mockedFindOne).toHaveBeenCalledWith({ email: "student@example.com" });
    expect(mockedCompare).toHaveBeenCalledWith("correct horse", USER_HASH);
  });

  it("returns null for missing credentials without touching the database or bcrypt", async () => {
    expect(await authorizeCredentials({ email: "", password: "x" }, requestFrom("1.1.1.1"))).toBeNull();
    expect(await authorizeCredentials({ email: "a@x.com" }, requestFrom("1.1.1.1"))).toBeNull();
    expect(await authorizeCredentials(undefined)).toBeNull();
    expect(mockedConnect).not.toHaveBeenCalled();
    expect(mockedFindOne).not.toHaveBeenCalled();
    expect(mockedCompare).not.toHaveBeenCalled();
  });
});

describe("authorizeCredentials — option (a): dummy bcrypt comparison", () => {
  it("compares an existing account's password against that account's hash", async () => {
    findOneResolves(existingUser());
    mockedCompare.mockResolvedValue(false);

    expect(await authorizeCredentials({ email: "student@example.com", password: "wrong" })).toBeNull();
    expect(mockedCompare).toHaveBeenCalledTimes(1);
    expect(mockedCompare).toHaveBeenCalledWith("wrong", USER_HASH);
  });

  it("still runs one bcrypt comparison, against a fixed valid dummy hash, for an unknown email", async () => {
    findOneResolves(null);
    mockedCompare.mockResolvedValue(false);

    expect(await authorizeCredentials({ email: "nobody@example.com", password: "guess-1" })).toBeNull();
    expect(await authorizeCredentials({ email: "other@example.com", password: "guess-2" })).toBeNull();

    expect(mockedCompare).toHaveBeenCalledTimes(2);
    const [firstPassword, firstHash] = mockedCompare.mock.calls[0];
    const [, secondHash] = mockedCompare.mock.calls[1];
    expect(firstPassword).toBe("guess-1");
    expect(firstHash).toMatch(BCRYPT_HASH_FORMAT);
    expect(firstHash.startsWith("$2b$12$")).toBe(true); // same cost as sign-up's hashes
    expect(firstHash).not.toBe(USER_HASH);
    // Precomputed: the same hash every time, never generated per request.
    expect(secondHash).toBe(firstHash);
    expect(vi.mocked(bcrypt.hash)).not.toHaveBeenCalled();
  });

  it("gives an unknown email and a wrong password the same result", async () => {
    mockedCompare.mockResolvedValue(false);
    findOneResolves(null);
    const unknown = await authorizeCredentials({ email: "nobody@example.com", password: "pw-1" });
    findOneResolves(existingUser());
    const wrongPassword = await authorizeCredentials({ email: "student@example.com", password: "pw-1" });

    expect(unknown).toBeNull();
    expect(wrongPassword).toBeNull();
  });

  it("never treats a dummy-hash match as a sign-in when no account exists", async () => {
    findOneResolves(null);
    mockedCompare.mockResolvedValue(true); // even if bcrypt somehow said yes

    expect(await authorizeCredentials({ email: "nobody@example.com", password: "anything" })).toBeNull();
  });
});

describe("authorizeCredentials — rate limits", () => {
  it("rejects with code 'rate_limited' before any database lookup or bcrypt work", async () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "2";
    findOneResolves(existingUser());
    mockedCompare.mockResolvedValue(false);
    await authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"));
    await authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"));
    vi.clearAllMocks();

    const attempt = authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"));

    await expect(attempt).rejects.toBeInstanceOf(RateLimitedSignin);
    await expect(attempt).rejects.toBeInstanceOf(CredentialsSignin);
    await expect(attempt).rejects.toMatchObject({ code: "rate_limited" });
    expect(mockedConnect).not.toHaveBeenCalled();
    expect(mockedFindOne).not.toHaveBeenCalled();
    expect(mockedCompare).not.toHaveBeenCalled();
  });

  it("rate-limits an unknown email exactly like an existing one (no account enumeration)", async () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "1";
    mockedCompare.mockResolvedValue(false);

    findOneResolves(existingUser());
    await authorizeCredentials({ email: "student@example.com", password: "x" }, requestFrom("1.1.1.1"));
    findOneResolves(null);
    await authorizeCredentials({ email: "nobody@example.com", password: "x" }, requestFrom("1.1.1.1"));

    const existing = await authorizeCredentials({ email: "student@example.com", password: "x" }, requestFrom("1.1.1.1")).catch((e) => e);
    const unknown = await authorizeCredentials({ email: "nobody@example.com", password: "x" }, requestFrom("1.1.1.1")).catch((e) => e);

    expect(existing).toBeInstanceOf(RateLimitedSignin);
    expect(unknown).toBeInstanceOf(RateLimitedSignin);
    expect(existing.code).toBe(unknown.code);
    expect(existing.message).toBe(unknown.message);
  });

  it("account-based protection cannot be bypassed by changing the forwarded IP", async () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "3";
    findOneResolves(existingUser());
    mockedCompare.mockResolvedValue(false);
    for (let i = 0; i < 3; i++) {
      await authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom(`198.51.100.${i}`));
    }

    await expect(
      authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("203.0.113.77"))
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("a successful sign-in clears that account's attempt counter", async () => {
    process.env.AUTH_LOGIN_EMAIL_LIMIT = "3";
    findOneResolves(existingUser());

    mockedCompare.mockResolvedValue(false);
    await authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"));
    await authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"));
    mockedCompare.mockResolvedValue(true);
    expect(await authorizeCredentials({ email: "student@example.com", password: "right" }, requestFrom("1.1.1.1"))).not.toBeNull();

    // Counter cleared: three more attempts are allowed before the limit.
    mockedCompare.mockResolvedValue(false);
    for (let i = 0; i < 3; i++) {
      expect(
        await authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"))
      ).toBeNull();
    }
    await expect(
      authorizeCredentials({ email: "student@example.com", password: "wrong" }, requestFrom("1.1.1.1"))
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("applies the per-address and overall limits too", async () => {
    findOneResolves(null);
    mockedCompare.mockResolvedValue(false);

    process.env.AUTH_LOGIN_IP_LIMIT = "1";
    await authorizeCredentials({ email: "a@x.com", password: "x" }, requestFrom("9.9.9.9"));
    await expect(authorizeCredentials({ email: "b@x.com", password: "x" }, requestFrom("9.9.9.9"))).rejects.toMatchObject({
      code: "rate_limited",
    });

    resetRateLimitsForTests();
    delete process.env.AUTH_LOGIN_IP_LIMIT;
    process.env.AUTH_LOGIN_GLOBAL_LIMIT = "1";
    await authorizeCredentials({ email: "a@x.com", password: "x" }, requestFrom("1.1.1.1"));
    await expect(authorizeCredentials({ email: "b@x.com", password: "x" }, requestFrom("2.2.2.2"))).rejects.toMatchObject({
      code: "rate_limited",
    });
  });
});

// Task 8 (verified live: with MongoDB unreachable the login page said "Invalid email or password.").
describe("authorizeCredentials — user store unavailable", () => {
  it("reports service_unavailable (not a wrong password) when the database cannot be reached", async () => {
    const { ServiceUnavailableSignin } = await import("@/lib/credentialsAuthorize");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockedConnect.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:27017"));
    const attempt = authorizeCredentials({ email: "student@example.com", password: "right" }, requestFrom("3.3.3.3"));
    await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableSignin);
    await expect(attempt).rejects.toBeInstanceOf(CredentialsSignin);
    await expect(attempt).rejects.toMatchObject({ code: "service_unavailable" });
    expect(mockedCompare).not.toHaveBeenCalled();
  });

  it("does the same when the lookup itself fails, and never includes the error text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockedFindOne.mockImplementationOnce(() => { throw new Error("secret-host:27017 timed out"); });
    const attempt = authorizeCredentials({ email: "student@example.com", password: "right" }, requestFrom("4.4.4.4"));
    await expect(attempt).rejects.toMatchObject({ code: "service_unavailable" });
    await attempt.catch((e: Error) => expect(String(e.message)).not.toContain("secret-host"));
  });
});
