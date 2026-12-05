import { test } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";
// Task 7 cleanup: for each synthetic account created by this task's suites, log in and delete ITS OWN
// workspaces through the supported route (cascades files, conversations, messages, backend documents).
const OUT = process.env.T7_OUT!;
const emails: string[] = JSON.parse(fs.readFileSync(process.env.T7_ACCOUNTS!, "utf8"));
test("cleanup synthetic workspaces", async ({ browser }) => {
  test.setTimeout(900_000);
  const report: unknown[] = [];
  for (const email of emails) {
    if (!/^e2e-(t8|t7|isoa|isob|t4fail)-.*@example\.test$/.test(email)) { report.push({ email, skipped: "not a synthetic test account" }); continue; }
    const ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
    const page = await ctx.newPage();
    let loggedIn = false;
    for (let i = 0; i < 2 && !loggedIn; i++) {
      await page.goto("/login");
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
      await page.getByRole("button", { name: "Log in" }).click();
      loggedIn = await page.waitForURL("/dashboard", { timeout: 20_000 }).then(() => true).catch(() => false);
    }
    if (!loggedIn) { report.push({ email, error: "login failed" }); await ctx.close(); continue; }
    const owned = await (await ctx.request.get("/api/workspaces")).json();   // only this account's workspaces
    const deleted: { name: string; status: number }[] = [];
    for (const ws of owned) {
      const r = await ctx.request.delete(`/api/workspaces/${ws.id}`);
      deleted.push({ name: ws.name, status: r.status() });
    }
    const left = await (await ctx.request.get("/api/workspaces")).json();
    report.push({ email, workspacesBefore: owned.length, deleted, workspacesAfter: left.length });
    await ctx.close();
  }
  fs.writeFileSync(path.join(OUT, "cleanup-results.json"), JSON.stringify(report, null, 2));
});
