// @vitest-environment node
import { generateKeyPairSync } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { enforceProductionEnv, parseHstsMaxAge, validateProductionEnv } from "@/lib/productionEnv";

/**
 * Task 10 — production startup validation. Keys are generated per run; no real secret is used.
 */
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SECRET = "s".repeat(24) + "-unit-test-secret-value";
const MONGO = "mongodb://user:pw-unit-test@127.0.0.1:27017/app";

function goodEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: "production",
    MONGODB_URI: MONGO,
    AUTH_SECRET: SECRET,
    AUTH_URL: "https://educopilot.example.org",
    USE_MOCK_TEAM_A: "false",
    USE_MOCK_TEAM_B: "false",
    TEAM_A_API_URL: "http://127.0.0.1:8001",
    TEAM_B_API_URL: "http://127.0.0.1:8001",
    SERVICE_JWT_PRIVATE_KEY: PEM,
    SERVICE_JWT_KID: "kid-1",
    SERVICE_JWT_ISSUER: "educopilot-4c",
    SERVICE_JWT_TTL_SECONDS: "300",
    ...overrides,
  };
}

describe("validateProductionEnv", () => {
  it("accepts a complete single-host configuration (warns about local-disk uploads)", async () => {
    const report = await validateProductionEnv(goodEnv());
    expect(report.problems).toEqual([]);
    expect(report.warnings.join(" ")).toMatch(/local disk/);
  });

  it("allows plain http AUTH_URL only for loopback (local production smoke runs)", async () => {
    expect((await validateProductionEnv(goodEnv({ AUTH_URL: "http://localhost:3000" }))).problems).toEqual([]);
    expect((await validateProductionEnv(goodEnv({ AUTH_URL: "http://127.0.0.1:3000" }))).problems).toEqual([]);
    const lan = await validateProductionEnv(goodEnv({ AUTH_URL: "http://192.168.1.20:3000" }));
    expect(lan.problems.join()).toMatch(/AUTH_URL must use https/);
  });

  it.each([
    ["MONGODB_URI", undefined, /MONGODB_URI is required/],
    ["MONGODB_URI", "postgres://x", /MONGODB_URI must be/],
    ["AUTH_SECRET", undefined, /AUTH_SECRET is required/],
    ["AUTH_SECRET", "short-secret", /AUTH_SECRET must be at least 32/],
    ["AUTH_URL", undefined, /AUTH_URL is required/],
    ["AUTH_URL", "https://app.example.org/some/path", /origin only/],
    ["AUTH_URL", "https://user:pw@app.example.org", /credentials/],
    ["AUTH_URL", "ftp://app.example.org", /must use https/],
    ["USE_MOCK_TEAM_A", undefined, /USE_MOCK_TEAM_A must be "false"/],
    ["USE_MOCK_TEAM_B", "true", /USE_MOCK_TEAM_B must be "false"/],
    ["TEAM_A_API_URL", undefined, /TEAM_A_API_URL is required/],
    ["TEAM_B_API_URL", "http://10.0.0.5:8001", /TEAM_B_API_URL must use https/],
    ["SERVICE_JWT_PRIVATE_KEY", undefined, /SERVICE_JWT_PRIVATE_KEY is required/],
    ["SERVICE_JWT_PRIVATE_KEY", "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----", /PKCS8 PEM ES256/],
    ["SERVICE_JWT_KID", "", /SERVICE_JWT_KID is required/],
    ["SERVICE_JWT_ISSUER", undefined, /SERVICE_JWT_ISSUER is required/],
    ["SERVICE_JWT_TTL_SECONDS", "3600", /SERVICE_JWT_TTL_SECONDS/],
    ["STORAGE_PROVIDER", "s3", /STORAGE_PROVIDER is set/],
    ["HSTS_MAX_AGE", "abc", /HSTS_MAX_AGE must be/],
    ["HSTS_MAX_AGE", "0", /HSTS_MAX_AGE must be/],
  ])("rejects %s=%s", async (name, value, pattern) => {
    const report = await validateProductionEnv(goodEnv({ [name]: value }));
    expect(report.problems.join("\n")).toMatch(pattern);
  });

  it("rejects HSTS without an https AUTH_URL", async () => {
    const report = await validateProductionEnv(goodEnv({ AUTH_URL: "http://localhost:3000", HSTS_MAX_AGE: "300" }));
    expect(report.problems.join()).toMatch(/HSTS_MAX_AGE requires an https AUTH_URL/);
    expect((await validateProductionEnv(goodEnv({ HSTS_MAX_AGE: "31536000" }))).problems).toEqual([]);
  });

  it("never includes a setting's value in a problem message", async () => {
    const env = goodEnv({
      AUTH_SECRET: "tiny-leak-canary",
      MONGODB_URI: "redis://leak-canary-host",
      AUTH_URL: "http://leak-canary.example:3000",
      SERVICE_JWT_PRIVATE_KEY: "pem-leak-canary",
      TEAM_A_API_URL: "not a url leak-canary",
    });
    const report = await validateProductionEnv(env);
    expect(report.problems.length).toBeGreaterThanOrEqual(5);
    expect([...report.problems, ...report.warnings].join("\n")).not.toMatch(/leak-canary/);
  });
});

describe("parseHstsMaxAge", () => {
  it("parses only whole seconds in range", () => {
    expect(parseHstsMaxAge(undefined)).toBeNull();
    expect(parseHstsMaxAge(" ")).toBeNull();
    expect(parseHstsMaxAge("300")).toBe(300);
    expect(parseHstsMaxAge("63072000")).toBe(63_072_000);
    expect(parseHstsMaxAge("63072001")).toBeNaN();
    expect(parseHstsMaxAge("1e6")).toBeNaN();
    expect(parseHstsMaxAge("-5")).toBeNaN();
  });
});

describe("enforceProductionEnv", () => {
  afterEach(() => vi.restoreAllMocks());

  it("exits the process with code 1 on an unsafe production configuration, without printing values", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await enforceProductionEnv(goodEnv({ AUTH_SECRET: "leak-canary", USE_MOCK_TEAM_A: undefined }));
    expect(exit).toHaveBeenCalledWith(1);
    const printed = error.mock.calls.flat().join("\n");
    expect(printed).toMatch(/refusing to start/);
    expect(printed).not.toMatch(/leak-canary|pw-unit-test/);
  });

  it("does nothing in development, in tests, or during next build", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await enforceProductionEnv({ NODE_ENV: "development" });
    await enforceProductionEnv({ NODE_ENV: "test" });
    await enforceProductionEnv({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" });
    expect(exit).not.toHaveBeenCalled();
  });

  it("starts normally with a valid configuration", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await enforceProductionEnv(goodEnv());
    expect(exit).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join()).toMatch(/validated/);
  });
});
