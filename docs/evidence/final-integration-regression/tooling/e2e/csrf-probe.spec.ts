import { test } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 8 — cold-start MissingCSRF probe (scratchpad). For each login attempt, records every /api/auth/* exchange:
 * timing, cookie NAMES sent, Set-Cookie NAMES + attributes received, and for the credentials POST whether the
 * body's csrfToken equals the token part of the csrf cookie at send time. Values are compared in memory and
 * never written. T8_LABEL names the run (cold / warm).
 */
const OUT = process.env.T8_OUT!;
const LABEL = process.env.T8_LABEL ?? "run";
const email = JSON.parse(fs.readFileSync(process.env.T8_ACCOUNTS!, "utf8"))[0];

test(`csrf probe ${LABEL}`, async ({ browser }) => {
  test.setTimeout(300_000);
  const attempts: unknown[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
    const page = await ctx.newPage();
    const t0 = Date.now();
    const events: Record<string, unknown>[] = [];
    const csrfCookieValues: string[] = [];          // in memory only
    page.on("request", async (req) => {
      const u = new URL(req.url());
      if (!u.pathname.startsWith("/api/auth/") && u.pathname !== "/login") return;
      const all = await req.allHeaders();                 // includes the Cookie header the browser really sent
      const cookieHeader = all["cookie"] ?? "";
      const cookieNames = cookieHeader.split(";").map((c) => c.trim().split("=")[0]).filter(Boolean);
      const e: Record<string, unknown> = { at: Date.now() - t0, dir: "req", method: req.method(), path: u.pathname, cookieNames };
      if (req.method() === "POST" && u.pathname.includes("/callback/credentials")) {
        const body = new URLSearchParams(req.postData() ?? "");
        const token = body.get("csrfToken");
        const cookie = cookieHeader.split(";").map((c) => c.trim()).find((c) => /csrf-token=/.test(c));
        const cookieToken = cookie ? decodeURIComponent(cookie.split("=").slice(1).join("=")).split("|")[0] : null;
        e.bodyHasCsrfToken = !!token;
        e.csrfCookieSent = !!cookie;
        e.bodyTokenMatchesCookieToken = !!token && token === cookieToken;
        e.bodyTokenMatchesAnyIssuedCookie = !!token && csrfCookieValues.some((v) => v.split("|")[0] === token);
      }
      events.push(e);
    });
    page.on("response", async (res) => {
      const u = new URL(res.url());
      if (!u.pathname.startsWith("/api/auth/") && u.pathname !== "/login") return;
      const set = (await res.headersArray()).filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
      for (const v of set) if (/csrf-token=/.test(v.split(";")[0])) csrfCookieValues.push(decodeURIComponent(v.split(";")[0].split("=").slice(1).join("=")));
      let callbackError: string | null = null;
      if (u.pathname.includes("/callback/credentials")) {
        try { const b = await res.json(); callbackError = new URL(b.url ?? "http://x/").searchParams.get("error") ?? new URL(b.url ?? "http://x/").searchParams.get("code"); } catch { callbackError = "unreadable"; }
      }
      events.push({ at: Date.now() - t0, dir: "res", status: res.status(), path: u.pathname, ...(callbackError !== null ? { callbackError } : {}),
        setCookie: set.map((v) => ({ name: v.split("=")[0], attrs: v.split(";").slice(1).map((a) => a.trim().split("=")[0]).join(",") })) });
    });
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    const ok = await page.waitForURL("/dashboard", { timeout: 25_000 }).then(() => true).catch(() => false);
    const shownMessage = ok ? null : (await page.locator("[role=alert]").allInnerTexts()).join(" | ");
    const distinctCsrfTokensIssued = new Set(csrfCookieValues.map((v) => v.split("|")[0])).size;
    attempts.push({ attempt, loggedIn: ok, shownMessage, finalPath: new URL(page.url()).pathname, distinctCsrfTokensIssued, events });
    await ctx.close();
  }
  fs.writeFileSync(path.join(OUT, `csrf-probe-${LABEL}.json`), JSON.stringify(attempts, null, 2));
});
