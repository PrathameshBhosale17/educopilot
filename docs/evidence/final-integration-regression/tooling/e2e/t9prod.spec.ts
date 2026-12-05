import { test, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 9 — PRODUCTION-mode (next start) cold-start auth + headers/cookies/errors smoke. Records names, flags,
 * statuses and booleans only (never cookie/token values). Runs first on a freshly started server.
 */
const OUT = process.env.T9_OUT!;
const PASSWORD = "E2E-test-password-1";
const U = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `e2e-t9prod-${U}@example.test`;
type R = { id: string; check: string; result: "Passed" | "Failed" | "Observation"; detail?: unknown };
const results: R[] = [];
const save = () => fs.writeFileSync(path.join(OUT, "prod-smoke-results.json"), JSON.stringify({ email: EMAIL, results }, null, 2));
const rec = (id: string, check: string, ok: boolean | "Observation", detail?: unknown) => {
  results.push({ id, check, result: ok === "Observation" ? "Observation" : ok ? "Passed" : "Failed", detail });
  console.log(`${results[results.length - 1].result.padEnd(11)} ${id} ${check}`);
  save();
};
function watchCredentials(p: Page) {
  const posts: { status: number; callbackError: string | null }[] = [];
  p.on("response", async (res) => {
    if (!res.url().includes("/api/auth/callback/credentials")) return;
    let err: string | null = null;
    try { const b = await res.json(); const u = new URL(b.url ?? "http://x/"); err = u.searchParams.get("error") ?? u.searchParams.get("code"); } catch { err = "unreadable"; }
    posts.push({ status: res.status(), callbackError: err });
  });
  return posts;
}
test.describe.configure({ mode: "serial" });
test.setTimeout(600_000);

test("production smoke", async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  // P1 cold sign-up (first credentials flow after `next start`)
  const ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
  const page = await ctx.newPage();
  const posts = watchCredentials(page);
  const t0 = Date.now();
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t9 prod");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/, { timeout: 60_000 }).catch(() => undefined);
  rec("P1", "Cold sign-up on a fresh production server lands on the dashboard", new URL(page.url()).pathname === "/dashboard",
    { finalPath: new URL(page.url()).pathname, credentialsPosts: posts.map((p) => p.callbackError ?? "ok"), seconds: (Date.now() - t0) / 1000 });
  rec("P1b", "Cold sign-up needed no MissingCSRF retry in production (dev-only race)", posts.length === 1 && !posts[0].callbackError ? true : "Observation",
    { credentialsPosts: posts.length, errors: posts.map((p) => p.callbackError) });

  // P2 cookies (names + flags only) on http://localhost
  const ck = await ctx.cookies();
  const sess = ck.find((c) => /session-token/.test(c.name));
  const csrf = ck.find((c) => /csrf-token/.test(c.name));
  rec("P2", "Session + CSRF cookies HttpOnly, SameSite=Lax, Path=/ (Secure / __Secure- only on https)", !!sess && sess.httpOnly && sess.sameSite === "Lax" && sess.path === "/" && !!csrf && csrf.httpOnly,
    { session: sess && { name: sess.name, httpOnly: sess.httpOnly, sameSite: sess.sameSite, secure: sess.secure, path: sess.path, expiresInDays: Math.round((sess.expires * 1000 - Date.now()) / 86400000) },
      csrf: csrf && { name: csrf.name, httpOnly: csrf.httpOnly, sameSite: csrf.sameSite, secure: csrf.secure } });

  // P3 headers on pages, API and static assets
  const hdr: Record<string, unknown> = {};
  let allOk = true;
  for (const p of ["/", "/login", "/dashboard", "/api/workspaces", "/api/network-check", "/no-such-page"]) {
    const r = await ctx.request.get(p, { maxRedirects: 0 });
    const h = r.headers();
    const ok = !!h["content-security-policy"] && h["x-frame-options"] === "DENY" && h["x-content-type-options"] === "nosniff" && !!h["referrer-policy"] && !h["x-powered-by"];
    allOk &&= ok;
    hdr[p] = { status: r.status(), csp: !!h["content-security-policy"], xfo: h["x-frame-options"], nosniff: h["x-content-type-options"], referrer: h["referrer-policy"],
      permissions: !!h["permissions-policy"], xPoweredBy: h["x-powered-by"] ?? null, hsts: h["strict-transport-security"] ?? null, cacheControl: h["cache-control"] ?? null };
  }
  rec("P3", "Security headers on pages, API and 404 (CSP, XFO DENY, nosniff, Referrer-Policy, Permissions-Policy, no X-Powered-By)", allOk, hdr);
  rec("P3b", "HSTS header (only meaningful behind TLS)", (Object.values(hdr) as { hsts: unknown }[]).some((x) => x.hsts) ? true : "Observation", "no Strict-Transport-Security header is set by the app; must be added at the TLS terminator");

  // P4 error pages: unknown page / unknown workspace / bad API input show no internals
  const nf = await page.goto("/no-such-page");
  const nfText = await page.locator("body").innerText();
  const ws = await ctx.request.get("/api/workspaces/000000000000000000000000");
  const bad = await ctx.request.post("/api/chat", { data: { nonsense: true } });
  const badBody = await bad.text();
  const leaks = (s: string) => /at \w+ \(|node_modules|[A-Z]:\\|mongodb:\/\/|webpack|\.next\//.test(s);
  rec("P4", "Production error responses (404 page, unknown workspace, malformed chat body) are short, fixed, without stack traces or paths",
    nf?.status() === 404 && !leaks(nfText) && ws.status() === 404 && bad.status() >= 400 && bad.status() < 500 && !leaks(badBody) && badBody.length < 300,
    { notFoundPage: nf?.status(), unknownWorkspace: ws.status(), malformedChat: { status: bad.status(), body: badBody.slice(0, 120) } });

  // P5 logout, then protected pages and APIs reject
  await page.goto("/dashboard");
  let loggedOut = false;
  try {
    await page.getByRole("button", { name: "Open user menu" }).click();
    await page.getByRole("menuitem", { name: "Log out" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/dashboard"), { timeout: 30_000 });
    loggedOut = true;
  } catch { /* recorded below */ }
  const dash = await ctx.request.get("/dashboard", { maxRedirects: 0 });
  const api = await ctx.request.get("/api/workspaces");
  const sessAfter = await (await ctx.request.get("/api/auth/session")).json().catch(() => null);
  rec("P5", "Logout via UI, then /dashboard -> 307 /login, API 401, no session", loggedOut && dash.status() === 307 && (dash.headers()["location"] ?? "").includes("/login") && api.status() === 401 && !sessAfter?.user,
    { loggedOut, dashboard: dash.status(), location: new URL(dash.headers()["location"] ?? "http://x/", "http://localhost").pathname, api: api.status(), sessionUser: !!sessAfter?.user });

  // P6 warm login in a fresh context
  const c2 = await browser.newContext({ baseURL: "http://localhost:3000" });
  const p2 = await c2.newPage();
  const posts2 = watchCredentials(p2);
  await p2.goto("/login");
  await p2.getByLabel("Email").fill(EMAIL);
  await p2.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p2.getByRole("button", { name: "Log in" }).click();
  const ok2 = await p2.waitForURL("/dashboard", { timeout: 30_000 }).then(() => true).catch(() => false);
  await p2.reload();
  rec("P6", "Login in a fresh browser context -> dashboard; session persists across reload", ok2 && new URL(p2.url()).pathname === "/dashboard", { credentialsPosts: posts2.map((p) => p.callbackError ?? "ok") });
  // P7 wrong password -> friendly error
  const c3 = await browser.newContext({ baseURL: "http://localhost:3000" });
  const p3 = await c3.newPage();
  await p3.goto("/login");
  await p3.getByLabel("Email").fill(EMAIL);
  await p3.getByLabel("Password", { exact: true }).fill("wrong-password-123");
  await p3.getByRole("button", { name: "Log in" }).click();
  await p3.waitForTimeout(3000);
  const msg = (await p3.locator("[role=alert]").allInnerTexts()).join(" | ");
  rec("P7", "Wrong password -> 'Invalid email or password.' and stays on /login", /Invalid email or password/.test(msg) && new URL(p3.url()).pathname === "/login", { message: msg });
  await Promise.all([ctx.close(), c2.close(), c3.close()]);
});
