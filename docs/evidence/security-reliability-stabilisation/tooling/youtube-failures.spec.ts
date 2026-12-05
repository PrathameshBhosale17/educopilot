import { expect, test, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 4 — YouTube failure scenarios through the real UI (scratchpad only). Each case submits one URL
 * once (no retries) and records: the files-API response, the dialog error text, toasts and the
 * material card state. T4_CASES selects cases (comma list); default = all.
 */
const OUT = process.env.T4_OUT ?? "C:/tmp-t4f";
const CASES: Record<string, string> = {
  invalid_non_youtube: "https://vimeo.com/123456",
  invalid_playlist: "https://www.youtube.com/playlist?list=PL123",
  fe_ok_be_refused_http: "http://www.youtube.com/watch?v=bSrm9RXwBaI",
  fe_ok_be_refused_short_id: "https://youtu.be/abcdefgh",
  unavailable_video: "https://www.youtube.com/watch?v=00000000000",
  youtube_unreachable: "https://www.youtube.com/watch?v=bSrm9RXwBaI",
};
const selected = (process.env.T4_CASES ?? Object.keys(CASES).join(",")).split(",");

const results: Record<string, unknown> = {};
function save() {
  fs.writeFileSync(path.join(OUT, "failures.json"), JSON.stringify(results, null, 2));
}

async function setup(page: Page) {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t4fail");
  await page.getByLabel("Email").fill(`e2e-t4fail-${unique}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
  await page.getByLabel("Confirm password").fill("E2E-test-password-1");
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/);
  if (page.url().includes("/login")) {
    // Known Auth.js MissingCSRF on the post-signup auto-login (cold dev server); log in normally.
    console.log("signup landed on /login; logging in via the login form");
    await page.getByLabel("Email").fill(`e2e-t4fail-${unique}@example.test`);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    await page.waitForURL("/dashboard");
  }
  const wsName = `T4 YT failures ${Date.now()}`;
  await page.getByRole("button", { name: "Create Workspace" }).click();
  await page.getByLabel("Workspace name").fill(wsName);
  await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
  const card = page.locator(".rounded-xl.border.bg-card", { has: page.getByText(wsName, { exact: true }) });
  const href = (await card.getByRole("link", { name: "Open" }).getAttribute("href"))!;
  await page.goto(href);
  return href.split("/").pop()!;
}

test("YouTube failure scenarios", async ({ page }) => {
  test.setTimeout(900_000);
  fs.mkdirSync(OUT, { recursive: true });
  const workspaceId = await setup(page);

  for (const name of selected) {
    const url = CASES[name];
    const rec: Record<string, unknown> = { url };
    results[name] = rec;
    let apiResponse: Promise<unknown> | null = null;
    const onResponse = (res: import("D:/Accion-Project/integration/team4c/node_modules/@playwright/test").Response) => {
      if (res.request().method() === "POST" && /\/api\/workspaces\/[^/]+\/files$/.test(res.url())) {
        apiResponse = res.json().then((body) => ({ status: res.status(), body })).catch(() => ({ status: res.status() }));
      }
    };
    page.on("response", onResponse);

    await page.getByRole("button", { name: "Add Material" }).click();
    await page.getByRole("button", { name: "Add YouTube URL" }).click();
    await page.getByLabel("YouTube URL").fill(url);
    const t0 = Date.now();
    await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
    // wait until either the dialog closes or an error is shown in it
    await expect
      .poll(
        async () =>
          (await page.getByRole("dialog").count()) === 0 ||
          (await page.getByRole("dialog").getByText(/valid|wrong|unable|error|could not/i).count()) > 0,
        { timeout: 300_000, intervals: [500] }
      )
      .toBe(true);
    await page.waitForTimeout(800);
    rec.seconds = (Date.now() - t0) / 1000;
    rec.api = apiResponse ? await apiResponse : "no files POST observed";
    rec.dialogOpen = (await page.getByRole("dialog").count()) > 0;
    rec.dialogText = rec.dialogOpen ? (await page.getByRole("dialog").innerText()).replace(/\s+/g, " ").slice(0, 600) : null;
    rec.toasts = await page
      .locator("[role=status], [role=alert], [data-sonner-toast], li[data-state]")
      .allInnerTexts()
      .then((t) => t.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean));
    await page.screenshot({ path: path.join(OUT, `fail-${name}.png`) });
    if (rec.dialogOpen) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    }
    page.off("response", onResponse);
    save();
  }

  const files = await page.request.get(`/api/workspaces/${workspaceId}/files`);
  results.materialsAfter = await files.json();
  await page.reload();
  await page.waitForTimeout(3000);
  results.materialsPanelText = (await page.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 3000);
  await page.screenshot({ path: path.join(OUT, "fail-materials-after-reload.png"), fullPage: true });
  save();
});
