import { importPKCS8 } from "jose";

/**
 * Task 10 — production environment validation, run once at server start (instrumentation.ts).
 *
 * `next start` (NODE_ENV=production) refuses to serve when the configuration is unsafe or would silently
 * fall back to development behaviour: mock Team A/B services, an `http://localhost` AUTH_URL fallback, a
 * missing or short AUTH_SECRET, or an unimplemented STORAGE_PROVIDER. Problems name variables only —
 * never their values, so secrets cannot reach logs. `next dev` and tests are not affected.
 */

export const MIN_AUTH_SECRET_LENGTH = 32;
export const MAX_HSTS_MAX_AGE = 63_072_000; // two years

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Env = Record<string, string | undefined>;

export interface ProductionEnvReport {
  problems: string[];
  warnings: string[];
}

function present(env: Env, name: string): string | null {
  const value = env[name];
  return value !== undefined && value.trim() !== "" ? value.trim() : null;
}

/** http(s) URL check; plain http only for loopback hosts. Returns a problem (no value) or null. */
function checkUrl(env: Env, name: string, { originOnly }: { originOnly: boolean }): string | null {
  const raw = present(env, name);
  if (!raw) return `${name} is required`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${name} must be an absolute http(s) URL`;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return `${name} must use https`;
  if (url.username || url.password) return `${name} must not contain credentials`;
  if (originOnly && (url.pathname !== "/" || url.search || url.hash)) {
    return `${name} must be an origin only (scheme://host[:port])`;
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return `${name} must use https (plain http is allowed only for loopback hosts)`;
  }
  return null;
}

export function isHttpsUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Parses HSTS_MAX_AGE. Returns the max-age in seconds, null when unset, or NaN when invalid.
 * Read by next.config.ts at BUILD time and validated again here at start time.
 */
export function parseHstsMaxAge(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  if (!/^\d{1,9}$/.test(raw.trim())) return Number.NaN;
  const value = Number(raw.trim());
  return value >= 1 && value <= MAX_HSTS_MAX_AGE ? value : Number.NaN;
}

export async function validateProductionEnv(env: Env): Promise<ProductionEnvReport> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const add = (problem: string | null) => {
    if (problem) problems.push(problem);
  };

  const mongo = present(env, "MONGODB_URI");
  if (!mongo) problems.push("MONGODB_URI is required");
  else if (!/^mongodb(\+srv)?:\/\//.test(mongo)) problems.push("MONGODB_URI must be a mongodb:// or mongodb+srv:// URI");

  const secret = present(env, "AUTH_SECRET");
  if (!secret) problems.push("AUTH_SECRET is required");
  else if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    problems.push(`AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters (generate one with: npx auth secret)`);
  }

  // AUTH_URL fixes the public origin: Auth.js then ignores X-Forwarded-Host/-Proto, and the
  // session cookie is `__Secure-` / Secure exactly when this is https.
  add(checkUrl(env, "AUTH_URL", { originOnly: true }));

  for (const team of ["A", "B"] as const) {
    if (env[`USE_MOCK_TEAM_${team}`] !== "false") {
      problems.push(`USE_MOCK_TEAM_${team} must be "false" in production (mock services are for development only)`);
    }
    add(checkUrl(env, `TEAM_${team}_API_URL`, { originOnly: false }));
  }

  for (const name of ["SERVICE_JWT_KID", "SERVICE_JWT_ISSUER"]) {
    if (!present(env, name)) problems.push(`${name} is required`);
  }
  const privateKey = present(env, "SERVICE_JWT_PRIVATE_KEY");
  if (!privateKey) {
    problems.push("SERVICE_JWT_PRIVATE_KEY is required");
  } else {
    try {
      await importPKCS8(privateKey, "ES256");
    } catch {
      problems.push("SERVICE_JWT_PRIVATE_KEY must be a PKCS8 PEM ES256 (P-256) private key");
    }
  }
  const ttl = present(env, "SERVICE_JWT_TTL_SECONDS");
  if (ttl && !(/^\d+$/.test(ttl) && Number(ttl) >= 30 && Number(ttl) <= 300)) {
    problems.push("SERVICE_JWT_TTL_SECONDS must be a whole number from 30 to 300 (the backend accepts at most 300)");
  }

  if (present(env, "STORAGE_PROVIDER")) {
    problems.push("STORAGE_PROVIDER is set, but no object-storage integration is implemented; leave it unset");
  } else {
    warnings.push(
      "uploads are stored on this server's local disk (.local-uploads): run exactly one frontend instance on one host and back that folder up"
    );
  }

  const hsts = parseHstsMaxAge(env.HSTS_MAX_AGE);
  if (Number.isNaN(hsts)) problems.push(`HSTS_MAX_AGE must be a whole number of seconds from 1 to ${MAX_HSTS_MAX_AGE}`);
  else if (hsts !== null && !isHttpsUrl(env.AUTH_URL)) problems.push("HSTS_MAX_AGE requires an https AUTH_URL");

  return { problems, warnings };
}

/** Called from instrumentation.ts (Node.js runtime only). Exits the process on an unsafe production config. */
export async function enforceProductionEnv(env: Env = process.env): Promise<void> {
  if (env.NODE_ENV !== "production" || env.NEXT_PHASE === "phase-production-build") return;
  const { problems, warnings } = await validateProductionEnv(env);
  for (const warning of warnings) console.warn(`[startup] warning: ${warning}`);
  if (problems.length > 0) {
    console.error(
      `[startup] refusing to start: unsafe production configuration\n${problems.map((p) => `  - ${p}`).join("\n")}`
    );
    process.exit(1);
  }
  console.log("[startup] production configuration validated");
}
