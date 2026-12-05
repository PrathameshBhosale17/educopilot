import os from "node:os";
// Task 10 — start the production build with an npm script and report the actual listening interfaces,
// health responses and security headers. Throwaway secrets only, in memory; nothing secret is printed.
import { spawn, execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const [BUILD, SCRIPT, PORT, AUTH_URL] = process.argv.slice(2);
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MONGODB_URI|AUTH_|SERVICE_JWT_|USE_MOCK_|TEAM_[AB]_|STORAGE_|HSTS_)/.test(k))),
  NODE_ENV: "production", PORT,
  MONGODB_URI: "mongodb://127.0.0.1:27199/t10_bind?directConnection=true",
  AUTH_SECRET: randomBytes(32).toString("base64url"), AUTH_URL: AUTH_URL || "http://localhost:3000",
  USE_MOCK_TEAM_A: "false", USE_MOCK_TEAM_B: "false",
  TEAM_A_API_URL: "http://127.0.0.1:8001", TEAM_B_API_URL: "http://127.0.0.1:8001",
  SERVICE_JWT_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  SERVICE_JWT_KID: "t10", SERVICE_JWT_ISSUER: "t10", SERVICE_JWT_TTL_SECONDS: "300",
};
const child = spawn("cmd.exe", ["/c", "npm", "run", SCRIPT], { cwd: BUILD, env, stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = false;
for (let i = 0; i < 60 && !ok; i++) { await sleep(500); try { ok = (await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok; } catch {} }
const lan = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address);
const netstat = [];
for (const host of ["127.0.0.1", ...lan]) {
  let reach = "unreachable";
  try { const r = await fetch(`http://${host}:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }); reach = `reachable (HTTP ${r.status})`; } catch {}
  netstat.push(`${host === "127.0.0.1" ? "loopback" : "LAN address #" + (lan.indexOf(host) + 1)}: ${reach}`);
}
const v6 = [];
const live = await fetch(`http://127.0.0.1:${PORT}/api/health`);
const ready = await fetch(`http://127.0.0.1:${PORT}/api/health?ready=1`);
const csrf = await fetch(`http://127.0.0.1:${PORT}/api/auth/csrf`);
const cookieAttrs = (csrf.headers.getSetCookie?.() ?? []).map((c) => { const [pair, ...a] = c.split(";"); return pair.split("=")[0] + " ; " + a.map((x) => x.trim().split("=")[0]).join(", "); });
const login = await fetch(`http://127.0.0.1:${PORT}/login`);
console.log(JSON.stringify({
  script: SCRIPT, started: ok, listening: [...netstat, ...v6],
  health: { status: live.status, body: await live.text() }, ready: { status: ready.status, body: await ready.text() },
  csrfCookies: cookieAttrs, loginHeaders: Object.fromEntries(["strict-transport-security", "content-security-policy", "x-frame-options",
    "x-content-type-options", "referrer-policy", "x-powered-by"].map((h) => [h, login.headers.get(h)])),
}, null, 2));
try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
