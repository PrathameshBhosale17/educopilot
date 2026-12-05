// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/auth/signup — Task 2 rate limits (checked before validation,
 * the database and bcrypt), the 429 response, and that the existing
 * responses (400 validation errors, 409 duplicate email, 201 success) are
 * unchanged. MongoDB, the User model and bcrypt are mocked.
 */

vi.mock("@/lib/mongodb", () => ({
  connectToDatabase: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/models/User", () => ({
  UserModel: { findOne: vi.fn(), create: vi.fn() },
}));

vi.mock("bcrypt", () => ({
  default: { hash: vi.fn(), compare: vi.fn() },
}));

import bcrypt from "bcrypt";

import { POST } from "@/app/api/auth/signup/route";
import { connectToDatabase } from "@/lib/mongodb";
import { resetRateLimitsForTests } from "@/lib/rateLimit";
import { UserModel } from "@/models/User";

const mockedHash = vi.mocked(bcrypt.hash) as unknown as ReturnType<typeof vi.fn>;
const mockedFindOne = vi.mocked(UserModel.findOne);
const mockedCreate = vi.mocked(UserModel.create);
const mockedConnect = vi.mocked(connectToDatabase);

const RATE_LIMIT_MESSAGE = "Too many sign-up attempts. Please try again later.";

function validBody(email = "new.student@example.com") {
  return { name: "New Student", email, password: "a-good-password", confirmPassword: "a-good-password" };
}

function signupRequest(body: unknown, ip = "203.0.113.10"): Request {
  return new Request("http://localhost/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTests();
  mockedFindOne.mockResolvedValue(null as never);
  mockedHash.mockResolvedValue("hashed-password");
  mockedCreate.mockImplementation((async (doc: { name: string; email: string }) => ({
    _id: { toString: () => "new-user-id" },
    name: doc.name,
    email: doc.email,
  })) as never);
});

afterEach(() => {
  delete process.env.AUTH_SIGNUP_EMAIL_LIMIT;
  delete process.env.AUTH_SIGNUP_IP_LIMIT;
  delete process.env.AUTH_SIGNUP_GLOBAL_LIMIT;
  resetRateLimitsForTests();
});

async function expectRateLimited(response: Response) {
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: RATE_LIMIT_MESSAGE });
  const retryAfter = response.headers.get("Retry-After");
  expect(retryAfter).toMatch(/^\d+$/);
  expect(Number(retryAfter)).toBeGreaterThan(0);
  expect(Number(retryAfter)).toBeLessThanOrEqual(60 * 60);
}

