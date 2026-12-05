import { expect, test, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 4 — YouTube ingestion + timestamp citation verification (scratchpad only).
 * Drives the real Team 4C UI against the real backend. Records: the files-API request fields and
 * response, the /api/chat request body + streamed response, stored citations, displayed chip text,
 * player position after clicking, and the same after a reload. Never records cookies/headers.
 */
const OUT = process.env.T4_OUT ?? "C:/tmp-t4";
const VIDEO_ID = "bSrm9RXwBaI";
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const QUESTIONS = [
  "कॉपी कंस्ट्रक्टर क्या है?", // Hindi: "What is a copy constructor?" (captions are Hindi)
  "What is a copy constructor according to this lecture?",
];

const evidence: Record<string, unknown> = { videoUrl: VIDEO_URL, questions: QUESTIONS, steps: [] };
function note(step: string, data: unknown) {
  (evidence.steps as unknown[]).push({ at: new Date().toISOString(), step, data });
  fs.writeFileSync(path.join(OUT, "evidence.json"), JSON.stringify(evidence, null, 2));
}
async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
}

async function playerState(page: Page) {
  return page.evaluate(() => {
    const iframe = document.querySelector<HTMLIFrameElement>("[data-testid=video-player-container] iframe");
    const cur = document.querySelector(".vjs-current-time-display")?.textContent?.trim() ?? null;
    const dur = document.querySelector(".vjs-duration-display")?.textContent?.trim() ?? null;
    const bar = document.querySelector(".vjs-progress-holder");
    return {
      iframeSrc: iframe?.src ?? null,
      currentTimeDisplay: cur,
      durationDisplay: dur,
      seekAriaValueText: bar?.getAttribute("aria-valuetext") ?? null,
      errorOverlay:
        document.querySelector("[data-testid=video-player-container] .absolute.inset-0 p")?.textContent ?? null,
    };
  });
}

async function citationChips(page: Page) {
  const chips = page.getByRole("button", { name: new RegExp(`${VIDEO_ID}.*·`) });
  const n = await chips.count();
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push((await chips.nth(i).innerText()).replace(/\s+/g, " ").trim());
  return out;
}

