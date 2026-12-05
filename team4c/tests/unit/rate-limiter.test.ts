import { afterEach, describe, expect, it } from "vitest";

import { createRateLimiter, resetRateLimitsForTests, takeRateLimit } from "@/lib/rateLimit";

/**
 * lib/rateLimit.ts — createRateLimiter() (Task 2) and the unchanged
 * takeRateLimit() used by /api/chat and /api/network-check. Every call
 * passes an explicit `now`, so nothing depends on real time.
 */

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;

afterEach(() => {
  resetRateLimitsForTests();
});

describe("createRateLimiter", () => {
  it("honours a configurable window: a 15-minute limiter still blocks after 1 minute, and frees up after 15", () => {
    const limiter = createRateLimiter({ windowMs: 15 * MINUTE });
    expect(limiter.take("k", 2, T0)).toBe(0);
    expect(limiter.take("k", 2, T0 + 1)).toBe(0);

    // A 60-second window would have expired by now; 15 minutes has not.
    const wait = limiter.take("k", 2, T0 + 2 * MINUTE);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBe(13 * 60); // seconds until the oldest attempt leaves the window

    expect(limiter.take("k", 2, T0 + 15 * MINUTE)).toBe(0);
  });

  it("keeps a separate counter store per limiter", () => {
    const a = createRateLimiter({ windowMs: MINUTE });
    const b = createRateLimiter({ windowMs: MINUTE });
    expect(a.take("same-key", 1, T0)).toBe(0);
    expect(a.take("same-key", 1, T0)).toBeGreaterThan(0);
    // The same key in another limiter is untouched.
    expect(b.take("same-key", 1, T0)).toBe(0);
  });

  it("clears a single key without affecting other keys", () => {
    const limiter = createRateLimiter({ windowMs: MINUTE });
    limiter.take("a", 1, T0);
    limiter.take("b", 1, T0);
    expect(limiter.take("a", 1, T0)).toBeGreaterThan(0);

    limiter.clear("a");

    expect(limiter.take("a", 1, T0)).toBe(0);
    expect(limiter.take("b", 1, T0)).toBeGreaterThan(0);
  });

  it("works as an overall backstop: one shared key limits every caller together", () => {
    const backstop = createRateLimiter({ windowMs: MINUTE });
    for (let i = 0; i < 3; i++) {
      expect(backstop.take("all", 3, T0 + i)).toBe(0);
    }
    expect(backstop.take("all", 3, T0 + 10)).toBeGreaterThan(0);
  });

  it("flooding one limiter with new keys never evicts another limiter's counters", () => {
    const victim = createRateLimiter({ windowMs: MINUTE, maxKeys: 5 });
    const flooded = createRateLimiter({ windowMs: MINUTE, maxKeys: 5 });
    victim.take("account", 1, T0);

    for (let i = 0; i < 1_000; i++) {
      flooded.take(`spoofed-${i}`, 1, T0);
    }

    // The victim's counter survived: still blocked.
    expect(victim.take("account", 1, T0)).toBeGreaterThan(0);
  });

  it("bounds memory inside one limiter by dropping its least recently used key", () => {
    const limiter = createRateLimiter({ windowMs: MINUTE, maxKeys: 2 });
    limiter.take("first", 1, T0);
    limiter.take("second", 1, T0);
    limiter.take("third", 1, T0); // evicts "first"
    expect(limiter.take("first", 1, T0)).toBe(0);
  });

  it("treats a limit of 0 (or less) as disabled", () => {
    const limiter = createRateLimiter({ windowMs: MINUTE });
    for (let i = 0; i < 100; i++) {
      expect(limiter.take("k", 0, T0)).toBe(0);
    }
    expect(limiter.take("k", -1, T0)).toBe(0);
  });

  it("falls back to a 60-second window for an invalid windowMs", () => {
    const limiter = createRateLimiter({ windowMs: -5 });
    limiter.take("k", 1, T0);
    expect(limiter.take("k", 1, T0 + MINUTE - 1)).toBeGreaterThan(0);
    expect(limiter.take("k", 1, T0 + MINUTE)).toBe(0);
  });
});

describe("takeRateLimit (existing /api/chat and /api/network-check limiter) is unchanged", () => {
  it("still uses a 60-second window and returns the seconds to wait", () => {
    expect(takeRateLimit("chat:u1", 2, T0)).toBe(0);
    expect(takeRateLimit("chat:u1", 2, T0 + 1_000)).toBe(0);
    expect(takeRateLimit("chat:u1", 2, T0 + 30_000)).toBe(30);
    expect(takeRateLimit("chat:u1", 2, T0 + 60_000)).toBe(0);
  });

  it("is not affected by limiters created with createRateLimiter", () => {
    const other = createRateLimiter({ windowMs: MINUTE });
    other.take("chat:u2", 1, T0);
    expect(takeRateLimit("chat:u2", 1, T0)).toBe(0);
  });

  it("resetRateLimitsForTests clears the default limiter and every created limiter", () => {
    const created = createRateLimiter({ windowMs: MINUTE });
    takeRateLimit("x", 1, T0);
    created.take("y", 1, T0);

    resetRateLimitsForTests();

    expect(takeRateLimit("x", 1, T0)).toBe(0);
    expect(created.take("y", 1, T0)).toBe(0);
  });
});
