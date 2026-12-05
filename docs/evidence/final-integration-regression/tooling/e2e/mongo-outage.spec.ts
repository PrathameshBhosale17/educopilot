import { test, type Browser, type BrowserContext, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 8 — MongoDB outage (via the local fault proxy; the real service is never touched).
 * A: login, keep a copy of the session cookie (memory only), logout (revocation recorded), cut MongoDB,
 *    re-apply the stale copy (the logout race during an outage) -> is the user authenticated?
 * B: a valid session during the outage and after recovery (no restart).
 * Records statuses, cookie NAMES and visible messages only.
 */
const OUT = process.env.T8_OUT!;
const LABEL = process.env.T8_LABEL ?? "run";
const accounts: string[] = JSON.parse(fs.readFileSync(process.env.T8_ACCOUNTS!, "utf8"));
const control = (p: string) => fetch(`http://127.0.0.1:27019${p}`).then((r) => r.json());
const out: Record<string, unknown> = { label: LABEL };
const save = () => fs.writeFileSync(path.join(OUT, `mongo-outage-${LABEL}.json`), JSON.stringify(out, null, 2));

async function login(browser: Browser, email: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
  const page = await ctx.newPage();
  for (let i = 0; i < 2; i++) {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    if (await page.waitForURL("/dashboard", { timeout: 20_000 }).then(() => true).catch(() => false)) break;
  }
  return { ctx, page };
}
async function probe(ctx: BrowserContext) {
  const session = await ctx.request.get("/api/auth/session", { timeout: 30_000 }).catch(() => null);
  let sessionUser = false;
  try { sessionUser = !!(await session?.json())?.user; } catch { sessionUser = false; }
  const api = await ctx.request.get("/api/workspaces", { timeout: 30_000 }).catch(() => null);
  const apiBody = api ? (await api.text()).slice(0, 160) : null;
  const dash = await ctx.request.get("/dashboard", { maxRedirects: 0, timeout: 30_000 }).catch(() => null);
  return { sessionStatus: session?.status() ?? "no response", authenticatedPerSessionEndpoint: sessionUser,
    apiWorkspaces: api?.status() ?? "no response", apiBody,
    dashboard: dash?.status() ?? "no response", dashboardLocation: dash?.headers()["location"] ?? null };
}

test(`mongo outage ${LABEL}`, async ({ browser }) => {
  test.setTimeout(600_000);
  await control("/up");
  // A: revoked session copy during an outage
  const a = await login(browser, accounts[0]);
  const stale = (await a.ctx.cookies()).filter((c) => /session-token/.test(c.name));   // memory only
  out.a_loggedIn = stale.length > 0;
  await a.page.getByRole("button", { name: "Open user menu" }).click();
  await a.page.getByRole("menuitem", { name: "Log out" }).click();
  await a.page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
  out.a_afterLogout_mongoUp = await probe(a.ctx);
  // B: a valid session, established while MongoDB is up
  const b = await login(browser, accounts[1]);
  out.b_beforeOutage = await probe(b.ctx);
  save();

  await control("/down");
  await a.ctx.addCookies(stale);                         // the stale copy reappears (logout race)
  out.a_staleCopy_mongoDown = await probe(a.ctx);
  out.b_validSession_mongoDown = await probe(b.ctx);
  await b.page.goto("/dashboard").catch(() => undefined);
  await b.page.waitForTimeout(4000);
  out.b_dashboardUi_mongoDown = (await b.page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300);
  await b.page.screenshot({ path: path.join(OUT, `mongo-down-dashboard-${LABEL}.png`) });
  const c = await browser.newContext({ baseURL: "http://localhost:3000" });
  const cp = await c.newPage();
  await cp.goto("/login");
  await cp.getByLabel("Email").fill(accounts[2]);
  await cp.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
  await cp.getByRole("button", { name: "Log in" }).click();
  await cp.waitForTimeout(12_000);
  out.c_loginAttempt_mongoDown = { finalPath: new URL(cp.url()).pathname,
    message: (await cp.locator("[role=alert]").allInnerTexts()).join(" | ").slice(0, 200) };
  await cp.screenshot({ path: path.join(OUT, `mongo-down-login-${LABEL}.png`) });
  await c.close();
  save();

  await control("/up");
  await a.page.waitForTimeout(8000);
  out.a_staleCopy_afterRecovery = await probe(a.ctx);
  out.b_validSession_afterRecovery = await probe(b.ctx);
  await b.page.goto("/dashboard");
  await b.page.waitForTimeout(3000);
  out.b_dashboardUi_afterRecovery = (await b.page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200);
  save();
  await a.ctx.close();
  await b.ctx.close();
});