test("YouTube: ingest → ask → timestamp citations → click-through → reload restoration", async ({ page }) => {
  test.setTimeout(1_500_000);
  fs.mkdirSync(OUT, { recursive: true });

  const chatExchanges: unknown[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (req.method() === "POST" && /\/api\/workspaces\/[^/]+\/files$/.test(url)) {
      // multipart body: record only the named non-secret fields
      const body = req.postData() ?? "";
      const field = (name: string) =>
        body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1] ?? null;
      note("files POST request", { path: new URL(url).pathname, type: field("type"), youtubeUrl: field("youtubeUrl") });
    }
  });
  page.on("response", async (res) => {
    const url = res.url();
    try {
      if (res.request().method() === "POST" && /\/api\/workspaces\/[^/]+\/files$/.test(url)) {
        note("files POST response", { status: res.status(), body: await res.json() });
      }
      if (res.request().method() === "POST" && url.endsWith("/api/chat")) {
        const reqBody = res.request().postDataJSON();
        const text = await res.text();
        chatExchanges.push({ status: res.status(), request: reqBody, responseStream: text });
        fs.writeFileSync(path.join(OUT, "chat-exchanges.json"), JSON.stringify(chatExchanges, null, 2));
      }
    } catch (e) {
      note("response capture error", String(e));
    }
  });

  // 1. account + workspace (fresh throwaway account, same as the project's e2e helpers)
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `e2e-t4yt-${unique}@example.test`;
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t4yt");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
  await page.getByLabel("Confirm password").fill("E2E-test-password-1");
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/);
  if (page.url().includes("/login")) {
    // Known Auth.js MissingCSRF on the post-signup auto-login (cold dev server); log in normally.
    console.log("signup landed on /login; logging in via the login form");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill("E2E-test-password-1");
    await page.getByRole("button", { name: "Log in" }).click();
    await page.waitForURL("/dashboard");
  }
  const wsName = `T4 YouTube ${Date.now()}`;
  await page.getByRole("button", { name: "Create Workspace" }).click();
  await page.getByLabel("Workspace name").fill(wsName);
  await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
  const card = page.locator(".rounded-xl.border.bg-card", { has: page.getByText(wsName, { exact: true }) });
  const href = await card.getByRole("link", { name: "Open" }).getAttribute("href");
  note("workspace", { href });
  await page.goto(href!);

  // 2. submit the YouTube URL through the real dialog
  await page.getByRole("button", { name: "Add Material" }).click();
  await page.getByRole("button", { name: "Add YouTube URL" }).click();
  await page.getByLabel("YouTube URL").fill(VIDEO_URL);
  const t0 = Date.now();
  await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  await shot(page, "01-submitted");
  await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 600_000 });
  note("ready", { seconds: (Date.now() - t0) / 1000 });
  await shot(page, "02-ready");

  // material list from the API (status, processingError)
  const files = await page.request.get(`/api/workspaces/${href!.split("/").pop()}/files`);
  note("files GET after ready", await files.json());

  // 3. ask questions
  const chatInput = page.getByLabel("Chat message");
  for (const [qi, q] of QUESTIONS.entries()) {
    await expect(chatInput).toBeEnabled({ timeout: 60_000 });
    await chatInput.fill(q);
    const tq = Date.now();
    await page.getByRole("button", { name: "Send" }).click();
    await expect(chatInput).toBeEnabled({ timeout: 600_000 }); // re-enabled when streaming ends
    await page.waitForTimeout(1500);
    const bubble = page.locator(".mr-auto.max-w-\\[80\\%\\]").last();
    note(`answer ${qi}`, {
      question: q,
      seconds: (Date.now() - tq) / 1000,
      answerText: (await bubble.innerText()).slice(0, 4000),
      chips: await citationChips(page),
    });
    await shot(page, `03-answer-${qi}`);
  }

  // 4. click-through: each distinct chip of the last answer that has citations
  const chips = page.getByRole("button", { name: new RegExp(`${VIDEO_ID}.*·`) });
  const count = await chips.count();
  note("chip count (all answers)", count);
  const clicks: unknown[] = [];
  for (let i = 0; i < Math.min(count, 6); i++) {
    const label = (await chips.nth(i).innerText()).replace(/\s+/g, " ").trim();
    await chips.nth(i).scrollIntoViewIfNeeded();
    await chips.nth(i).click();
    await page.waitForTimeout(1500);
    const early = await playerState(page);
    await page.waitForTimeout(4500); // playback continues after the seek
    const st = await playerState(page);
    clicks.push({ index: i, label, after1500ms: early, after6s: st });
    await shot(page, `04-click-${i}`);
  }
  note("click-through", clicks);

  // 5. reload → restoration
  await page.reload();
  await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(4000);
  note("after reload (before reopening)", { chips: await citationChips(page), player: await playerState(page),
    sidebarHasConversation: await page.getByText(QUESTIONS[0]).count() });
  await shot(page, "05-reloaded");
  // reopen the earlier conversation from the sidebar (history restoration)
  await page.getByText(QUESTIONS[0], { exact: true }).first().click();
  await page.waitForTimeout(5000);
  const restoredChips = await citationChips(page);
  note("after reopening conversation", { chips: restoredChips });
  await shot(page, "05b-conversation-reopened");
  if (restoredChips.length > 0) {
    const c = page.getByRole("button", { name: new RegExp(`${VIDEO_ID}.*·`) }).first();
    await c.scrollIntoViewIfNeeded();
    const label = (await c.innerText()).replace(/\s+/g, " ").trim();
    await c.click();
    await page.waitForTimeout(1500);
    const early = await playerState(page);
    await page.waitForTimeout(4500);
    note("click after reload", { label, after1500ms: early, after6s: await playerState(page) });
    await shot(page, "06-click-after-reload");
  }

  // stored messages (persisted citations, as restored by the app's own route)
  const convId = (chatExchanges[0] as { request?: { conversationId?: string } } | undefined)?.request?.conversationId;
  if (convId) {
    const msgs = await page.request.get(`/api/conversations/${convId}/messages?workspaceId=${href!.split("/").pop()}`);
    note("stored messages", { status: msgs.status(), body: await msgs.json() });
  }
});
