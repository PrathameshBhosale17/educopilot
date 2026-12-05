/**
 * Integration audit fix (2026-10-29): a small in-memory, per-key sliding
 * window limiter for /api/chat (each chat request can hold the local model
 * for tens of seconds). Per server process only: enough for this single-node
 * demo; a multi-instance deployment would need a shared store.
 *
 * Limit: CHAT_RATE_LIMIT_PER_MINUTE (default 20; 0 disables). Under Vitest
 * (NODE_ENV=test) the default is 0 so existing route tests are unaffected;
 * tests of the limiter set the variable explicitly.
 *
 * Task 2 (authentication rate limiting): `createRateLimiter()` adds
 * independent limiters with their own window length and their OWN counter
 * store, so flooding one limiter with keys can never evict another
 * limiter's counters (each store's least-recently-used eviction only ever
 * touches its own keys). `takeRateLimit()` below is unchanged for its
 * existing callers (/api/chat, /api/network-check): same 60-second window,
 * same 10,000-key store, same return value.
 *
 * Limits of this design, stated plainly:
 * - Counters live in this server process's memory. They are NOT shared
 *   between processes or instances, so they give no cross-instance
 *   protection, and they reset whenever the server restarts (and when the
 *   dev server reloads this module).
 * - A limiter keeps at most `maxKeys` keys; beyond that its least recently
 *   used key is dropped, which bounds memory but means a flood of new keys
 *   can reset older counters IN THE SAME limiter. A single-key limiter
 *   (an overall backstop) cannot be flushed this way.
 */
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_KEYS = 10_000;

export interface RateLimiter {
  /** Records one request for `key`; returns seconds to wait when over `limit`, else 0. `limit <= 0` disables. */
  take(key: string, limit: number, now?: number): number;
  /** Forgets every recorded request for `key` (e.g. after a successful sign-in). */
  clear(key: string): void;
  /** Forgets everything in this limiter. */
  reset(): void;
}

export interface RateLimiterOptions {
  windowMs?: number;
  maxKeys?: number;
}

const allLimiters = new Set<RateLimiter>();

/** A sliding-window limiter with its own window length and its own counter store. */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const windowMs = positiveInteger(options.windowMs, DEFAULT_WINDOW_MS);
  const maxKeys = positiveInteger(options.maxKeys, DEFAULT_MAX_KEYS);
  const hits = new Map<string, number[]>();

  const limiter: RateLimiter = {
    take(key, limit, now = Date.now()) {
      if (limit <= 0) {
        return 0;
      }
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
      }
      recent.push(now);
      hits.delete(key); // re-insert so the Map stays in least-recently-used order
      hits.set(key, recent);
      if (hits.size > maxKeys) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
      return 0;
    },
    clear(key) {
      hits.delete(key);
    },
    reset() {
      hits.clear();
    },
  };
  allLimiters.add(limiter);
  return limiter;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

// The original shared limiter used by /api/chat and /api/network-check.
const defaultLimiter = createRateLimiter({ windowMs: DEFAULT_WINDOW_MS, maxKeys: DEFAULT_MAX_KEYS });

export function chatRateLimitPerMinute(): number {
  const raw = process.env.CHAT_RATE_LIMIT_PER_MINUTE;
  if (raw === undefined || raw.trim() === "") {
    return process.env.NODE_ENV === "test" ? 0 : 20;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 20;
}

/** Records one request for `key`; returns seconds to wait when over the limit, else 0. */
export function takeRateLimit(key: string, limit: number, now: number = Date.now()): number {
  return defaultLimiter.take(key, limit, now);
}

/** Clears every limiter, including those made by createRateLimiter(). */
export function resetRateLimitsForTests(): void {
  for (const limiter of allLimiters) {
    limiter.reset();
  }
}
