import { expect, test } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";
// Task 7 B6 re-check after the WorkspaceSwitcher fix: unknown workspace -> not-found page, switcher not stuck on Loading….
const OUT = process.env.T7_OUT!;
const email = JSON.parse(fs.readFileSync(process.env.T7_ACCOUNTS!, "utf8"))[0];
test("B6 not-found page and switcher label", async ({ page }) => {
  test.setTimeout(300_000);
  for (let i = 0; i < 2; i++) {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    if (await page.waitForURL("/dashboard", { timeout: 20_000 }).then(() => true).catch(() => false)) break;
  }
  const api = await page.request.get("/api/workspaces/000000000000000000000000");
  await page.goto("/workspace/000000000000000000000000");
  const notFound = page.getByText("Page not found");
  await notFound.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  const label = (await page.getByRole("button", { name: "Switch workspace" }).innerText()).trim();
  await page.screenshot({ path: path.join(OUT, "B6-not-found-after-switcher-fix.png") });
  const result = { apiStatus: api.status(), notFoundShown: await notFound.isVisible(), switcherLabel: label };
  const ok = api.status() === 404 && result.notFoundShown && label === "Workspaces";
  fs.writeFileSync(path.join(OUT, "b6-results.json"), JSON.stringify({ id: "B6", result: ok ? "Passed" : "Failed", detail: result }, null, 2));
  expect(ok).toBe(true);
});
