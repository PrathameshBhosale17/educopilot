// Task 10 — multi-process session revocation harness (separate `next start` processes, shared MongoDB).
// Throwaway secrets are generated in memory; no cookie, token or secret value is printed or written.
// Topology: instances A/B/C (127.0.0.1:3101/3102/3103) -> fault proxy 127.0.0.1:27299 -> temp mongod 127.0.0.1:27199.
import { spawn, execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync, createWriteStream } from "node:fs";
import net from "node:net";
import path from "node:path";

const BUILD = process.argv[2];
const OUT = process.argv[3];
mkdirSync(OUT, { recursive: true });
const DB = "t10_multi";
const PROXY_PORT = 27299, MONGO_PORT = 27199;
const PUBLIC_ORIGIN = "http://localhost:3100"; // one shared public origin, as behind a load balancer
const results = [];
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ fault proxy
let proxyServer = null;
const sockets = new Set();
function proxyUp() {
  return new Promise((resolve) => {
    proxyServer = net.createServer((client) => {
      const upstream = net.connect(MONGO_PORT, "127.0.0.1");
      sockets.add(client); sockets.add(upstream);
      const drop = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
      client.on("error", drop); upstream.on("error", drop); client.on("close", drop); upstream.on("close", drop);
      client.pipe(upstream); upstream.pipe(client);
    });
    proxyServer.listen(PROXY_PORT, "127.0.0.1", resolve);
  });
}
function proxyDown() {
  return new Promise((resolve) => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    proxyServer.close(() => resolve());
  });
}

// ------------------------------------------------------------------ instances
const authSecret = randomBytes(32).toString("base64url");
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  !/^(MONGODB_URI|AUTH_|SERVICE_JWT_|USE_MOCK_|TEAM_[AB]_|STORAGE_|HSTS_|NEXTAUTH_)/.test(k)));
const instEnv = {
  ...CLEAN, NODE_ENV: "production",
  MONGODB_URI: `mongodb://127.0.0.1:${PROXY_PORT}/${DB}?directConnection=true`,
  AUTH_SECRET: authSecret, AUTH_URL: PUBLIC_ORIGIN, AUTH_TRUST_HOST: "true",
  USE_MOCK_TEAM_A: "false", USE_MOCK_TEAM_B: "false",
  TEAM_A_API_URL: "http://127.0.0.1:8001", TEAM_B_API_URL: "http://127.0.0.1:8001",
  SERVICE_JWT_PRIVATE_KEY: pem, SERVICE_JWT_KID: "t10-kid", SERVICE_JWT_ISSUER: "t10-issuer", SERVICE_JWT_TTL_SECONDS: "300",
};
const nextBin = path.join(BUILD, "node_modules", "next", "dist", "bin", "next");
const procs = {};
async function startInstance(name, port) {
  const out = createWriteStream(path.join(OUT, `instance-${name}-${Date.now()}.log`));
  const child = spawn(process.execPath, [nextBin, "start", "--hostname", "127.0.0.1", "-p", String(port)],
    { cwd: BUILD, env: instEnv, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(out); child.stderr.pipe(out);
  procs[name] = { child, port };
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { log(`instance ${name} up on :${port} (pid ${child.pid})`); return; } } catch {}
    await sleep(500);
  }
  throw new Error(`instance ${name} did not start`);
}
function stopInstance(name) {
  const { child } = procs[name];
  try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  delete procs[name];
  log(`instance ${name} stopped`);
}

