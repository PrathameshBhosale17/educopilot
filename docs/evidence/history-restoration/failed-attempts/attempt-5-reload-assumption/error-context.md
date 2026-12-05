# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: history-restoration.spec.ts >> Conversation history restoration race >> blocks sending until history is restored, then keeps the sent message and answer
- Location: tests\e2e\history-restoration.spec.ts:112:7

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: locator('ul[aria-live="polite"]').getByText('In one or two sentences, what is this document about?', { exact: true })
Expected: visible
Timeout: 10000ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" with timeout 10000ms
  - waiting for locator('ul[aria-live="polite"]').getByText('In one or two sentences, what is this document about?', { exact: true })

```

```yaml
- complementary:
  - link "EduCopilot":
    - /url: /
  - navigation "Main":
    - link "Workspaces":
      - /url: /dashboard
  - button "Switch workspace": Restore E2E 1795026844439
  - button "Open user menu": E E2E restore e2e-restore-1795026843106-t7t6po@example.test
- main:
  - link "Back to Workspaces":
    - /url: /dashboard
  - heading "Restore E2E 1795026844439" [level=1]
  - paragraph: Your learning workspace
  - paragraph: E2E restore
  - tabpanel "Video":
    - text: Current Lesson
    - paragraph: No lesson video yet
    - paragraph: Upload an MP4 or add a YouTube video to start learning.
  - tabpanel "AI Tutor":
    - text: AI Tutor
    - 'button "Network status: Good connection"': Good connection
    - button "New chat"
    - button "Hide conversation history"
    - list:
      - listitem:
        - button "New conversation Nov 19, 12:04 AM":
          - paragraph: New conversation
          - paragraph: Nov 19, 12:04 AM
        - button "Delete New conversation"
      - listitem:
        - button "In one or two sentences, what is this document about? Nov 19, 12:04 AM":
          - paragraph: In one or two sentences, what is this document about?
          - paragraph: Nov 19, 12:04 AM
        - button "Delete In one or two sentences, what is this document about?"
    - button "Using all workspace materials"
    - paragraph: Ask your AI tutor
    - paragraph: Ask questions about your uploaded course material and learn faster.
    - group "Suggested questions":
      - button "Explain this simply"
      - button "Summarize the material"
      - button "Key concepts"
      - button "Exam questions"
      - button "Explain with an example"
      - button "Compare two concepts"
    - textbox "Chat message":
      - /placeholder: Ask a question about your course material…
    - button "Send" [disabled]
  - tabpanel "Materials":
    - text: Learning Materials
    - button "Add Material"
    - button "Open sample-course-notes.pdf":
      - paragraph: sample-course-notes.pdf
      - text: Ready PDF 2.5 KB Nov 19, 2026
    - button "Delete"
