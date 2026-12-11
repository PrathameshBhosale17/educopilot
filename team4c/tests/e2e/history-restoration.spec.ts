import { test, expect, type Page, type Request } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

import { createWorkspace, signUp, uniqueTestAccount } from "./helpers";

/**
 * Restoration-race fix — real browser, real backend.
 *
 * DEFECT this guards: a message sent while the active conversation's saved
 * history was still loading vanished from the list when the history
 * arrived (useChatStream's seed REPLACES the message list). It stayed
 * saved in MongoDB and the answer still rendered. Reproduced by sending
 * right after the conversation became available; waiting ~2 s avoided it.
 *
 * The history endpoint is delayed by HISTORY_DELAY_MS so the restore window
 * is wide and deterministic. Checks:
 *   1. During restoration the input and Send are disabled and no chat
 *      request is made, even if Send is force-clicked.
 *   2. Sending works immediately after restoration finishes.
 *   3. Both the user message and the assistant answer appear.
 *   4. Returning to the conversation from the sidebar shortly afterwards
 *      (inside the old 10 s cache window) shows both messages, not an
 *      older cached copy.
 *   5. Both messages remain after a reload.
 *
 * Run once with TEAM_B_STREAM_DRAFTS=true and once with it unset/false on
 * the Next.js server; the spec records which mode it observed.
 * Requires the real backend and a local LLM (like core-rag.spec.ts).
 */

const HISTORY_DELAY_MS = 2000;
const HISTORY_URL = /\/api\/conversations\/([^/?]+)\/messages(\?|$)/;
const QUESTION = "In one or two sentences, what is this document about?";

type Timeline = Array<{ at: number; event: string; detail?: unknown }>;

/** A message bubble in the chat list (the sidebar repeats the first
 * question as the conversation title, so page-wide text is ambiguous). */
function chatMessage(page: Page, text: string) {
  return page.locator('ul[aria-live="polite"]').getByText(text, { exact: true });
}

