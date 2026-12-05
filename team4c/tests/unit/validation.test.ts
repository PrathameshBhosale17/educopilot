import { describe, expect, it } from "vitest";

import {
  validateSignupInput,
  MIN_PASSWORD_LENGTH,
  MAX_NAME_LENGTH,
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_BYTES,
  utf8ByteLength,
} from "@/lib/validation";

/** Task 2 (b): valid input with one field replaced. */
function signupWith(overrides: Partial<Record<"name" | "email" | "password" | "confirmPassword", string>>) {
  return validateSignupInput({
    name: "Sample Student",
    email: "student@example.com",
    password: "correcthorse",
    confirmPassword: overrides.password ?? "correcthorse",
    ...overrides,
  });
}

/** An address of exactly `length` characters. */
function emailOfLength(length: number): string {
  const domain = "@example.com";
  return "a".repeat(length - domain.length) + domain;
}

describe("validateSignupInput — maximum lengths (Task 2 b)", () => {
  it("documents the limits", () => {
    expect(MAX_NAME_LENGTH).toBe(100);
    expect(MAX_EMAIL_LENGTH).toBe(254);
    expect(MAX_PASSWORD_BYTES).toBe(72);
  });

  it("accepts normal input and input exactly at each maximum", () => {
    expect(signupWith({}).valid).toBe(true);
    expect(signupWith({ name: "n".repeat(MAX_NAME_LENGTH) }).valid).toBe(true);
    expect(signupWith({ email: emailOfLength(MAX_EMAIL_LENGTH) }).valid).toBe(true);
    expect(signupWith({ password: "p".repeat(MAX_PASSWORD_BYTES) }).valid).toBe(true);
  });

  it("rejects a name over 100 characters with a field error (not truncated)", () => {
    const result = signupWith({ name: "n".repeat(MAX_NAME_LENGTH + 1) });
    expect(result.valid).toBe(false);
    expect(result.errors.name).toBe("Name must be 100 characters or fewer.");
  });

  it("measures the name after trimming, counting an emoji as one character", () => {
    expect(signupWith({ name: `  ${"n".repeat(MAX_NAME_LENGTH)}  ` }).valid).toBe(true);
    expect(signupWith({ name: "😀".repeat(MAX_NAME_LENGTH) }).valid).toBe(true);
    expect(signupWith({ name: "😀".repeat(MAX_NAME_LENGTH + 1) }).errors.name).toBe(
      "Name must be 100 characters or fewer."
    );
  });

  it("rejects an email over 254 characters with a field error", () => {
    const result = signupWith({ email: emailOfLength(MAX_EMAIL_LENGTH + 1) });
    expect(result.valid).toBe(false);
    expect(result.errors.email).toBe("Email must be 254 characters or fewer.");
  });

  it("rejects a password over 72 bytes, so bcrypt never silently ignores part of it", () => {
    const result = signupWith({ password: "p".repeat(MAX_PASSWORD_BYTES + 1) });
    expect(result.valid).toBe(false);
    expect(result.errors.password).toBe(
      "Password is too long. Use at most 72 characters (fewer if it includes accented letters or emoji)."
    );
  });

  it("counts password length in UTF-8 bytes: 36 two-byte letters fit, 37 do not", () => {
    expect(utf8ByteLength("é")).toBe(2);
    expect(signupWith({ password: "é".repeat(36) }).valid).toBe(true); // 72 bytes
    expect(signupWith({ password: "é".repeat(37) }).errors.password).toMatch(/^Password is too long\./); // 74 bytes
    // 18 four-byte emoji = 72 bytes (fits); 19 = 76 bytes (too long).
    expect(signupWith({ password: "😀".repeat(18) }).valid).toBe(true);
    expect(signupWith({ password: "😀".repeat(19) }).errors.password).toMatch(/^Password is too long\./);
  });

  it("keeps the existing minimum-length rule unchanged", () => {
    expect(signupWith({ password: "p".repeat(MIN_PASSWORD_LENGTH - 1) }).errors.password).toBe(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`
    );
  });
});

describe("validateSignupInput", () => {
  it("accepts fully valid input", () => {
    const result = validateSignupInput({
      name: "Sample Student",
      email: "student@example.com",
      password: "correcthorse",
      confirmPassword: "correcthorse",
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual({});
  });

  it("requires a name", () => {
    const result = validateSignupInput({
      name: "",
      email: "student@example.com",
      password: "correcthorse",
      confirmPassword: "correcthorse",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.name).toBeDefined();
  });

  it("rejects an invalid email format", () => {
    const result = validateSignupInput({
      name: "Sample Student",
      email: "not-an-email",
      password: "correcthorse",
      confirmPassword: "correcthorse",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.email).toBeDefined();
  });

  it(`rejects a password shorter than ${MIN_PASSWORD_LENGTH} characters`, () => {
    const result = validateSignupInput({
      name: "Sample Student",
      email: "student@example.com",
      password: "short",
      confirmPassword: "short",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.password).toBeDefined();
  });

  it("rejects mismatched password confirmation", () => {
    const result = validateSignupInput({
      name: "Sample Student",
      email: "student@example.com",
      password: "correcthorse",
      confirmPassword: "different-password",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.confirmPassword).toBeDefined();
  });

  it("reports every invalid field at once, not just the first", () => {
    const result = validateSignupInput({ name: "", email: "bad", password: "x", confirmPassword: "" });
    expect(result.errors.name).toBeDefined();
    expect(result.errors.email).toBeDefined();
    expect(result.errors.password).toBeDefined();
    expect(result.errors.confirmPassword).toBeDefined();
  });
});
