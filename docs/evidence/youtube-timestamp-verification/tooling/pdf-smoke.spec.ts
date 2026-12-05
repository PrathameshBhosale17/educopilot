import { expect, test } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";
// Task 4 regression: PDF upload -> Ready -> question -> page citation, after the YouTube fixes.
const OUT = process.env.T4_OUT ?? "C:/tmp-t4p";
test("PDF ingestion still works", async ({ page }) => {
  test.setTimeout(900_000);
  fs.mkdirSync(OUT, { recursive: true });
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `e2e-t4pdf-${unique}@example.test`;
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t4pdf");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
  await page.getByLabel("Confirm password").fill("E2E-test-password-1");
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/);
  if (page.url().includes("/login")) {
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    await page.waitForURL("/dashboard");
  }
  const wsName = `T4 PDF ${Date.now()}`;
  await page.getByRole("button", { name: "Create Workspace" }).click();
  await page.getByLabel("Workspace name").fill(wsName);
  await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
  const card = page.locator(".rounded-xl.border.bg-card", { has: page.getByText(wsName, { exact: true }) });
  await page.goto((await card.getByRole("link", { name: "Open" }).getAttribute("href"))!);
  await page.getByRole("button", { name: "Add Material" }).click();
  await page.locator('input[type="file"]').setInputFiles("D:/Accion-Project/integration/team4c/tests/fixtures/sample-course-notes.pdf");
  await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 600_000 });
  const chatInput = page.getByLabel("Chat message");
  await expect(chatInput).toBeEnabled({ timeout: 60_000 });
  await chatInput.fill("What topics do these course notes cover?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(chatInput).toBeEnabled({ timeout: 600_000 });
  await page.waitForTimeout(1500);
  const chips = await page.getByRole("button", { name: /sample-course-notes\.pdf.*Page \d+/ }).allInnerTexts();
  fs.writeFileSync(path.join(OUT, "pdf-smoke.json"), JSON.stringify({ chips }, null, 2));
  await page.screenshot({ path: path.join(OUT, "pdf-smoke.png") });
  expect(chips.length).toBeGreaterThan(0);
});