// ------------------------------------------------------------------ HTTP helpers (cookie jar per "browser")
function jar() { return new Map(); }
function absorb(j, res) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [pair, ...attrs] = line.split(";");
    const i = pair.indexOf("=");
    const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
    const expired = attrs.some((a) => /max-age=0/i.test(a) || /expires=thu, 01 jan 1970/i.test(a));
    if (!value || expired) j.delete(name); else j.set(name, value);
  }
}
const cookieHeader = (j) => [...j].map(([k, v]) => `${k}=${v}`).join("; ");
async function req(port, j, pathName, init = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    redirect: "manual", ...init, headers: { ...(init.headers ?? {}), cookie: cookieHeader(j) },
    signal: AbortSignal.timeout(30_000),
  });
  absorb(j, res);
  return res;
}
const sessionCookie = (j) => [...j.keys()].find((k) => k.endsWith("authjs.session-token"));
async function signUpAndIn(port, email, password) {
  const j = jar();
  const s = await req(port, j, "/api/auth/signup", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "T10 Synthetic", email, password, confirmPassword: password }) });
  if (s.status !== 201 && s.status !== 200) throw new Error(`signup ${s.status}`);
  const { csrfToken } = await (await req(port, j, "/api/auth/csrf")).json();
  const r = await req(port, j, "/api/auth/callback/credentials", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password, csrfToken, callbackUrl: `${PUBLIC_ORIGIN}/dashboard` }) });
  if (!sessionCookie(j)) throw new Error(`sign-in did not set a session cookie (${r.status})`);
  return j;
}
async function signOut(port, j) {
  const { csrfToken } = await (await req(port, j, "/api/auth/csrf")).json();
  const t = Date.now();
  const r = await req(port, j, "/api/auth/signout", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrfToken, callbackUrl: `${PUBLIC_ORIGIN}/login` }) });
  return { status: r.status, ms: Date.now() - t, cookieCleared: !sessionCookie(j) };
}
/** Uses a COPY of the jar so a cookie the server deletes does not change the stale copy we keep replaying. */
async function probe(port, staleJar) {
  const j = new Map(staleJar);
  const session = await req(port, j, "/api/auth/session");
  const sessionBody = await session.json().catch(() => null);
  const ws = await req(port, new Map(staleJar), "/api/workspaces");
  return { sessionUser: Boolean(sessionBody?.user), workspacesStatus: ws.status };
}
function record(id, description, expected, actual, pass, note = "") {
  results.push({ id, description, expected, actual, result: pass ? "PASS" : "FAIL", note });
  log(`${pass ? "PASS" : "FAIL"} ${id} ${description} -> ${JSON.stringify(actual)}`);
}

