# Team 4C Streaming UX Fixes — Implementation and Browser Verification Report

| Item | Value |
|---|---|
| Project | EduCopilot — Team 4C frontend (Next.js) integrated with the Team 4A/4B backend |
| Repository | `D:\Accion-Project\integration` |
| Branch | `integration/4c-contract` |
| HEAD | `23f955e` |
| Report date | 18 November 2026 |
| Scope | Two Team 4C fixes found by the draft-streaming browser verification: an empty assistant bubble (Defect 1) and raw internal stream errors shown to users (Defect 2) |
| Status | Both fixes implemented, covered by automated tests, and checked in a real browser with draft streaming enabled and disabled. One assertion could not be checked in the browser because of a capture limitation (§4.4). A separate, unresolved Team 4C defect was found during testing (§6). |

---

## 1. Purpose

This report records the implementation and verification of two defects found during the end-to-end
browser verification of draft streaming (`TEAM_B_STREAM_DRAFTS`):

- **Defect 1 — empty assistant bubble.** With drafts enabled, an empty grey assistant bubble appeared above
  the draft area while the model was generating. After a mid-stream error, the empty bubble stayed above
  the error message.
- **Defect 2 — raw internal stream errors.** When the backend connection dropped after the stream had
  started, the browser showed the raw internal error text `terminated` (from Node's `fetch`) instead of a
  safe message.

Both defects are in Team 4C code. Neither involves the backend or the Team 4AB implementation.

## 2. Implementation

Only two application files were changed:

| File | Defect |
|---|---|
| `team4c/components/chat/ChatPanel.tsx` | Defect 1 |
| `team4c/app/api/chat/route.ts` | Defect 2 |

The streaming protocol, the draft event contract, conversation switching, history restoration and
follow-up behaviour were not changed.

### 2.1 Defect 1 — `ChatPanel.tsx`

**Cause.** The AI SDK creates the assistant message as soon as its stream starts, before any verified
text exists. With drafts enabled, the draft parts arrive first. After a mid-stream error, no text may
arrive at all. ChatPanel rendered the assistant bubble (`rounded-lg bg-muted`) for this empty message.
With drafts disabled the problem was not visible, because the backend sends the verified answer in one
burst.

**Change.**

- An assistant message with no text renders no bubble.
- The virtualized list row (`<li>`) is still rendered, so the virtualizer's item count and height
  measurement are unchanged.
- User messages are always rendered as before. Citation rendering is unchanged.
- When verified text arrives, the normal assistant bubble appears with the same classes
  (`rounded-lg bg-muted`) that the end-to-end tests rely on.

### 2.2 Defect 2 — `route.ts`

**Cause.** After the HTTP 200 stream has started, a failure reaches the browser only through the
`onError` callback of `createUIMessageStream`. That callback returned `error.message` unchanged, so an
undici `TypeError: terminated` (Team B's connection dropping) was shown to the user as `terminated`.

**Change.** A new `streamErrorMessage()` function now handles `onError` on the streaming path:

| Error | Message shown to the user |
|---|---|
| Team B's own in-band `{"type":"error","detail"}` event (now thrown as `SafeStreamError`) | The `detail` text, unchanged |
| Stream ended without a `done` event (now thrown as `SafeStreamError`) | "The query service ended the stream unexpectedly." (unchanged) |
| `TeamBStreamProtocolError` (malformed event) | "The query service returned an invalid response." (unchanged) |
| Any other error, for example `TypeError: terminated` or a database error while saving | "The query service is temporarily unavailable." |

- Unexpected errors are logged on the server as
  `[chat] Streaming answer failed after the response started: <name>: <message>`, so the real cause is
  still available for diagnosis.
- The replacement text is the same message that the existing pre-stream failure path already returns.
- Abort handling is unchanged. An abort stops the stream quietly, with no error part and no error log.
- The non-streaming fallback path's `onError` was not changed. It was outside the scope of Defect 2.

## 3. Automated test evidence

### 3.1 New tests

| File | Tests | What they cover |
|---|---|---|
| `team4c/tests/unit/chat-api.test.ts` | 12 (6 cases, each run with drafts enabled and disabled) | `TypeError: terminated` mid-stream shows the safe message (the draft is still cleared before the error part when drafts are on); a database error text is never shown; Team B's in-band `detail` is unchanged; the "ended the stream unexpectedly" message is unchanged; the protocol error message is unchanged; an abort produces no error part, no error log and no saved message |
| `team4c/tests/component/ChatPanel.test.tsx` | 8 | No empty bubble while drafting (drafts on); no empty bubble while "Thinking…", for an assistant message with empty text or no parts (drafts off); the bubble appears with its normal classes when verified text arrives; no empty bubble after a mid-stream error (drafts on and off); no empty bubble after an abort (drafts on and off); an earlier completed answer keeps its bubble while the next request is still empty |

### 3.2 Regression sensitivity

Each fix was briefly reverted to the old behaviour, the new tests were run, and the fix was restored:

| Old behaviour restored | Result |
|---|---|
| Old `onError` in `route.ts` | 4 of the 12 route tests failed (the two leak cases, drafts on and off). The other 8 passed, as intended: they check behaviour that must not change. |
| Old rendering in `ChatPanel.tsx` (bubble always rendered) | All 8 ChatPanel tests failed |

### 3.3 Test runs

| Check | Result |
|---|---|
| New route tests | 12/12 passed |
| New ChatPanel tests | 8/8 passed |
| Focused chat and draft tests (15 files) | 327/327 passed |
| TypeScript (`npx tsc --noEmit`) | Passed |
| ESLint on the 4 changed files | 0 errors, 1 warning. The warning is the existing React Compiler notice for `useVirtualizer()` in `ChatPanel.tsx`; it predates this work. |
| Full frontend Vitest suite, first run | 923/924. `tests/unit/mongodb.test.ts` exceeded its 2000 ms timeout under full parallel load. It passed 3 out of 3 times when run alone. |
| Full frontend Vitest suite, rerun | **924/924 passed, 74 files** |

## 4. Real-browser verification

### 4.1 Environment

| Component | Detail |
|---|---|
| Browser | Chromium (Playwright 1.62.1), headless |
| Frontend | Team 4C Next.js dev server (`npm run dev -- -p 3000`) with `USE_MOCK_TEAM_A=false` and `USE_MOCK_TEAM_B=false` |
| Backend | FastAPI (`uvicorn app.main:app`, port 8001), Qdrant in embedded local mode |
| Model | Ollama `llama3:latest` for answers, `all-minilm` for embeddings |
| Database | Local MongoDB |
| Launcher | A scratchpad copy of `D:\Accion-Project\.work\demo\start-demo.ps1`, with the same backend settings and secret handling. `TEAM_B_STREAM_DRAFTS` was set on the frontend process only. |
| Data | An existing test account and workspace with `sample-course-notes.pdf` ingested |

**How the backend failure was produced.** While a request was in progress, the backend process tree was
killed with `taskkill`. With drafts enabled, this happened while the draft was visible. With drafts
disabled, it happened while "Thinking…" was shown.

**How abort was produced.** The page was reloaded mid-request, which is a real browser disconnect. The UI
has no Stop button.

The test driver checked the page every 150 ms. It recorded the draft area, status label, assistant
bubbles (including empty ones), citation chips and the error banner text. It also queried the
conversation messages API to check what was saved.

### 4.2 Drafts enabled (`TEAM_B_STREAM_DRAFTS=true`)

| Scenario | Result | Main observations |
|---|---|---|
| Completed answer | **11/11 passed** | Across 126 snapshots, no empty assistant bubble appeared. The "Drafting — verifying sources…" label and the dashed, italic draft area appeared in all 23 snapshots that showed a draft. There were no citation chips or markers in the draft. The draft was cleared before the first verified text, the verified answer replaced it, and 3 citation chips (Page 1–3) matched the stream's citation data. |
| Abort (page reload mid-draft) | **6/6 passed** | No stale draft during 90 s of observation; no empty bubble; no error banner; 0 messages saved for the request |
| Backend killed mid-draft, run 1 | **7/8** (one assertion not checked; see §4.4) | The banner showed "The query service is temporarily unavailable." with no `terminated` text. There was no empty bubble. The draft was gone in the first snapshot after Chrome reported the request failed: about 130 ms after the failure was reported, and about 0.5 s after `taskkill` was issued. 0 messages were saved. |
| Backend killed mid-draft, run 2 | **7/8** (same assertion not checked) | Same banner text, no empty bubble, draft gone about 0.5 s after `taskkill` was issued, 0 messages saved |

In both kill runs, the frontend server log contains
`[chat] Streaming answer failed after the response started: TypeError: terminated`. This shows that the
raw cause was logged on the server while the browser showed only the safe message.

### 4.3 Drafts disabled (`TEAM_B_STREAM_DRAFTS=false`)

| Scenario | Result | Main observations |
|---|---|---|
| Completed answer | **7/7 passed** | No draft area and no draft parts in the stream; "Thinking…" shown while waiting; no empty assistant bubble; verified answer rendered with 3 citation chips matching the stream |
| Abort (reload during "Thinking…") | **6/6 passed** | No stale draft, no empty bubble, no error banner, 0 messages saved |
| Backend killed during "Thinking…" | **8/8 passed** | `/api/chat` returned HTTP 502 with `{"error":"The query service is temporarily unavailable."}`, and the banner showed this message. There was no empty bubble and no draft parts, and 0 messages were saved. |

With drafts disabled, the real backend holds back all output until the verified answer is ready. A
backend failure can therefore only happen before the first byte, so it takes the existing pre-stream 502
path. The mid-stream error path cannot be reached with the real backend in this mode. With drafts
disabled, it is covered only by the automated route tests (§3.1).

### 4.4 Assertion not checked in the browser (Playwright capture limitation)

In both drafts-enabled kill runs, Chrome marked the `/api/chat` request as `net::ERR_ABORTED` when the
backend died. Playwright then returned no response body for that request. As a result:

- The assertion "a draft clear part was sent on the error path" **could not be evaluated** and is
  recorded as a failed check (the 1 of 8 in each run).
- The check "no stream error part contains `terminated`" passed only because there was no captured body
  to inspect. It is **not** evidence about the stream contents.

The mid-stream response body was **not** captured in the browser. The evidence for Defect 2 in the
browser is the visible banner text and the server log line. The order of the clear part and the error
part on this path is covered by automated route tests only.

## 5. Evidence locations

All evidence is in the session scratchpad directory:
`<SCRATCH>\`.
This is a temporary location. Copy anything you want to keep somewhere permanent.

**Evidence folder:** `evidence-fixes-20261118-223608`

| Subfolder | Contents |
|---|---|
| `drafts-on-happy` | `results.json` (checks and timeline), `log.txt`, `draft-visible.png`, `final.png`, `chat-response.sse.txt` (captured stream, 6086 bytes), `conversation-messages.json` |
| `drafts-on-abort` | `results.json`, `log.txt`, `before-abort.png`, `after-abort.png`, `conversation-messages.json` |
| `drafts-on-error` | `results.json`, `log.txt`, `before-error.png`, `after-error.png`, `conversation-messages.json`, `chat-response.sse.txt` (**0 bytes**: body not captured, see §4.4) |
| `drafts-on-error-run2` | Same files as `drafts-on-error` (second backend-kill run); `chat-response.sse.txt` is also **0 bytes** |
| `drafts-off-happy` | `results.json`, `log.txt`, `final.png`, `chat-response.sse.txt` (captured stream, 1936 bytes), `conversation-messages.json` (no draft screenshot, because no draft exists in this mode) |
| `drafts-off-abort` | `results.json`, `log.txt`, `before-abort.png`, `after-abort.png`, `conversation-messages.json` |
| `drafts-off-error` | `results.json`, `log.txt`, `before-error.png`, `after-error.png`, `conversation-messages.json`, `chat-response.sse.txt` (the 502 body `{"error":"The query service is temporarily unavailable."}`), `browser-console.txt` (the browser's 502 resource error) |
| `row-probe-drafts-on`, `row-probe-drafts-on-cold` | `rows.json` (row position and height dumps), `drafting.png`, `final.png`: correct rendering when sending 2 s after the conversation is available (`-cold`: after unloading the model from Ollama memory) |
| `row-probe-race-drafts-on-1`, `row-probe-race-drafts-on-2` | `rows.json`, `drafting.png`, `final.png`: sending immediately with drafts enabled (reproductions of the defect in §6) |
| `row-probe-race-drafts-off` | `rows.json`, `final.png`: sending immediately with drafts disabled (reproduction of the defect in §6) |

**Server logs** (in `logs\`):

| Log | Relevant content |
|---|---|
| `run-20261118-223610-drafts-true\frontend.log`, line 178 | `[chat] Streaming answer failed after the response started: TypeError: terminated` (kill run 1) |
| `run-20261118-224203-drafts-true\frontend.log`, line 30 | The same line (kill run 2) |
| `run-20261118-224252-drafts-false\frontend.log` | Drafts-disabled runs; no such line, as expected for the pre-stream 502 path |

Earlier evidence from the first draft-streaming verification (`evidence\`) was not changed by this rerun.

## 6. Additional defect discovered (unresolved, Team 4C)

**User message disappears during asynchronous history restoration.**

| Item | Detail |
|---|---|
| Symptom | The user's question disappears from the chat panel. Only the assistant row remains: the draft area while generating, then the verified answer. |
| Trigger | Sending a message immediately after the conversation becomes available (the input is enabled) |
| Reproduced | 3 out of 3 times: drafts enabled (2 runs) and drafts disabled (1 run). Sending 2 s later rendered correctly. |
| Effect | Display only. The user message is still saved in MongoDB, and the answer still renders. |
| Likely cause (from code reading) | The input is enabled as soon as a conversation ID exists (`team4c/components/chat/ChatPanel.tsx`, around line 373). Saved history is loaded separately. When it arrives after the user has sent a message, `setMessages(initialMessages)` replaces the local message list, which removes the just-sent user message (`team4c/hooks/useChatStream.ts`, around lines 560–561). |
| Relationship to these fixes | Found during this testing. It was not introduced or fixed by the two streaming changes: the Defect 1 change only hides assistant messages without text, and user messages are always rendered. It also occurs with drafts disabled. |
| Effect on evidence | Some screenshots from the scripted runs (for example `drafts-on-happy\draft-visible.png` and `drafts-on-error-run2\before-error.png`) do not show the user's question because the driver sends immediately. This does not affect the assertions for Defects 1 and 2. |

## 7. Ownership and limitations

| Category | Items |
|---|---|
| Team 4C implementation fixes | Defect 1 (`ChatPanel.tsx`) and Defect 2 (`route.ts`) |
| Verified in the browser | No empty assistant bubble while drafting, while "Thinking…", after a mid-stream error or after an abort (drafts on and off); draft label and dashed area; draft cleared after backend failure; safe error banner text after mid-stream failure (drafts on) and pre-stream failure (drafts off); completed answers and citations; abort behaviour; nothing saved for failed or aborted requests |
| Covered only by automated tests | Clear part sent before the error part on a mid-stream failure; mid-stream failure handling with drafts disabled; database-error text replacement; unchanged in-band `detail`, "ended unexpectedly" and protocol messages |
| Capture limitation | The mid-stream response body was not captured by Playwright (Chrome `ERR_ABORTED`, §4.4). One assertion per drafts-enabled kill run could not be evaluated. |
| Separate unresolved defect | User message disappears during asynchronous history restoration (§6), Team 4C |
| Other limitations | Team B's in-band error `detail` is shown unchanged; it is trusted to be safe (currently a fixed backend message). A database failure while saving now shows "The query service is temporarily unavailable."; the real cause is in the server log. |

No Team 4AB or backend code was changed, and no defect in this report is attributed to Team 4AB.

## 8. Git and file integrity

| Check | Result |
|---|---|
| Application code changed during browser verification | None. All `team4c/` file hashes matched the post-fix snapshot. |
| Application files changed by the fixes | `team4c/components/chat/ChatPanel.tsx`, `team4c/app/api/chat/route.ts` |
| Test files changed by the fixes | `team4c/tests/unit/chat-api.test.ts`, `team4c/tests/component/ChatPanel.test.tsx` (tests appended) |
| Environment files | Not changed |
| Git operations | No commit, push, staging, reset, stash or branch switch |
| Branch | `integration/4c-contract` (unchanged) |
| HEAD | `23f955e` (unchanged) |
| `git status` | Identical before and after the fixes and the browser verification. The only new entry is this report (`?? docs/Team4C_Streaming_UX_Fixes_Browser_Verification_Report.md`). |
| Earlier evidence | Preserved; new results were written to a separate timestamped folder |
| Side effects | `next dev` recreated `team4c/AGENTS.md` and `team4c/CLAUDE.md` on each start; both were removed after testing. Test conversations were added to the existing test workspace in local MongoDB. |

The `team4c/` directory is untracked as a whole in this repository, so its file changes do not appear in
`git diff`. File changes were checked by comparing SHA-256 hashes of all `team4c/` files, excluding
`node_modules`, `.next`, `.local-uploads`, `test-results` and `tsconfig.tsbuildinfo`.