describe("POST /api/auth/signup — existing behaviour is unchanged (limits off)", () => {
  it("creates an account and returns 201 with non-sensitive fields only", async () => {
    const response = await POST(signupRequest(validBody()));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      id: "new-user-id",
      name: "New Student",
      email: "new.student@example.com",
    });
    expect(mockedHash).toHaveBeenCalledWith("a-good-password", 12);
  });

  it("still returns 409 with the same message for a duplicate email", async () => {
    mockedFindOne.mockResolvedValue({ _id: "existing" } as never);

    const response = await POST(signupRequest(validBody()));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ errors: { email: "An account with this email already exists." } });
    expect(mockedHash).not.toHaveBeenCalled();
  });

  it("still returns 400 field errors for invalid input, and 400 for a malformed body", async () => {
    const invalid = await POST(signupRequest({ name: "", email: "bad", password: "x", confirmPassword: "y" }));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).errors).toMatchObject({ name: "Name is required." });

    const malformed = await POST(signupRequest("{not json"));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "Invalid request body." });
  });

  it("returns the new maximum-length field errors without touching the database", async () => {
    const response = await POST(
      signupRequest({ ...validBody(), name: "n".repeat(101), password: "p".repeat(73), confirmPassword: "p".repeat(73) })
    );

    expect(response.status).toBe(400);
    const { errors } = await response.json();
    expect(errors.name).toBe("Name must be 100 characters or fewer.");
    expect(errors.password).toMatch(/^Password is too long\./);
    expect(mockedConnect).not.toHaveBeenCalled();
    expect(mockedHash).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/signup — rate limits", () => {
  it("per client address: 429 with Retry-After and the generic message", async () => {
    process.env.AUTH_SIGNUP_IP_LIMIT = "2";
    expect((await POST(signupRequest(validBody("a@example.com"), "198.51.100.1"))).status).toBe(201);
    expect((await POST(signupRequest(validBody("b@example.com"), "198.51.100.1"))).status).toBe(201);

    await expectRateLimited(await POST(signupRequest(validBody("c@example.com"), "198.51.100.1")));
    // A different address is unaffected.
    expect((await POST(signupRequest(validBody("c@example.com"), "198.51.100.2"))).status).toBe(201);
  });

  it("per normalized email, even from different addresses", async () => {
    process.env.AUTH_SIGNUP_EMAIL_LIMIT = "1";
    mockedFindOne.mockResolvedValue({ _id: "existing" } as never); // first attempt: 409
    expect((await POST(signupRequest(validBody("Taken@Example.com"), "1.1.1.1"))).status).toBe(409);

    await expectRateLimited(await POST(signupRequest(validBody(" taken@example.com "), "2.2.2.2")));
  });

  it("overall backstop across all clients", async () => {
    process.env.AUTH_SIGNUP_GLOBAL_LIMIT = "2";
    expect((await POST(signupRequest(validBody("a@example.com"), "1.1.1.1"))).status).toBe(201);
    expect((await POST(signupRequest(validBody("b@example.com"), "2.2.2.2"))).status).toBe(201);

    await expectRateLimited(await POST(signupRequest(validBody("c@example.com"), "3.3.3.3")));
  });

  it("a blocked request performs no validation-driven work, database access or bcrypt hashing", async () => {
    process.env.AUTH_SIGNUP_IP_LIMIT = "1";
    await POST(signupRequest(validBody("a@example.com")));
    vi.clearAllMocks();

    await expectRateLimited(await POST(signupRequest(validBody("b@example.com"))));

    expect(mockedConnect).not.toHaveBeenCalled();
    expect(mockedFindOne).not.toHaveBeenCalled();
    expect(mockedCreate).not.toHaveBeenCalled();
    expect(mockedHash).not.toHaveBeenCalled();
  });

  it("checks limits before validation: invalid and malformed bodies count and are blocked too", async () => {
    process.env.AUTH_SIGNUP_IP_LIMIT = "2";
    expect((await POST(signupRequest("{not json"))).status).toBe(400);
    expect((await POST(signupRequest({ email: "x" }))).status).toBe(400);

    await expectRateLimited(await POST(signupRequest({ email: "x" })));
  });

  it("does not block when every limit is 0", async () => {
    process.env.AUTH_SIGNUP_IP_LIMIT = "0";
    process.env.AUTH_SIGNUP_EMAIL_LIMIT = "0";
    process.env.AUTH_SIGNUP_GLOBAL_LIMIT = "0";
    for (let i = 0; i < 20; i++) {
      expect((await POST(signupRequest(validBody(`u${i}@example.com`)))).status).toBe(201);
    }
  });
});

// Task 8 (verified live: `"email": {"$ne": null}` -> TypeError in validation -> 500).
describe("POST /api/auth/signup — non-string fields (Task 8)", () => {
  it.each([
    ["operator object as email", { name: "x", email: { $ne: null }, password: { $gt: "" }, confirmPassword: { $gt: "" } }],
    ["array as name", { name: ["a"], email: "a@example.com", password: "a-good-password", confirmPassword: "a-good-password" }],
    ["numbers as passwords", { name: "x", email: "a@example.com", password: 12345678, confirmPassword: 12345678 }],
  ])("%s: 400 field errors, no database access, never a 500", async (_label, body) => {
    const response = await POST(signupRequest(body));
    expect(response.status).toBe(400);
    expect((await response.json()).errors).toBeTruthy();
    expect(mockedCreate).not.toHaveBeenCalled();
    expect(mockedHash).not.toHaveBeenCalled();
  });
});