- alert
```

# Test source

```ts
  137 |     await expect(page.getByText("Ready")).toBeVisible({ timeout: 180_000 });
  138 |     timeline.push({ at: Date.now() - t0, event: "PDF ready" });
  139 | 
  140 |     // ------------------------------------------------ delay every history response
  141 |     await page.route(HISTORY_URL, async (route) => {
  142 |       if (route.request().method() !== "GET") {
  143 |         return route.continue();
  144 |       }
  145 |       await new Promise((resolve) => setTimeout(resolve, HISTORY_DELAY_MS));
  146 |       await route.continue();
  147 |     });
  148 | 
  149 |     // ------------------------------------------------ 1. fresh load: restoration window
  150 |     const reloadPromise = page.reload();
  151 |     const firstWindow = await observeRestoreWindow(page, timeline, t0, "initial load");
  152 |     await reloadPromise;
  153 |     const postsBeforeRestore = chatPosts.filter((at) => at < firstWindow.respondedAt);
  154 |     await page.screenshot({ path: path.join(dir, "01-restored-ready.png") });
  155 | 
  156 |     results.initialLoad = {
  157 |       conversationId: firstWindow.conversationId,
  158 |       samplesDuringRestore: firstWindow.samples.length,
  159 |       allInputSamplesDisabled: firstWindow.samples.every((s) => s.inputDisabled),
  160 |       allSendSamplesDisabled: firstWindow.samples.every((s) => s.sendDisabled),
  161 |       loadingIndicatorSeen: firstWindow.samples.some((s) => s.loadingShown),
  162 |       forcedSendAttempted: firstWindow.forcedClickTried,
  163 |       chatPostsBeforeRestore: postsBeforeRestore.length,
  164 |       msFromHistoryResponseToEnabled: firstWindow.enabledAt - firstWindow.respondedAt,
  165 |     };
  166 |     expect(firstWindow.samples.length).toBeGreaterThan(3);
  167 |     expect(firstWindow.samples.every((s) => s.inputDisabled && s.sendDisabled)).toBe(true);
  168 |     expect(postsBeforeRestore).toHaveLength(0);
  169 | 
  170 |     // ------------------------------------------------ 2. send immediately after restoration
  171 |     const input = page.getByLabel("Chat message");
  172 |     await input.fill(QUESTION);
  173 |     await page.getByRole("button", { name: "Send" }).click();
  174 |     const sentAt = Date.now() - t0;
  175 |     timeline.push({ at: sentAt, event: "sent", detail: { msAfterEnabled: sentAt - firstWindow.enabledAt } });
  176 |     results.sendMsAfterEnabled = sentAt - firstWindow.enabledAt;
  177 | 
  178 |     const userBubble = chatMessage(page, QUESTION);
  179 |     await expect(userBubble).toBeVisible({ timeout: 5000 });
  180 |     const draftArea = page.getByTestId("draft-answer");
  181 |     const watchDraft = (async () => {
  182 |       draftSeen = await draftArea
  183 |         .waitFor({ state: "visible", timeout: 240_000 })
  184 |         .then(() => true)
  185 |         .catch(() => false);
  186 |     })();
  187 | 
  188 |     const assistantBubbles = page.locator(".rounded-lg.bg-muted");
  189 |     // Streaming disables the input; it is re-enabled when the answer is done.
  190 |     await expect(input).toBeDisabled({ timeout: 5000 });
  191 |     await expect(input).toBeEnabled({ timeout: 300_000 });
  192 |     await expect(assistantBubbles.last()).not.toHaveText("", { timeout: 10_000 });
  193 |     await expect(userBubble).toBeVisible();
  194 |     const answerText = (await assistantBubbles.last().innerText()).trim();
  195 |     timeline.push({ at: Date.now() - t0, event: "answer complete", detail: { chars: answerText.length } });
  196 |     await page.screenshot({ path: path.join(dir, "02-answer-with-question.png") });
  197 |     await Promise.race([watchDraft, page.waitForTimeout(100)]);
  198 |     results.draftAreaObserved = draftSeen;
  199 |     results.afterAnswer = { userMessageVisible: true, assistantAnswerChars: answerText.length };
  200 | 
  201 |     // ------------------------------------------------ 3. away and straight back (old 10 s cache window)
  202 |     // Exact attribute match: getByLabel("Conversation history") would also
  203 |     // match the "Show/Hide conversation history" toggle buttons.
  204 |     const sidebar = page.locator('[aria-label="Conversation history"]');
  205 |     if (!(await sidebar.isVisible())) {
  206 |       await page.getByRole("button", { name: "Show conversation history" }).click({ timeout: 10_000 });
  207 |     }
  208 |     const switchStartedAt = Date.now();
  209 |     await page.getByRole("button", { name: "New chat" }).click({ timeout: 10_000 });
  210 |     await expect(chatMessage(page, QUESTION)).not.toBeVisible({ timeout: 10_000 });
  211 |     await expect(input).toBeEnabled({ timeout: 30_000 });
  212 |     const firstConversationButton = page.locator(
  213 |       '[aria-label="Conversation history"] button[type="button"]:not([aria-current="true"]):not([aria-label^="Delete"])'
  214 |     );
  215 |     await expect(firstConversationButton).toHaveCount(1, { timeout: 15_000 });
  216 |     const backWindowPromise = observeRestoreWindow(page, timeline, t0, "return via sidebar");
  217 |     await firstConversationButton.click({ timeout: 10_000 });
  218 |     const backWindow = await backWindowPromise;
  219 |     const msSinceLeaving = Date.now() - switchStartedAt;
  220 |     await expect(chatMessage(page, QUESTION)).toBeVisible({ timeout: 10_000 });
  221 |     await expect(assistantBubbles.last()).toContainText(answerText.slice(0, 30));
  222 |     await page.screenshot({ path: path.join(dir, "03-returned-via-sidebar.png") });
  223 |     results.returnViaSidebar = {
  224 |       conversationId: backWindow.conversationId,
  225 |       sameConversation: backWindow.conversationId === firstWindow.conversationId,
  226 |       msBetweenLeavingAndRestored: msSinceLeaving,
  227 |       allInputSamplesDisabled: backWindow.samples.every((s) => s.inputDisabled),
  228 |       bothMessagesShown: true,
  229 |     };
  230 |     expect(backWindow.conversationId).toBe(firstWindow.conversationId);
  231 |     expect(backWindow.samples.every((s) => s.inputDisabled && s.sendDisabled)).toBe(true);
  232 | 
  233 |     // ------------------------------------------------ 4. reload: both messages persist
  234 |     const reload2 = page.reload();
  235 |     const reloadWindow = await observeRestoreWindow(page, timeline, t0, "reload");
  236 |     await reload2;
> 237 |     await expect(chatMessage(page, QUESTION)).toBeVisible({ timeout: 10_000 });
      |                                               ^ Error: expect(locator).toBeVisible() failed
  238 |     await expect(assistantBubbles.last()).not.toHaveText("");
  239 |     await page.screenshot({ path: path.join(dir, "04-after-reload.png") });
  240 | 
  241 |     const saved = await page.request.get(
  242 |       `/api/conversations/${firstWindow.conversationId}/messages?workspaceId=${encodeURIComponent(workspaceId)}`
  243 |     );
  244 |     const savedBody = (await saved.json()) as { messages: Array<{ role: string; content: string }> };
  245 |     fs.writeFileSync(path.join(dir, "conversation-messages.json"), JSON.stringify(savedBody, null, 2));
  246 |     results.afterReload = {
  247 |       conversationId: reloadWindow.conversationId,
  248 |       sameConversation: reloadWindow.conversationId === firstWindow.conversationId,
  249 |       userMessageVisible: true,
  250 |       savedRoles: savedBody.messages.map((m) => m.role),
  251 |       savedUserMessageMatches: savedBody.messages[0]?.content === QUESTION,
  252 |     };
  253 |     expect(reloadWindow.conversationId).toBe(firstWindow.conversationId);
  254 |     expect(savedBody.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  255 |     expect(savedBody.messages[0].content).toBe(QUESTION);
  256 | 
  257 |     results.chatPosts = chatPosts.length;
  258 |     expect(chatPosts).toHaveLength(1);
  259 |     fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ results, timeline }, null, 2));
  260 |   });
  261 | });
  262 | 
```