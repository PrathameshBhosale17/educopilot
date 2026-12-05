import type { NextConfig } from "next";

/**
 * Integration audit fix (2026-10-29): baseline security headers on every
 * response, and no `X-Powered-By`. The CSP deliberately restricts only
 * framing, plugins, <base> and form targets; it does not restrict scripts,
 * styles or media, so Next.js, the YouTube player and PDF links keep
 * working unchanged.
 */
const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

/**
 * Task 10: optional app-level HSTS. The primary place for HSTS is the TLS reverse proxy (see
 * docs/Team4C_Production_Deployment_Hardening.md). As a backup the app emits it ONLY when
 * HSTS_MAX_AGE is a whole number of seconds (1..63072000) AND AUTH_URL is https -- both read at
 * BUILD time, because Next.js compiles headers into the build. No includeSubDomains / preload:
 * other subdomains have not been verified. lib/productionEnv.ts re-checks both at start time.
 */
function hstsHeader(): { key: string; value: string }[] {
  const raw = process.env.HSTS_MAX_AGE?.trim();
  if (!raw || !/^\d{1,9}$/.test(raw)) return [];
  const maxAge = Number(raw);
  if (maxAge < 1 || maxAge > 63_072_000) return [];
  let https = false;
  try {
    https = new URL(process.env.AUTH_URL ?? "").protocol === "https:";
  } catch {
    https = false;
  }
  return https ? [{ key: "Strict-Transport-Security", value: `max-age=${maxAge}` }] : [];
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: [...securityHeaders, ...hstsHeader()] }];
  },
};

export default nextConfig;
