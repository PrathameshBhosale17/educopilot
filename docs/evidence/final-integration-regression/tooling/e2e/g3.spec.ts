import { expect, test } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";
// Task 7 G3 (focused re-check): chat error -> friendly message + Retry; Retry recovers once the service is back.
const OUT = process.env.T7_OUT!;
const prev = JSON.parse(fs.readFileSync(process.env.T7_PREV!, "utf8"));
// The first credentials login after a cold dev-server start can hit the known Auth.js MissingCSRF; retry once.
async function loginOnce(page: import("D:/Accion-Project/integration/team4c/node_modules/@playwright/test").Page) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.goto("/login");
    await page.getByLabel("Email").fill(prev.email);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    try { await page.waitForURL("/dashboard", { timeout: 20_000 }); return; } catch { if (attempt === 2) throw new Error("login failed twice"); }
  }
}
test("G3 chat error and retry", async ({ page }) => {
  test.setTimeout(600_000);
  await loginOnce(page);
  await page.goto(`/workspace/${prev.state.ws1}`);
  await page.getByRole("button", { name: "New chat" }).click();
  const input = page.getByLabel("Chat message");
  await expect(input).toBeEnabled({ timeout: 60_000 });
  await page.route("**/api/chat", (r) => r.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "The query service is temporarily unavailable." }) }));
  await input.fill("What colour does the water turn during the Velmora Tide cycle?");
  await page.getByRole("button", { name: "Send" }).click();
  const msg = page.getByText("The query service is temporarily unavailable.");
  await msg.waitFor({ timeout: 15_000 });
  const retry = page.getByRole("button", { name: "Retry" });
  const result: Record<string, unknown> = { errorShown: await msg.isVisible(), retryShown: (await retry.count()) > 0, inputEnabled: await input.isEnabled() };
  await page.screenshot({ path: path.join(OUT, "G3-chat-error-retry.png") });
  await page.unroute("**/api/chat");
  const rp = page.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 300_000 });
  await retry.first().click();
  const res = await rp;
  await expect(input).toBeEnabled({ timeout: 300_000 });
  await page.waitForTimeout(1500);
  const bubbles = page.locator('ul[aria-live="polite"] > li .bg-muted');
  const answer = (await bubbles.last().innerText()).replace(/\s+/g, " ");
  const users = await page.locator('ul[aria-live="polite"] > li .ml-auto').count();
  Object.assign(result, { retryStatus: res.status(), answer: answer.slice(0, 200), userRows: users, errorGoneAfterRetry: (await msg.count()) === 0 });
  await page.screenshot({ path: path.join(OUT, "G3-after-retry.png") });
  const ok = result.errorShown && result.retryShown && result.inputEnabled && res.status() === 200 && /violet/i.test(answer) && users === 1 && result.errorGoneAfterRetry;
  fs.writeFileSync(path.join(OUT, "g3-results.json"), JSON.stringify({ id: "G3", result: ok ? "Passed" : "Failed", detail: result }, null, 2));
  expect(ok).toBe(true);
});

// Task 7 G1b: with TEAM_B_STREAM_DRAFTS=true the provisional draft is shown progressively, then replaced by the
// verified answer (with citations); the draft never remains on screen or in storage.
test("G1b draft streaming", async ({ page }) => {
  test.setTimeout(600_000);
  await loginOnce(page);
  await page.goto(`/workspace/${prev.state.ws1}`);
  await page.getByRole("button", { name: "New chat" }).click();
  const input = page.getByLabel("Chat message");
  await expect(input).toBeEnabled({ timeout: 60_000 });
  const rp = page.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 300_000 });
  await input.fill("Explain the Velmora Tide cycle: how often it repeats, who charted it and what colour the water turns.");
  await page.getByRole("button", { name: "Send" }).click();
  const draftLengths: number[] = [];
  let sawDraftLabel = false;
  const draft = page.getByTestId("draft-answer");
  for (let i = 0; i < 2000; i++) {
    if (await draft.count()) { sawDraftLabel = true; draftLengths.push((await draft.first().innerText()).length); }
    if ((await page.locator('ul[aria-live="polite"] > li .bg-muted').count()) > 0 && (await input.isEnabled())) break;
    await page.waitForTimeout(100);
  }
  await rp;
  await page.waitForTimeout(1500);
  const final = (await page.locator('ul[aria-live="polite"] > li .bg-muted').last().innerText()).replace(/\s+/g, " ");
  const chips = await page.locator('ul[aria-live="polite"]').getByRole("button", { name: /velmora-notes\.pdf.*Page/ }).count();
  const distinct = new Set(draftLengths.filter((n) => n > 0)).size;
  const detail = { sawDraft: sawDraftLabel, distinctDraftLengths: distinct, draftVisibleAtEnd: (await draft.count()) > 0, finalAnswer: final.slice(0, 220), chips };
  await page.screenshot({ path: path.join(OUT, "G1b-drafts-final.png") });
  const ok = sawDraftLabel && distinct >= 2 && !detail.draftVisibleAtEnd && /calloway/i.test(final) && chips > 0;
  fs.writeFileSync(path.join(OUT, "g1b-results.json"), JSON.stringify({ id: "G1b", result: ok ? "Passed" : "Failed", detail }, null, 2));
  expect(ok).toBe(true);
});
