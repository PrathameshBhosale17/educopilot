# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: history-restoration.spec.ts >> Conversation history restoration race >> blocks sending until history is restored, then keeps the sent message and answer
- Location: tests\e2e\history-restoration.spec.ts:112:7

# Error details

```
Test timeout of 600000ms exceeded.
```

```
Error: locator.click: Test timeout of 600000ms exceeded.
Call log:
  - waiting for getByRole('button', { name: 'Show conversation history' })

```

# Page snapshot

```yaml
- generic [active] [ref=f2e1]:
  - generic [ref=f2e2]:
    - complementary [ref=f2e3]:
      - link "EduCopilot" [ref=f2e4] [cursor=pointer]:
        - /url: /
      - navigation "Main" [ref=f2e9]:
        - link "Workspaces" [ref=f2e10] [cursor=pointer]:
          - /url: /dashboard
      - button "Switch workspace" [ref=f2e17]:
        - generic [ref=f2e20]: Restore E2E 1795025946200
      - button "Open user menu" [ref=f2e25]:
        - generic [ref=f2e26]: E
        - generic [ref=f2e28]:
          - generic [ref=f2e29]: E2E restore
          - generic [ref=f2e30]: e2e-restore-1795025944806-x01myj@example.test
    - main [ref=f2e31]:
      - generic [ref=f2e32]:
        - generic [ref=f2e33]:
          - link "Back to Workspaces" [ref=f2e34] [cursor=pointer]:
            - /url: /dashboard
          - generic [ref=f2e37]:
            - generic [ref=f2e38]:
              - heading "Restore E2E 1795025946200" [level=1] [ref=f2e39]
              - paragraph [ref=f2e40]: Your learning workspace
            - paragraph [ref=f2e41]: E2E restore
        - generic [ref=f2e43]:
          - generic [ref=f2e44]:
            - tabpanel "Video" [ref=f2e45]:
              - generic [ref=f2e47]:
                - generic [ref=f2e48]: Current Lesson
                - generic [ref=f2e51]:
                  - paragraph [ref=f2e55]: No lesson video yet
                  - paragraph [ref=f2e56]: Upload an MP4 or add a YouTube video to start learning.
            - tabpanel "AI Tutor" [ref=f2e57]:
              - generic [ref=f2e59]:
                - generic [ref=f2e60]:
                  - generic [ref=f2e61]: AI Tutor
                  - 'button "Network status: Good connection" [ref=f2e66]':
                    - generic [ref=f2e72]: Good connection
                - generic [ref=f2e73]:
                  - generic [ref=f2e74]:
                    - generic [ref=f2e75]:
                      - button "New chat" [ref=f2e76]
                      - button "Hide conversation history" [ref=f2e77]
                    - generic "Conversation history" [ref=f2e78]:
                      - list [ref=f2e79]:
                        - listitem [ref=f2e80]:
                          - button [ref=f2e81]:
                            - paragraph [ref=f2e82]: In one or two sentences, what is this document about?
                            - paragraph [ref=f2e83]: Nov 18, 11:49 PM
                          - button "Delete In one or two sentences, what is this document about?" [ref=f2e84]
                  - generic [ref=f2e86]:
                    - button "Using all workspace materials" [ref=f2e88]
                    - list [ref=f2e91]:
                      - listitem [ref=f2e92]:
                        - paragraph [ref=f2e95]: In one or two sentences, what is this document about?
                      - listitem [ref=f2e96]:
                        - paragraph [ref=f2e99]: This document appears to be an introduction to computer science or operating systems, covering general topics, deadlock, and operating system types. [1] [2] [3]
                        - generic [ref=f2e100]:
                          - paragraph [ref=f2e101]: Sources (3)
                          - generic [ref=f2e102]:
                            - button "sample-course-notes.pdf · Page 1" [ref=f2e103]:
                              - generic [ref=f2e107]: sample-course-notes.pdf
                              - generic [ref=f2e108]: · Page 1
                            - button "sample-course-notes.pdf · Page 3" [ref=f2e109]:
                              - generic [ref=f2e113]: sample-course-notes.pdf
                              - generic [ref=f2e114]: · Page 3
                            - button "sample-course-notes.pdf · Page 2" [ref=f2e115]:
                              - generic [ref=f2e119]: sample-course-notes.pdf
                              - generic [ref=f2e120]: · Page 2
                    - generic [ref=f2e121]:
                      - textbox "Chat message" [ref=f2e122]:
                        - /placeholder: Ask a question about your course material…
                      - button "Send" [disabled]
          - tabpanel "Materials" [ref=f2e123]:
            - generic [ref=f2e125]:
              - generic [ref=f2e126]:
                - generic [ref=f2e127]: Learning Materials
                - button "Add Material" [ref=f2e128]
              - generic [ref=f2e130]:
                - button "Open sample-course-notes.pdf" [ref=f2e131]:
                  - generic [ref=f2e136]:
                    - paragraph [ref=f2e137]: sample-course-notes.pdf
                    - generic [ref=f2e138]:
                      - generic [ref=f2e139]: Ready
                      - generic [ref=f2e141]: PDF
                      - generic [ref=f2e142]: 2.5 KB
                      - generic [ref=f2e143]: Nov 18, 2026
                - button "Delete" [ref=f2e145]
  - button "Open Next.js Dev Tools" [ref=f2e151] [cursor=pointer]
  - alert [ref=f2e155]
```

# Test source