function evidenceDir(): string {
  const dir = process.env.RESTORE_EVIDENCE_DIR ?? test.info().outputPath("evidence");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function isReachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

/** Waits for the next delayed history request, samples the send controls
 * until its response arrives, and returns the samples plus timings. */
async function observeRestoreWindow(page: Page, timeline: Timeline, t0: number, label: string) {
  const request: Request = await page.waitForRequest((req) => req.method() === "GET" && HISTORY_URL.test(req.url()), {
    timeout: 60_000,
  });
  const conversationId = HISTORY_URL.exec(request.url())![1];
  timeline.push({ at: Date.now() - t0, event: `${label}: history request`, detail: { conversationId } });

  const responsePromise = request.response();
  let responded = false;
  void responsePromise.then(() => (responded = true));

  const input = page.getByLabel("Chat message");
  const send = page.getByRole("button", { name: "Send" });
  const samples: Array<{ at: number; inputDisabled: boolean; sendDisabled: boolean; loadingShown: boolean }> = [];
  let forcedClickTried = false;
  while (!responded) {
    const sample = {
      at: Date.now() - t0,
      inputDisabled: await input.isDisabled().catch(() => true),
      sendDisabled: await send.isDisabled().catch(() => true),
      loadingShown: await page.getByText("Loading conversation…").isVisible().catch(() => false),
    };
    if (!responded) {
      samples.push(sample);
    }
    if (!forcedClickTried && samples.length >= 2) {
      // A determined attempt: force-click Send and press Enter in the input.
      forcedClickTried = true;
      await send.click({ force: true, timeout: 500 }).catch(() => undefined);
      await input.press("Enter", { timeout: 500 }).catch(() => undefined);
      timeline.push({ at: Date.now() - t0, event: `${label}: forced send attempt during restoration` });
    }
    await page.waitForTimeout(150);
  }
  const response = await responsePromise;
  const respondedAt = Date.now() - t0;
  timeline.push({ at: respondedAt, event: `${label}: history response`, detail: { status: response?.status() } });

  await expect(input).toBeEnabled({ timeout: 10_000 });
  const enabledAt = Date.now() - t0;
  timeline.push({ at: enabledAt, event: `${label}: input enabled`, detail: { msAfterResponse: enabledAt - respondedAt } });

  return { conversationId, samples, respondedAt, enabledAt, forcedClickTried };
}

test.describe("Conversation history restoration race", () => {
  test.beforeEach(async () => {
    const backend = process.env.TEAM_A_API_URL ?? "http://localhost:8001";
    test.skip(!(await isReachable(backend)), `backend ${backend} is not running`);
  });

  test("blocks sending until history is restored, then keeps the sent message and answer", async ({ page }) => {
    test.setTimeout(600_000);
    const t0 = Date.now();
    const timeline: Timeline = [];
    const dir = evidenceDir();
    const results: Record<string, unknown> = { historyDelayMs: HISTORY_DELAY_MS };

    const chatPosts: number[] = [];
    let draftSeen = false;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/chat") {
        chatPosts.push(Date.now() - t0);
        timeline.push({ at: Date.now() - t0, event: "POST /api/chat" });
      }
    });

    // ------------------------------------------------ setup: account, workspace, ready PDF
    const account = uniqueTestAccount("restore");
    await signUp(page, account);
    const workspaceHref = await createWorkspace(page, `Restore E2E ${Date.now()}`);
    const workspaceId = workspaceHref.split("/").filter(Boolean).pop()!;
    await page.goto(workspaceHref);
    await page.getByRole("button", { name: "Add Material" }).click();
    await page.getByLabel("PDF or MP4 file").setInputFiles(path.join(__dirname, "..", "fixtures", "sample-course-notes.pdf"));
    await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
    await expect(page.getByText("Ready")).toBeVisible({ timeout: 180_000 });
    timeline.push({ at: Date.now() - t0, event: "PDF ready" });

    // ------------------------------------------------ delay every history response
    await page.route(HISTORY_URL, async (route) => {
      if (route.request().method() !== "GET") {
        return route.continue();
      }
      await new Promise((resolve) => setTimeout(resolve, HISTORY_DELAY_MS));
      await route.continue();
    });

    // ------------------------------------------------ 1. fresh load: restoration window
    const reloadPromise = page.reload();
    const firstWindow = await observeRestoreWindow(page, timeline, t0, "initial load");
    await reloadPromise;
    const postsBeforeRestore = chatPosts.filter((at) => at < firstWindow.respondedAt);
    await page.screenshot({ path: path.join(dir, "01-restored-ready.png") });

    results.initialLoad = {
      conversationId: firstWindow.conversationId,
      samplesDuringRestore: firstWindow.samples.length,
      allInputSamplesDisabled: firstWindow.samples.every((s) => s.inputDisabled),
      allSendSamplesDisabled: firstWindow.samples.every((s) => s.sendDisabled),
      loadingIndicatorSeen: firstWindow.samples.some((s) => s.loadingShown),
      forcedSendAttempted: firstWindow.forcedClickTried,
      chatPostsBeforeRestore: postsBeforeRestore.length,
      msFromHistoryResponseToEnabled: firstWindow.enabledAt - firstWindow.respondedAt,
    };
    expect(firstWindow.samples.length).toBeGreaterThan(3);
    expect(firstWindow.samples.every((s) => s.inputDisabled && s.sendDisabled)).toBe(true);
    expect(postsBeforeRestore).toHaveLength(0);

    // ------------------------------------------------ 2. send immediately after restoration
    const input = page.getByLabel("Chat message");
    await input.fill(QUESTION);
    await page.getByRole("button", { name: "Send" }).click();
    const sentAt = Date.now() - t0;
    timeline.push({ at: sentAt, event: "sent", detail: { msAfterEnabled: sentAt - firstWindow.enabledAt } });
    results.sendMsAfterEnabled = sentAt - firstWindow.enabledAt;

    const userBubble = chatMessage(page, QUESTION);
    await expect(userBubble).toBeVisible({ timeout: 5000 });
    const draftArea = page.getByTestId("draft-answer");
    const watchDraft = (async () => {
      draftSeen = await draftArea
        .waitFor({ state: "visible", timeout: 240_000 })
        .then(() => true)
        .catch(() => false);
    })();

    const assistantBubbles = page.locator(".rounded-lg.bg-muted");
    // Streaming disables the input; it is re-enabled when the answer is done.
    await expect(input).toBeDisabled({ timeout: 5000 });
    await expect(input).toBeEnabled({ timeout: 300_000 });
    await expect(assistantBubbles.last()).not.toHaveText("", { timeout: 10_000 });
    await expect(userBubble).toBeVisible();
    const answerText = (await assistantBubbles.last().innerText()).trim();
    timeline.push({ at: Date.now() - t0, event: "answer complete", detail: { chars: answerText.length } });
    await page.screenshot({ path: path.join(dir, "02-answer-with-question.png") });
    await Promise.race([watchDraft, page.waitForTimeout(100)]);
    results.draftAreaObserved = draftSeen;
    results.afterAnswer = { userMessageVisible: true, assistantAnswerChars: answerText.length };

    // ------------------------------------------------ 3. away and straight back (old 10 s cache window)
    // Exact attribute match: getByLabel("Conversation history") would also
    // match the "Show/Hide conversation history" toggle buttons.
    const sidebar = page.locator('[aria-label="Conversation history"]');
    if (!(await sidebar.isVisible())) {
      await page.getByRole("button", { name: "Show conversation history" }).click({ timeout: 10_000 });
    }
    const switchStartedAt = Date.now();
    await page.getByRole("button", { name: "New chat" }).click({ timeout: 10_000 });
    await expect(chatMessage(page, QUESTION)).not.toBeVisible({ timeout: 10_000 });
    await expect(input).toBeEnabled({ timeout: 30_000 });
    const firstConversationButton = page.locator(
      '[aria-label="Conversation history"] button[type="button"]:not([aria-current="true"]):not([aria-label^="Delete"]):not([aria-label^="Rename"])'
    );
    await expect(firstConversationButton).toHaveCount(1, { timeout: 15_000 });
    const backWindowPromise = observeRestoreWindow(page, timeline, t0, "return via sidebar");
    await firstConversationButton.click({ timeout: 10_000 });
    const backWindow = await backWindowPromise;
    const msSinceLeaving = Date.now() - switchStartedAt;
    await expect(chatMessage(page, QUESTION)).toBeVisible({ timeout: 10_000 });
    await expect(assistantBubbles.last()).toContainText(answerText.slice(0, 30));
    await page.screenshot({ path: path.join(dir, "03-returned-via-sidebar.png") });
    results.returnViaSidebar = {
      conversationId: backWindow.conversationId,
      sameConversation: backWindow.conversationId === firstWindow.conversationId,
      msBetweenLeavingAndRestored: msSinceLeaving,
      allInputSamplesDisabled: backWindow.samples.every((s) => s.inputDisabled),
      bothMessagesShown: true,
    };
    expect(backWindow.conversationId).toBe(firstWindow.conversationId);
    expect(backWindow.samples.every((s) => s.inputDisabled && s.sendDisabled)).toBe(true);

    // ------------------------------------------------ 4. reload: both messages persist
    // A reload does not keep the active conversation: useActiveConversation
    // adopts the most recent EMPTY conversation (here, the one "New chat"
    // just created) or creates a new one. So, like a user, reopen the
    // question's conversation from the sidebar after the reload.
    const reload2 = page.reload();
    const reloadLandingWindow = await observeRestoreWindow(page, timeline, t0, "reload (landing conversation)");
    await reload2;
    if (!(await sidebar.isVisible())) {
      await page.getByRole("button", { name: "Show conversation history" }).click({ timeout: 10_000 });
    }
    const questionConversation = sidebar.getByRole("button", {
      name: new RegExp(`^${QUESTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    });
    await expect(questionConversation).toHaveCount(1, { timeout: 15_000 });
    const reloadWindowPromise = observeRestoreWindow(page, timeline, t0, "after reload, reopened via sidebar");
    await questionConversation.click({ timeout: 10_000 });
    const reloadWindow = await reloadWindowPromise;
    await expect(chatMessage(page, QUESTION)).toBeVisible({ timeout: 10_000 });
    await expect(assistantBubbles.last()).toContainText(answerText.slice(0, 30));
    await page.screenshot({ path: path.join(dir, "04-after-reload.png") });

    const saved = await page.request.get(
      `/api/conversations/${firstWindow.conversationId}/messages?workspaceId=${encodeURIComponent(workspaceId)}`
    );
    const savedBody = (await saved.json()) as { messages: Array<{ role: string; content: string }> };
    fs.writeFileSync(path.join(dir, "conversation-messages.json"), JSON.stringify(savedBody, null, 2));
    results.afterReload = {
      landingConversationId: reloadLandingWindow.conversationId,
      landingIsQuestionConversation: reloadLandingWindow.conversationId === firstWindow.conversationId,
      reopenedConversationId: reloadWindow.conversationId,
      allInputSamplesDisabledDuringReopen: reloadWindow.samples.every((s) => s.inputDisabled),
      assistantAnswerVisible: true,
      sameConversation: reloadWindow.conversationId === firstWindow.conversationId,
      userMessageVisible: true,
      savedRoles: savedBody.messages.map((m) => m.role),
      savedUserMessageMatches: savedBody.messages[0]?.content === QUESTION,
    };
    expect(reloadWindow.conversationId).toBe(firstWindow.conversationId);
    expect(reloadWindow.samples.every((s) => s.inputDisabled && s.sendDisabled)).toBe(true);
    expect(savedBody.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(savedBody.messages[0].content).toBe(QUESTION);

    results.chatPosts = chatPosts.length;
    expect(chatPosts).toHaveLength(1);
    fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ results, timeline }, null, 2));
  });
});
