import { test } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 7 — logout race probe (scratchpad). Records cookie NAMES and HTTP statuses only, never values.
 * 1) Which responses send Set-Cookie for the session cookie?
 * 2) Plain logout -> is the session gone?
 * 3) Logout while an authenticated request is in flight (it finishes after sign-out) -> is the session gone?
 */
const OUT = process.env.T7_OUT!;
const prev = JSON.parse(fs.readFileSync(process.env.T7_PREV!, "utf8"));
const out: Record<string, unknown> = {};
const save = () => fs.writeFileSync(path.join(OUT, "logout-race.json"), JSON.stringify(out, null, 2));
const SESSION = /authjs\.session-token|next-auth\.session-token/;

test("logout race", async ({ browser }) => {
  test.setTimeout(300_000);
  const ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
  const page = await ctx.newPage();
  const setCookieSeen: { path: string; status: number; sessionCookieSet: boolean; cleared: boolean }[] = [];
  page.on("response", async (r) => {
    const u = new URL(r.url());
    if (u.host !== "localhost:3000") return;
    const sc = (await r.headersArray()).filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
    const sess = sc.filter((v) => SESSION.test(v.split("=")[0]));
    if (sess.length) setCookieSeen.push({ path: u.pathname, status: r.status(), sessionCookieSet: sess.some((v) => !/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(v)), cleared: sess.some((v) => /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(v)) });
  });
  const login = async () => {
    for (let i = 0; i < 2; i++) {
      await page.goto("/login");
      await page.getByLabel("Email").fill(prev.email);
      await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
      await page.getByRole("button", { name: "Log in" }).click();
      try { await page.waitForURL("/dashboard", { timeout: 20_000 }); return; } catch { /* cold-start CSRF: retry once */ }
    }
  };
  const hasSessionCookie = async () => (await ctx.cookies()).some((c) => SESSION.test(c.name));
  const apiStatus = async () => (await ctx.request.get("/api/workspaces")).status();
  const logout = async () => {
    await page.getByRole("button", { name: "Open user menu" }).click();
    await page.getByRole("menuitem", { name: "Log out" }).click();
    await page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
  };

  // 1) which requests refresh the session cookie
  await login();
  await page.goto(`/workspace/${prev.state.ws1}`);
  await page.waitForTimeout(3000);
  for (const p of ["/api/workspaces", `/api/workspaces/${prev.state.ws1}/files`, "/api/auth/session"]) await ctx.request.get(p);
  out.setCookieForSessionByResponse = [...setCookieSeen];
  setCookieSeen.length = 0;
  save();

  // 2) plain logout
  await logout();
  await page.waitForTimeout(1500);
  out.plainLogout = { sessionCookieAfter: await hasSessionCookie(), apiAfter: await apiStatus() };
  save();

  // 3) logout while an authenticated request is in flight and completes AFTER sign-out
  await login();
  await page.goto(`/workspace/${prev.state.ws1}`);
  await page.waitForTimeout(3000);
  setCookieSeen.length = 0;
  let released: () => void = () => undefined;
  const gate = new Promise<void>((r) => { released = r; });
  await page.route(`**/api/workspaces/${prev.state.ws1}/conversations*`, async (route) => {
    const response = await route.fetch();      // the server answers now (session still valid)...
    await gate;                                 // ...but the browser only receives it after sign-out
    await route.fulfill({ response });
  });
  void page.evaluate((ws) => fetch(`/api/workspaces/${ws}/conversations`).catch(() => undefined), prev.state.ws1);
  await page.waitForTimeout(1500);
  await logout();
  await page.waitForTimeout(500);
  const beforeLate = { sessionCookie: await hasSessionCookie() };
  released();
  await page.waitForTimeout(2500);
  await page.unroute(`**/api/workspaces/${prev.state.ws1}/conversations*`);
  const ws = await page.goto(`/workspace/${prev.state.ws1}`);
  out.logoutWithLateResponse = { sessionCookieRightAfterLogout: beforeLate.sessionCookie, sessionCookieAfterLateResponse: await hasSessionCookie(),
    apiAfter: await apiStatus(), workspacePageAfter: { finalPath: new URL(page.url()).pathname, status: ws?.status() },
    sessionSetCookiesDuringLogout: [...setCookieSeen] };
  save();

  // 4) logout while a SESSION refresh (/api/auth/session, which re-issues the session cookie) is in flight
  await login();
  await page.goto(`/workspace/${prev.state.ws1}`);
  await page.waitForTimeout(3000);
  setCookieSeen.length = 0;
  let release2: () => void = () => undefined;
  const gate2 = new Promise<void>((r) => { release2 = r; });
  let held = false;
  await page.route("**/api/auth/session", async (route) => {
    if (held) { await route.continue(); return; }
    held = true;
    const response = await route.fetch();      // answered while the session is still valid (refreshed cookie)
    await gate2;                                // delivered to the browser only after sign-out
    await route.fulfill({ response });
  });
  void page.evaluate(() => fetch("/api/auth/session").catch(() => undefined));
  await page.waitForTimeout(1500);
  await logout();
  await page.waitForTimeout(500);
  const before2 = await hasSessionCookie();
  release2();
  await page.waitForTimeout(2500);
  await page.unroute("**/api/auth/session");
  const ws2 = await page.goto(`/workspace/${prev.state.ws1}`);
  out.logoutWithLateSessionRefresh = { sessionCookieRightAfterLogout: before2, sessionCookieAfterLateResponse: await hasSessionCookie(),
    apiAfter: await apiStatus(), workspacePageAfter: { finalPath: new URL(page.url()).pathname, status: ws2?.status() },
    sessionSetCookies: [...setCookieSeen] };
  save();
  await ctx.close();
});
