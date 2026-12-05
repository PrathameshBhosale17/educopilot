import { randomBytes } from "crypto";

import { takeRateLimit } from "@/lib/rateLimit";

/**
 * GET /api/network-check — lightweight connectivity probe for the client-side
 * Network Intelligence monitor (lib/networkMonitor.ts).
 *
 * Why a dedicated endpoint: the app has no existing health endpoint, and
 * reusing a real API route would either touch MongoDB/auth (skewing the
 * latency figure and adding load) or return user data. This handler does
 * no auth, no database access, no logging, and reads nothing from the
 * request beyond the `payload` query flag — no personal information is
 * involved in measuring the network.
 *
 *   GET /api/network-check                    → tiny JSON (latency probe)
 *   GET /api/network-check?payload=bandwidth  → exactly 128 KiB of bytes
 *
 * The bandwidth payload is random bytes (generated once per server
 * instance) so transparent gzip/brotli compression can't shrink it and
 * inflate the measured throughput. Responses are never cached.
 */

export const dynamic = "force-dynamic";

// Not exported: Route Handler modules may only export handlers/config.
const BANDWIDTH_PAYLOAD_BYTES = 128 * 1024;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

let bandwidthPayload: Uint8Array | null = null;

function getBandwidthPayload(): Uint8Array {
  if (!bandwidthPayload) {
    bandwidthPayload = new Uint8Array(randomBytes(BANDWIDTH_PAYLOAD_BYTES));
  }
  return bandwidthPayload;
}

/*
 * Integration addition (not in the original Team 4C route): lightweight
 * per-client rate limiting, reusing the existing in-memory limiter
 * (lib/rateLimit.ts, the same one /api/chat uses). Normal monitoring needs
 * far less: 2 tiny probes per check (checks >= 5 s apart, normally every
 * 45 s) and the 128 KiB sample at most once per 3 min automatically, plus
 * one per manual "Check connection". Over the limit the route answers 429,
 * which the client already treats correctly: lib/networkMonitor.ts counts
 * any HTTP status as a completed round trip (never as a network failure),
 * and a non-OK bandwidth response simply yields no measurement.
 *
 * Client key: the first X-Forwarded-For / X-Real-IP address when a proxy
 * supplies one, else one shared local bucket. The key is held in memory
 * only for the 60 s window and is never logged. Limits per minute:
 * NETWORK_CHECK_RATE_LIMIT_PER_MINUTE (default 120 probes; 0 disables) and
 * NETWORK_CHECK_BANDWIDTH_LIMIT_PER_MINUTE (default 12 samples; 0 disables).
 * Under Vitest (NODE_ENV=test) both default to 0, like the chat limiter.
 */
function limitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return process.env.NODE_ENV === "test" ? 0 : fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const realIp = request.headers.get("x-real-ip")?.trim();
  return (forwarded || realIp || "local").slice(0, 64);
}

function tooManyRequests(retryAfterSeconds: number): Response {
  return Response.json(
    { ok: false },
    { status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": String(retryAfterSeconds) } }
  );
}

export function GET(request: Request) {
  const mode = new URL(request.url).searchParams.get("payload");
  const client = clientKey(request);

  const probeWait = takeRateLimit(
    `network-check:${client}`,
    limitFromEnv("NETWORK_CHECK_RATE_LIMIT_PER_MINUTE", 120)
  );
  if (probeWait > 0) {
    return tooManyRequests(probeWait);
  }

  if (mode === "bandwidth") {
    const bandwidthWait = takeRateLimit(
      `network-check-bandwidth:${client}`,
      limitFromEnv("NETWORK_CHECK_BANDWIDTH_LIMIT_PER_MINUTE", 12)
    );
    if (bandwidthWait > 0) {
      return tooManyRequests(bandwidthWait);
    }
    return new Response(getBandwidthPayload().slice(), {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(BANDWIDTH_PAYLOAD_BYTES),
      },
    });
  }

  return Response.json({ ok: true }, { headers: NO_STORE_HEADERS });
}