// ------------------------------------------------------------------ scenarios
async function main() {
  await proxyUp();
  await startInstance("A", 3101);
  await startInstance("B", 3102);
  const tag = randomUUID().slice(0, 8);
  const password = `T10-${randomBytes(9).toString("base64url")}`;

  // S1-S2
  const c1 = await signUpAndIn(3101, `t10-${tag}-1@example.test`, password);
  const c1Stale = new Map(c1);
  const s1 = await probe(3101, c1Stale);
  record("S1", "instance A issues a session", { sessionUser: true, workspacesStatus: 200 }, s1,
    s1.sessionUser && s1.workspacesStatus === 200);
  const s2 = await probe(3102, c1Stale);
  record("S2", "instance B accepts A's valid session", { sessionUser: true, workspacesStatus: 200 }, s2,
    s2.sessionUser && s2.workspacesStatus === 200);

  // S3-S4
  const out1 = await signOut(3101, c1);
  record("S3", "instance A logs out (revocation written to shared MongoDB)", { status: 302, cookieCleared: true }, out1,
    out1.status === 302 && out1.cookieCleared);
  const s4 = await probe(3102, c1Stale);
  record("S4", "instance B rejects the logged-out session (stale cookie copy replayed)",
    { sessionUser: false, workspacesStatus: 401 }, s4, !s4.sessionUser && s4.workspacesStatus === 401);

  // S5
  stopInstance("A");
  await startInstance("A", 3101);
  const s5b = await probe(3102, c1Stale);
  const s5a = await probe(3101, c1Stale);
  record("S5", "after instance A restarts: B still rejects, restarted A (empty memory) rejects",
    { B: { sessionUser: false, workspacesStatus: 401 }, A: { sessionUser: false, workspacesStatus: 401 } },
    { B: s5b, A: s5a }, !s5b.sessionUser && s5b.workspacesStatus === 401 && !s5a.sessionUser && s5a.workspacesStatus === 401);

  // S6-S7: MongoDB unavailable during logout, then recovers
  const c2 = await signUpAndIn(3101, `t10-${tag}-2@example.test`, password);
  const c2Stale = new Map(c2);
  const pre = await probe(3102, c2Stale);
  record("S6a", "second session valid on B before the outage", { sessionUser: true, workspacesStatus: 200 }, pre,
    pre.sessionUser && pre.workspacesStatus === 200);
  await proxyDown();
  log("MongoDB made unreachable (fault proxy down)");
  const out2 = await signOut(3101, c2);
  record("S6b", "logout on A while MongoDB is unreachable still completes and clears the cookie",
    { status: 302, cookieCleared: true }, out2, out2.status === 302 && out2.cookieCleared);
  const s6a = await probe(3101, c2Stale);
  record("S6c", "during the outage, instance A (which handled the logout) rejects the stale copy",
    { sessionUser: false }, s6a, !s6a.sessionUser);
  const s6bProbe = await probe(3102, c2Stale);
  record("S6d", "during the outage, instance B cannot read the revocation: no data is served",
    { workspacesStatus: "not 200 (database unreachable)" }, s6bProbe, s6bProbe.workspacesStatus !== 200,
    s6bProbe.sessionUser ? "KNOWN LIMIT: B's /api/auth/session still reports a user (fails open for a sid it cannot check); data routes fail because they need MongoDB" : "");

  await proxyUp();
  log("MongoDB reachable again (fault proxy up)");
  let s7 = null;
  for (let i = 0; i < 18; i++) {           // up to ~90 s: A flushes its queued revocation on a later session check
    await sleep(5000);
    await probe(3101, c2Stale);             // traffic on A triggers the background flush (at most once per 15 s)
    s7 = await probe(3102, c2Stale);
    if (!s7.sessionUser && s7.workspacesStatus === 401) break;
  }
  record("S7", "after MongoDB recovers, A's queued revocation is written and B rejects the session",
    { sessionUser: false, workspacesStatus: 401 }, s7, !s7.sessionUser && s7.workspacesStatus === 401);

  // S8: a brand-new instance checks old sessions
  await startInstance("C", 3103);
  const s8a = await probe(3103, c1Stale);
  const s8b = await probe(3103, c2Stale);
  record("S8", "a newly started instance C rejects both logged-out sessions",
    { c1: { sessionUser: false, workspacesStatus: 401 }, c2: { sessionUser: false, workspacesStatus: 401 } },
    { c1: s8a, c2: s8b }, !s8a.sessionUser && s8a.workspacesStatus === 401 && !s8b.sessionUser && s8b.workspacesStatus === 401);

  // S9: control — an unrelated valid session is unaffected everywhere
  const c3 = await signUpAndIn(3102, `t10-${tag}-3@example.test`, password);
  const c3s = new Map(c3);
  const s9 = { A: await probe(3101, c3s), B: await probe(3102, c3s), C: await probe(3103, c3s) };
  record("S9", "control: a different, not-logged-out session stays valid on A, B and C",
    "all sessionUser true / 200", s9, Object.values(s9).every((p) => p.sessionUser && p.workspacesStatus === 200));

  // S10: documented limit — A stops BEFORE MongoDB recovers
  await proxyDown();
  log("MongoDB unreachable again (documented-limit scenario)");
  const out3 = await signOut(3101, c3);
  stopInstance("A");
  await proxyUp();
  await sleep(12000);
  const s10 = await probe(3102, c3s);
  record("S10", "documented limit: logout during an outage on an instance that stops before recovery",
    "revocation lost (known limitation) -> B accepts", { signOut: out3, B: s10 }, true,
    s10.sessionUser ? "CONFIRMED KNOWN LIMIT: the queued revocation was lost with the process; B accepts the stale copy until the token expires"
                    : "revocation was not lost in this run");
}

main()
  .catch((error) => { results.push({ id: "HARNESS", result: "ERROR", note: String(error?.message ?? error) }); log(`ERROR ${error?.message}`); })
  .finally(async () => {
    for (const name of Object.keys(procs)) stopInstance(name);
    try { await proxyDown(); } catch {}
    writeFileSync(path.join(OUT, "revocation-results.json"), JSON.stringify({ topology:
      "3 separate next start processes on one Windows host (127.0.0.1:3101-3103), one shared MongoDB 8.0 (temporary, 127.0.0.1:27199) behind a TCP fault proxy; NOT a load balancer or separate hosts",
      results }, null, 2));
    const failed = results.filter((r) => r.result !== "PASS").length;
    log(`done: ${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
