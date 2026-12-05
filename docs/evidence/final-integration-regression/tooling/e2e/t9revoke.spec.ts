import { test, type Browser, type BrowserContext, type Cookie } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 9 — session revocation: single process vs two production instances (:3000 and :3001, same build, same
 * AUTH_SECRET and MongoDB), with MongoDB outages via the Task 8 fault proxy (both instances connect through it;
 * the real MongoDB service is never touched). Stale cookie copies are kept IN MEMORY only. Records statuses only.
 * The spec pauses on <OUT>/restart-done.flag while the :3000 instance is restarted externally.
 */
const OUT = process.env.T9_OUT!;
const PASSWORD = "E2E-test-password-1";
const U = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const A = "http://localhost:3000", B = "http://localhost:3001";
const control = (p: string) => fetch(`http://127.0.0.1:27019${p}`).then((r) => r.json());
type R = { id: string; scope: string; check: string; result: "Passed" | "Failed" | "Observation"; detail?: unknown };
const results: R[] = [];
const accounts: string[] = [];
const save = () => fs.writeFileSync(path.join(OUT, "revocation-results.json"), JSON.stringify({ accounts, results }, null, 2));
const rec = (id: string, scope: string, check: string, ok: boolean | "Observation", detail?: unknown) => {
  results.push({ id, scope, check, result: ok === "Observation" ? "Observation" : ok ? "Passed" : "Failed", detail });
  console.log(`${results[results.length - 1].result.padEnd(11)} ${id} ${check}`);
  save();
};
async function signup(browser: Browser, email: string) {
  const ctx = await browser.newContext({ baseURL: A });
  const p = await ctx.newPage();
  await p.goto("/signup");
  await p.getByLabel("Name").fill("E2E t9 revoke");
  await p.getByLabel("Email").fill(email);
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByLabel("Confirm password").fill(PASSWORD);
  await p.getByRole("button", { name: "Sign up" }).click();
  await p.waitForURL(/\/(dashboard|login)/, { timeout: 60_000 });
  await ctx.close();
}
async function login(browser: Browser, base: string, email: string) {
  const ctx = await browser.newContext({ baseURL: base });
  const p = await ctx.newPage();
  await p.goto("/login");
  await p.getByLabel("Email").fill(email);
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Log in" }).click();
  await p.waitForURL("/dashboard", { timeout: 30_000 });
  return { ctx, page: p };
}
async function logout(ctx: BrowserContext, navigate = true) {
  const p = ctx.pages()[0];
  if (navigate) await p.goto("/dashboard");
  await p.getByRole("button", { name: "Open user menu" }).click();
  await p.getByRole("menuitem", { name: "Log out" }).click();
  await p.waitForURL((u) => !u.pathname.startsWith("/dashboard"), { timeout: 30_000 });
}
const sessionCopy = async (ctx: BrowserContext) => (await ctx.cookies()).filter((c) => /session-token/.test(c.name));
async function probeWith(browser: Browser, base: string, cookies: Cookie[]) {
  const ctx = await browser.newContext({ baseURL: base });
  await ctx.addCookies(cookies);
  const s = await ctx.request.get("/api/auth/session", { timeout: 30_000 }).catch(() => null);
  let user = false;
  try { user = !!(await s?.json())?.user; } catch { user = false; }
  const api = await ctx.request.get("/api/workspaces", { timeout: 30_000 }).catch(() => null);
  const dash = await ctx.request.get("/dashboard", { maxRedirects: 0, timeout: 30_000 }).catch(() => null);
  const r = { authenticated: user, api: api?.status() ?? "no response", dashboard: dash?.status() ?? "no response" };
  await ctx.close();
  return r;
}
const rejected = (r: { authenticated: boolean; api: unknown; dashboard: unknown }) => !r.authenticated && r.api === 401 && r.dashboard === 307;
const dataAccess = (r: { api: unknown }) => r.api === 200;

test.describe.configure({ mode: "serial" });
test.setTimeout(1_800_000);