```ts
  104 | }
  105 | 
  106 | test.describe("Conversation history restoration race", () => {
  107 |   test.beforeEach(async () => {
  108 |     const backend = process.env.TEAM_A_API_URL ?? "http://localhost:8001";
  109 |     test.skip(!(await isReachable(backend)), `backend ${backend} is not running`);
  110 |   });
  111 | 
  112 |   test("blocks sending until history is restored, then keeps the sent message and answer", async ({ page }) => {
  113 |     test.setTimeout(600_000);
  114 |     const t0 = Date.now();
  115 |     const timeline: Timeline = [];
  116 |     const dir = evidenceDir();
  117 |     const results: Record<string, unknown> = { historyDelayMs: HISTORY_DELAY_MS };
  118 | 
  119 |     const chatPosts: number[] = [];
  120 |     let draftSeen = false;
  121 |     page.on("request", (req) => {
  122 |       if (req.method() === "POST" && new URL(req.url()).pathname === "/api/chat") {
  123 |         chatPosts.push(Date.now() - t0);
  124 |         timeline.push({ at: Date.now() - t0, event: "POST /api/chat" });
  125 |       }
  126 |     });
  127 | 
  128 |     // ------------------------------------------------ setup: account, workspace, ready PDF
  129 |     const account = uniqueTestAccount("restore");
  130 |     await signUp(page, account);
  131 |     const workspaceHref = await createWorkspace(page, `Restore E2E ${Date.now()}`);
  132 |     const workspaceId = workspaceHref.split("/").filter(Boolean).pop()!;
  133 |     await page.goto(workspaceHref);
  134 |     await page.getByRole("button", { name: "Add Material" }).click();
  135 |     await page.getByLabel("PDF file").setInputFiles(path.join(__dirname, "..", "fixtures", "sample-course-notes.pdf"));
  136 |     await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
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
  202 |     const sidebar = page.getByLabel("Conversation history");
  203 |     if (!(await sidebar.isVisible().catch(() => false))) {
> 204 |       await page.getByRole("button", { name: "Show conversation history" }).click();
      |                                                                             ^ Error: locator.click: Test timeout of 600000ms exceeded.
  205 |     }
  206 |     const switchStartedAt = Date.now();
  207 |     await page.getByRole("button", { name: "New chat" }).click();
  208 |     await expect(chatMessage(page, QUESTION)).not.toBeVisible({ timeout: 10_000 });
  209 |     await expect(input).toBeEnabled({ timeout: 30_000 });
  210 |     const firstConversationButton = page.locator(
  211 |       '[aria-label="Conversation history"] button[type="button"]:not([aria-current="true"]):not([aria-label^="Delete"])'
  212 |     );
  213 |     await expect(firstConversationButton).toHaveCount(1, { timeout: 15_000 });
  214 |     const backWindowPromise = observeRestoreWindow(page, timeline, t0, "return via sidebar");
  215 |     await firstConversationButton.click();
  216 |     const backWindow = await backWindowPromise;
  217 |     const msSinceLeaving = Date.now() - switchStartedAt;
  218 |     await expect(chatMessage(page, QUESTION)).toBeVisible({ timeout: 10_000 });
  219 |     await expect(assistantBubbles.last()).toContainText(answerText.slice(0, 30));
  220 |     await page.screenshot({ path: path.join(dir, "03-returned-via-sidebar.png") });
  221 |     results.returnViaSidebar = {
  222 |       conversationId: backWindow.conversationId,
  223 |       sameConversation: backWindow.conversationId === firstWindow.conversationId,
  224 |       msBetweenLeavingAndRestored: msSinceLeaving,
  225 |       allInputSamplesDisabled: backWindow.samples.every((s) => s.inputDisabled),
  226 |       bothMessagesShown: true,
  227 |     };
  228 |     expect(backWindow.conversationId).toBe(firstWindow.conversationId);
  229 |     expect(backWindow.samples.every((s) => s.inputDisabled && s.sendDisabled)).toBe(true);
  230 | 
  231 |     // ------------------------------------------------ 4. reload: both messages persist
  232 |     const reload2 = page.reload();
  233 |     const reloadWindow = await observeRestoreWindow(page, timeline, t0, "reload");
  234 |     await reload2;
  235 |     await expect(chatMessage(page, QUESTION)).toBeVisible({ timeout: 10_000 });
  236 |     await expect(assistantBubbles.last()).not.toHaveText("");
  237 |     await page.screenshot({ path: path.join(dir, "04-after-reload.png") });
  238 | 
  239 |     const saved = await page.request.get(
  240 |       `/api/conversations/${firstWindow.conversationId}/messages?workspaceId=${encodeURIComponent(workspaceId)}`
  241 |     );
  242 |     const savedBody = (await saved.json()) as { messages: Array<{ role: string; content: string }> };
  243 |     fs.writeFileSync(path.join(dir, "conversation-messages.json"), JSON.stringify(savedBody, null, 2));
  244 |     results.afterReload = {
  245 |       conversationId: reloadWindow.conversationId,
  246 |       sameConversation: reloadWindow.conversationId === firstWindow.conversationId,
  247 |       userMessageVisible: true,
  248 |       savedRoles: savedBody.messages.map((m) => m.role),
  249 |       savedUserMessageMatches: savedBody.messages[0]?.content === QUESTION,
  250 |     };
  251 |     expect(reloadWindow.conversationId).toBe(firstWindow.conversationId);
  252 |     expect(savedBody.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  253 |     expect(savedBody.messages[0].content).toBe(QUESTION);
  254 | 
  255 |     results.chatPosts = chatPosts.length;
  256 |     expect(chatPosts).toHaveLength(1);
  257 |     fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ results, timeline }, null, 2));
  258 |   });
  259 | });
  260 | 
```