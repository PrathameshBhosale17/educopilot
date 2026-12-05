// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET } from "@/app/api/network-check/route";
import { resetRateLimitsForTests } from "@/lib/rateLimit";

/**
 * Integration addition: lightweight rate limiting on the public
 * /api/network-check probe (the original Team 4C route had none). Under
 * Vitest the limits default to 0 (disabled), so these tests set them.
 */
function probe(query = "", headers: Record<string, string> = {}) {
  return GET(new Request(`http://localhost/api/network-check${query}`, { headers }));
}

describe("GET /api/network-check rate limiting", () => {
  beforeEach(() => {
    resetRateLimitsForTests();
    process.env.NETWORK_CHECK_RATE_LIMIT_PER_MINUTE = "3";
    process.env.NETWORK_CHECK_BANDWIDTH_LIMIT_PER_MINUTE = "1";
  });

  afterEach(() => {
    delete process.env.NETWORK_CHECK_RATE_LIMIT_PER_MINUTE;
    delete process.env.NETWORK_CHECK_BANDWIDTH_LIMIT_PER_MINUTE;
    resetRateLimitsForTests();
  });

  it("answers 429 with Retry-After and no-store once a client exceeds the probe limit", async () => {
    for (let i = 0; i < 3; i += 1) {
      expect(probe(`?_=${i}`).status).toBe(200);
    }
    const limited = probe("?_=4");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(limited.headers.get("Cache-Control")).toContain("no-store");
    expect(await limited.json()).toEqual({ ok: false });
  });

  it("limits the 128 KiB bandwidth payload separately and more tightly", () => {
    expect(probe("?payload=bandwidth").status).toBe(200);
    expect(probe("?payload=bandwidth").status).toBe(429);
    // Tiny latency probes from the same client still work.
    expect(probe("?_=1").status).toBe(200);
  });

  it("keeps separate buckets per forwarded client address", () => {
    for (let i = 0; i < 3; i += 1) {
      expect(probe("", { "x-forwarded-for": "203.0.113.5" }).status).toBe(200);
    }
    expect(probe("", { "x-forwarded-for": "203.0.113.5" }).status).toBe(429);
    expect(probe("", { "x-forwarded-for": "198.51.100.7, 10.0.0.1" }).status).toBe(200);
  });

  it("is disabled when the limit is set to 0", () => {
    process.env.NETWORK_CHECK_RATE_LIMIT_PER_MINUTE = "0";
    for (let i = 0; i < 10; i += 1) {
      expect(probe().status).toBe(200);
    }
  });
});