test("revocation: single process and two instances", async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await control("/up");
  for (let i = 1; i <= 4; i++) { const e = `e2e-t9rev${i}-${U}@example.test`; accounts.push(e); await signup(browser, e); }
  save();

  // M1 (MongoDB up) logout on A; a stale copy is rejected on A and on B (B learns it from MongoDB)
  let s = await login(browser, A, accounts[0]);
  let copy = await sessionCopy(s.ctx);
  await logout(s.ctx);
  rec("M1a", "single process", "Logout on instance A: stale copy rejected on A", rejected(await probeWith(browser, A, copy)), await probeWith(browser, A, copy));
  rec("M1b", "two instances", "Logout on instance A: stale copy rejected on instance B (revocation shared via MongoDB)", rejected(await probeWith(browser, B, copy)), await probeWith(browser, B, copy));
  const copyM1 = copy;
  await s.ctx.close();

  // M2 other sessions of the same user are unaffected; a new login after logout works
  const s1 = await login(browser, A, accounts[1]);
  const s2 = await login(browser, B, accounts[1]);
  const c1 = await sessionCopy(s1.ctx);
  await logout(s1.ctx);
  const other = await probeWith(browser, A, await sessionCopy(s2.ctx));
  rec("M2a", "both", "Logging out one session does not end the same user's other session (other device)", other.authenticated && dataAccess(other), other);
  const s3 = await login(browser, A, accounts[1]);
  const fresh = await probeWith(browser, B, await sessionCopy(s3.ctx));
  rec("M2b", "both", "A new login after logout gets a fresh, working session (on either instance)", fresh.authenticated && dataAccess(fresh), fresh);
  rec("M2c", "both", "The logged-out (old) session stays rejected on both instances", rejected(await probeWith(browser, A, c1)) && rejected(await probeWith(browser, B, c1)));
  for (const c of [s1, s2, s3]) await c.ctx.close();

  // M3 logout on A during a MongoDB outage (revocation cannot be persisted)
  s = await login(browser, A, accounts[2]);
  copy = await sessionCopy(s.ctx);
  const valid = await login(browser, A, accounts[3]);
  await s.page.goto("/dashboard");                     // page loaded BEFORE the outage (realistic: user clicks Log out on an open page)
  await control("/down");
  let loggedOutDuringOutage = true;
  await logout(s.ctx, false).catch(() => { loggedOutDuringOutage = false; });
  rec("M3-pre", "harness", "Log out clicked during the outage on an already-open page (sign-out request reached the server)", loggedOutDuringOutage);
  const m3a = await probeWith(browser, A, copy);
  rec("M3a", "single process", "Logout on A during the outage: stale copy rejected on A (in-memory revocation)", rejected(m3a), m3a);
  const m3b = await probeWith(browser, B, copy);
  rec("M3b", "two instances", "Same stale copy on instance B during the outage (B cannot see A's memory; MongoDB unreachable)", rejected(m3b) ? true : "Observation",
    { ...m3b, note: "fail-open by design for unknown sessions during an outage; data routes need MongoDB" });
  const vd = await probeWith(browser, A, await sessionCopy(valid.ctx));
  rec("M3c", "single process", "A valid session during the outage is not signed out (no mass sign-out), and gets no data", vd.authenticated && !dataAccess(vd), vd);

  // M4 MongoDB recovers: was the outage-time revocation ever persisted?
  await control("/up");
  await new Promise((r) => setTimeout(r, 8000));
  const m4a = await probeWith(browser, A, copy);
  rec("M4a", "single process", "After recovery: stale copy still rejected on A (memory)", rejected(m4a), m4a);
  const m4b = await probeWith(browser, B, copy);
  rec("M4b", "two instances", "After recovery: stale copy rejected on instance B (requires the revocation to reach MongoDB)", rejected(m4b), m4b);
  const vr = await probeWith(browser, A, await sessionCopy(valid.ctx));
  rec("M4c", "single process", "Valid session recovers automatically after MongoDB returns (no restart)", vr.authenticated && dataAccess(vr), vr);

  // M5 restart of instance A (process memory lost)
  fs.writeFileSync(path.join(OUT, "restart-request.flag"), "restart :3000 now");
  const flag = path.join(OUT, "restart-done.flag");
  for (let i = 0; i < 600 && !fs.existsSync(flag); i++) await new Promise((r) => setTimeout(r, 1000));
  const m5 = await probeWith(browser, A, copy);
  rec("M5", "single process (restart)", "After instance A restarts: the outage-time logged-out copy is rejected on A", rejected(m5), m5);
  const m5b = await probeWith(browser, A, copyM1);
  rec("M5b", "single process (restart)", "Control: a logout persisted while MongoDB was up stays rejected after the restart", rejected(m5b), m5b);
  await s.ctx.close();
  await valid.ctx.close();
});
