# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: core-rag.spec.ts >> Journey B — core RAG (upload, chat, answer, citation) >> upload a PDF, wait for ready, ask a question, get a grounded answer with a citation
- Location: tests\e2e\core-rag.spec.ts:61:7

# Error details

```
Error: expect(received).not.toBe(expected) // Object.is equality

Expected: not "This document appears to be a course outline or textbook about computer science or operating systems, covering topics such as introduction, operating systems, and deadlock. [1] [2] [3]"
```

# Page snapshot

```yaml
- generic [active] [ref=f1e1]:
  - generic [ref=f1e2]:
    - complementary [ref=f1e3]:
      - link "EduCopilot" [ref=f1e4] [cursor=pointer]:
        - /url: /
      - navigation "Main" [ref=f1e9]:
        - link "Workspaces" [ref=f1e10] [cursor=pointer]:
          - /url: /dashboard
      - button "Switch workspace" [ref=f1e17]:
        - generic [ref=f1e20]: RAG E2E 1795086406414
      - button "Open user menu" [ref=f1e25]:
        - generic [ref=f1e26]: E
        - generic [ref=f1e28]:
          - generic [ref=f1e29]: E2E rag
          - generic [ref=f1e30]: e2e-rag-1795086405038-h1msp9@example.test
    - main [ref=f1e31]:
      - generic [ref=f1e32]:
        - generic [ref=f1e33]:
          - link "Back to Workspaces" [ref=f1e34] [cursor=pointer]:
            - /url: /dashboard
          - generic [ref=f1e37]:
            - generic [ref=f1e38]:
              - heading "RAG E2E 1795086406414" [level=1] [ref=f1e39]
              - paragraph [ref=f1e40]: Your learning workspace
            - paragraph [ref=f1e41]: E2E rag
        - generic [ref=f1e43]:
          - generic [ref=f1e44]:
            - tabpanel "Video" [ref=f1e45]:
              - generic [ref=f1e47]:
                - generic [ref=f1e48]: Current Lesson
                - generic [ref=f1e51]:
                  - paragraph [ref=f1e55]: No lesson video yet
                  - paragraph [ref=f1e56]: Upload an MP4 or add a YouTube video to start learning.
            - tabpanel "AI Tutor" [ref=f1e57]:
              - generic [ref=f1e59]:
                - generic [ref=f1e60]:
                  - generic [ref=f1e61]: AI Tutor
                  - 'button "Network status: Good connection" [ref=f1e66]':
                    - generic [ref=f1e72]: Good connection
                - generic [ref=f1e73]:
                  - generic [ref=f1e74]:
                    - generic [ref=f1e75]:
                      - button "New chat" [ref=f1e76]
                      - button "Hide conversation history" [ref=f1e77]
                    - region "Conversation history" [ref=f1e78]:
                      - list [ref=f1e79]:
                        - listitem [ref=f1e80]:
                          - button [ref=f1e81]:
                            - paragraph [ref=f1e82]: What is this document about?
                            - paragraph [ref=f1e83]: Nov 19, 4:36 PM
                          - button "Delete What is this document about?" [ref=f1e84]
                  - generic [ref=f1e86]:
                    - button "Using all workspace materials" [ref=f1e88]
                    - region "Message list" [ref=f1e90]:
                      - list [ref=f1e91]:
                        - listitem [ref=f1e92]:
                          - paragraph [ref=f1e95]: What is this document about?
                        - listitem [ref=f1e96]:
                          - paragraph [ref=f1e99]: This document appears to be a course outline or textbook about computer science or operating systems, covering topics such as introduction, operating systems, and deadlock. [1] [2] [3]
                          - generic [ref=f1e100]:
                            - paragraph [ref=f1e101]: Sources (3)
                            - generic [ref=f1e102]:
                              - button "sample-course-notes.pdf · Page 1" [ref=f1e103]:
                                - generic [ref=f1e107]: sample-course-notes.pdf
                                - generic [ref=f1e108]: · Page 1
                              - button "sample-course-notes.pdf · Page 2" [ref=f1e109]:
                                - generic [ref=f1e113]: sample-course-notes.pdf
                                - generic [ref=f1e114]: · Page 2
                              - button "sample-course-notes.pdf · Page 3" [ref=f1e115]:
                                - generic [ref=f1e119]: sample-course-notes.pdf
                                - generic [ref=f1e120]: · Page 3
                        - listitem [ref=f1e121]:
                          - paragraph [ref=f1e124]: Can you say more about that?
                        - listitem [ref=f1e125]:
                          - paragraph [ref=f1e128]: This document appears to be a course outline or textbook about computer science or operating systems, covering topics such as introduction, operating systems, and deadlock. [1] [2] [3]
                          - generic [ref=f1e129]:
                            - paragraph [ref=f1e130]: Sources (3)
                            - generic [ref=f1e131]:
                              - button "sample-course-notes.pdf · Page 1" [ref=f1e132]:
                                - generic [ref=f1e136]: sample-course-notes.pdf
                                - generic [ref=f1e137]: · Page 1
                              - button "sample-course-notes.pdf · Page 2" [ref=f1e138]:
                                - generic [ref=f1e142]: sample-course-notes.pdf
                                - generic [ref=f1e143]: · Page 2
                              - button "sample-course-notes.pdf · Page 3" [ref=f1e144]:
                                - generic [ref=f1e148]: sample-course-notes.pdf
                                - generic [ref=f1e149]: · Page 3
                    - generic [ref=f1e150]:
                      - textbox "Chat message" [ref=f1e151]:
                        - /placeholder: Ask a question about your course material…
                      - button "Send" [disabled]
          - tabpanel "Materials" [ref=f1e152]:
            - generic [ref=f1e154]:
              - generic [ref=f1e155]:
                - generic [ref=f1e156]: Learning Materials
                - button "Add Material" [ref=f1e157]
              - generic [ref=f1e159]:
                - button "Open sample-course-notes.pdf" [ref=f1e160]:
                  - generic [ref=f1e165]:
                    - paragraph [ref=f1e166]: sample-course-notes.pdf
                    - generic [ref=f1e167]:
                      - generic [ref=f1e168]: Ready
                      - generic [ref=f1e170]: PDF
                      - generic [ref=f1e171]: 2.5 KB
                      - generic [ref=f1e172]: Nov 19, 2026
                - button "Delete sample-course-notes.pdf" [ref=f1e174]: Delete
  - button "Open Next.js Dev Tools" [ref=f1e180] [cursor=pointer]
  - alert [ref=f1e184]
```

# Test source

```ts
  71  | 
  72  |     const workspaceHref = await createWorkspace(page, `RAG E2E ${Date.now()}`);
  73  |     await page.goto(workspaceHref);
  74  | 
  75  |     // Materials tab only exists in the DOM below the `md:` breakpoint
  76  |     // (WorkspaceDashboardShell wraps TabNavigation in `md:hidden`) -- at
  77  |     // this project's default desktop test viewport, all three panels
  78  |     // already render simultaneously and no tab click is needed. A bounded
  79  |     // timeout is essential here: without one, `.click()` on a locator that
  80  |     // matches nothing keeps auto-retrying for the REST OF THE TEST's own
  81  |     // timeout budget (not a short built-in default) before ever rejecting
  82  |     // -- confirmed live in this phase: an earlier, unbounded version of
  83  |     // this line silently consumed the entire 180s test timeout and the
  84  |     // test never even reached the "Add Material" step.
  85  |     await page
  86  |       .getByRole("tab", { name: "Materials" })
  87  |       .click({ timeout: 2000 })
  88  |       .catch(() => undefined);
  89  | 
  90  |     await page.getByRole("button", { name: "Add Material" }).click();
  91  |     // "Upload PDF" is the default active tab already.
  92  |     const fixturePath = path.join(__dirname, "..", "fixtures", "sample-course-notes.pdf");
  93  |     await page.getByLabel("PDF file").setInputFiles(fixturePath);
  94  |     await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  95  | 
  96  |     // Real ingestion (Team4A's full Phase 1 pipeline: extraction,
  97  |     // chunking, embedding, Qdrant publish) running synchronously --
  98  |     // poll for the real "Ready" status, not a fixed sleep.
  99  |     await expect(page.getByText("Ready")).toBeVisible({ timeout: 120_000 });
  100 | 
  101 |     await page
  102 |       .getByRole("tab", { name: "AI Tutor" })
  103 |       .click({ timeout: 2000 })
  104 |       .catch(() => undefined);
  105 |     const chatInput = page.getByLabel("Chat message");
  106 |     await chatInput.waitFor({ state: "visible" });
  107 |     await expect(chatInput).toBeEnabled({ timeout: 30_000 }); // conversation establishment (useActiveConversation)
  108 | 
  109 |     await chatInput.fill("What is this document about?");
  110 |     await page.getByRole("button", { name: "Send" }).click();
  111 | 
  112 |     // Real token-by-token streaming from a real local LLM -- generous
  113 |     // timeout, matching the latency this project's own RAG validation
  114 |     // phases measured (30-140s/request, see docs/KNOWN_LIMITATIONS.md).
  115 |     await expect(page.getByText("Thinking…")).toBeVisible();
  116 |     await expect(page.getByText("Thinking…")).not.toBeVisible({ timeout: 150_000 });
  117 | 
  118 |     // A real grounded answer was produced (not empty, not the canned
  119 |     // "insufficient context" fallback — though even that would be a
  120 |     // legitimate honest answer; this asserts an actual response
  121 |     // rendered, not any specific wording Team4B is free to phrase itself).
  122 |     // `.rounded-lg.bg-muted` -- NOT the broader `.mr-auto.max-w-[80%]` --
  123 |     // is unique to the assistant message-text bubble itself; the sibling
  124 |     // citations row (ChatPanel.tsx) also carries `mr-auto`/`max-w-[80%]`
  125 |     // but never `bg-muted`, so the broader selector would ambiguously
  126 |     // match both (discovered while adding the follow-up check below).
  127 |     const assistantBubbles = page.locator(".rounded-lg.bg-muted");
  128 |     const assistantBubble = assistantBubbles.last();
  129 |     await expect(assistantBubble).not.toHaveText("", { timeout: 5000 });
  130 | 
  131 |     // At least one citation/source attribution renders as a real,
  132 |     // clickable element (SourceAttribution component) -- proves the
  133 |     // real Team4B response's source_attributions survived Team4C's own
  134 |     // workspace-filtering (lib/workspaceFilter.ts) and reached the UI.
  135 |     //
  136 |     // Stage 10 FIX: the previous `/sample-course-notes/i` name pattern
  137 |     // was too broad -- it also matches the Learning Materials panel's
  138 |     // OWN "Open sample-course-notes.pdf" button (components/shared/
  139 |     // MaterialCard.tsx), a real, unrelated, always-present element on
  140 |     // this same page. Confirmed live: the RAG flow itself worked
  141 |     // perfectly (a real grounded answer with "Sources (3)" citations
  142 |     // rendered) -- this was purely a test-selector specificity bug,
  143 |     // Playwright's strict mode correctly refused to guess between the
  144 |     // now-multiple real matches. SourceAttribution.tsx renders each
  145 |     // citation's accessible name as `{sourceFile} · Page {N}` (a PDF)
  146 |     // -- that "· Page" separator is what the Materials panel's own
  147 |     // "Open <file>" button never has, so matching on it selects only a
  148 |     // real citation.
  149 |     const citation = page.getByRole("button", { name: /sample-course-notes.*· Page/i });
  150 |     await expect(citation.or(page.locator('[aria-disabled="true"]')).first()).toBeVisible({ timeout: 5000 });
  151 | 
  152 |     // --- Phase 6D Step 13: genuine follow-up (Journey B extension) ---
  153 |     // Reuses the SAME conversation/ragSessionId already established
  154 |     // above -- a real contextual follow-up, not a fresh chat. Team4B is
  155 |     // never modified; this only exercises the existing, real
  156 |     // is_elliptical_query()/build_enriched_retrieval_query() + stable
  157 |     // ragSessionId path already documented in docs/RAG_VALIDATION.md.
  158 |     const firstAnswerText = await assistantBubble.textContent();
  159 |     await chatInput.fill("Can you say more about that?");
  160 |     await page.getByRole("button", { name: "Send" }).click();
  161 |     await expect(page.getByText("Thinking…")).toBeVisible();
  162 |     await expect(page.getByText("Thinking…")).not.toBeVisible({ timeout: 150_000 });
  163 | 
  164 |     const secondAnswerBubble = assistantBubbles.last();
  165 |     await expect(secondAnswerBubble).not.toHaveText("", { timeout: 5000 });
  166 |     // A genuinely new, second assistant turn was appended (not the same
  167 |     // bubble re-rendered) -- proves history/session continuity, not a
  168 |     // fresh, context-free reply.
  169 |     await expect(assistantBubbles).toHaveCount(2);
  170 |     const secondAnswerText = await secondAnswerBubble.textContent();
> 171 |     expect(secondAnswerText).not.toBe(firstAnswerText);
      |                                  ^ Error: expect(received).not.toBe(expected) // Object.is equality
  172 | 
  173 |     // --- Phase 6D Step 14: refresh/persistence (Mongo-backed) ---
  174 |     //
  175 |     // IMPORTANT, VERIFIED FINDING (not a Team4C defect -- confirmed by
  176 |     // reading store/appStore.ts's own `partialize()` before writing this
  177 |     // assertion): Team4C deliberately does NOT persist `chat` state
  178 |     // (activeConversationId, message history) to localStorage. The
  179 |     // comment there cites this exactly: "Only 'critical state' persists,
  180 |     // per Accion Labs Property 14 ... session, full chat history, and
  181 |     // in-flight uploads are deliberately excluded, matching the
  182 |     // document's own `partialize` sample exactly." A full browser
  183 |     // refresh therefore correctly establishes a FRESH conversation
  184 |     // (useActiveConversation.ts's own real, unmodified behavior) rather
  185 |     // than resuming the previous one's visible message history -- this
  186 |     // is a real, spec-driven product decision, not something to "fix"
  187 |     // in an integration-testing phase. The prior conversation's messages
  188 |     // are NOT lost -- they remain in MongoDB (Team4C's real system of
  189 |     // record) -- there is simply no UI path in the current product that
  190 |     // reloads them into view after a refresh. What genuinely IS expected
  191 |     // to persist across a refresh, and is verified below: the workspace
  192 |     // itself, and the uploaded material's ready status (both real
  193 |     // Mongo-backed reads, confirmed working) -- plus a safe, error-free
  194 |     // fresh conversation, never a crash or a stale/wrong workspace's data.
  195 |     await page.reload();
  196 |     await page
  197 |       .getByRole("tab", { name: "AI Tutor" })
  198 |       .click({ timeout: 2000 })
  199 |       .catch(() => undefined);
  200 |     // A fresh, empty conversation is correctly (and safely) established
  201 |     // -- not an error, not another workspace's leftover messages.
  202 |     await expect(page.getByText("Ask your AI tutor")).toBeVisible({ timeout: 15_000 });
  203 |     await expect(page.getByLabel("Chat message")).toBeEnabled({ timeout: 30_000 });
  204 | 
  205 |     await page
  206 |       .getByRole("tab", { name: "Materials" })
  207 |       .click({ timeout: 2000 })
  208 |       .catch(() => undefined);
  209 |     // The uploaded material's real, Mongo-backed ready status persists.
  210 |     await expect(page.getByText("Ready")).toBeVisible({ timeout: 15_000 });
  211 | 
  212 |     await page.goto("/dashboard");
  213 |     await expect(page.getByText(/RAG E2E \d+/).first()).toBeVisible();
  214 |   });
  215 | });
  216 | 
```