# Team 4C — Task 12: Stop AI Generation

| Item | Value |
|---|---|
| Date | 2026-11-20 |
| Branch | `integration/4c-contract` (local working tree; nothing staged, committed, pushed, stashed, reset or switched) |
| Source finding | `docs/Team4C_Complete_Integrated_Project_Audit.md` §5.1, defect **PCA-01** (P1) |
| Owner | Team 4C (frontend only) |
| Status | **Implemented and verified by unit and component tests.** Not verified in a browser (§7.3) |

---

## 1. Original audit finding (PCA-01)

> No Stop-generation control; input disabled while streaming. `ChatPanel.tsx` had only Input and Send. `useChatStream.ts` never took `stop` from `useChat()`. Server-side cancellation already existed end to end: Next.js `request.signal` → Team B client `fetch(signal)` → FastAPI `StreamingResponse` disconnect → `aclosing(generate_stream)` → Ollama.

## 2. Root cause

A missing frontend integration step. The installed AI SDK already provides cancellation, and the server chain already honoured it. Nothing in the UI ever triggered it:

- `@ai-sdk/react` **4.0.73** / `ai` **7.0.70** (verified from `node_modules/*/package.json`). `UseChatHelpers` includes `stop: () => void` (`node_modules/@ai-sdk/react/dist/index.d.ts` l.114).
- `AbstractChat.stop` (`node_modules/ai/dist/index.js` ~l.17874) aborts `activeResponse.abortController`. `makeRequest` (~l.18003–18100) passes that controller's signal to `transport.sendMessages` (`DefaultChatTransport` hands it to `fetch`). On abort it sets status `ready`, does **not** call `onError`, and calls `onFinish` with `isAbort: true`.

## 3. Files changed and ownership

| File | Owner | Change |
|---|---|---|
| `team4c/hooks/useChatStream.ts` | Team 4C | Take `stop` from `useChat`. Add a guarded `stopGeneration()`. Expose `stop`, `isStopping`, `stopped`. In `handleFinish`, recognise a student-requested abort; if it was an offline-queue replay, dequeue that item. Clear stop state on send, retry and watchdog |
| `team4c/components/chat/ChatPanel.tsx` | Team 4C | Stop button replaces Send while streaming. "Response stopped" status line |
| `team4c/tests/component/ChatPanel.test.tsx` | Team 4C | `stop` added to the mocked `useChat` state. One existing assertion updated (see §7.4). New "Stop generation (Task 12)" block, 10 tests |
| `team4c/tests/unit/useChatStream-stop.test.tsx` | Team 4C | **New**, 8 tests |
| `docs/evidence/stop-generation/Task12_Stop_Generation_Report.md` | Team 4C | This report |

**Not changed:** `team4c/app/api/chat/route.ts`, `team4c/services/teamB/*`, every backend file (`app/**`), every Team 4AB file, every backend test, `.env*`, configuration, the database.

## 4. Implementation details

### 4.1 Hook (`useChatStream.ts`)

- `stopGeneration()` returns immediately unless the current chat instance is streaming (`submitted` or `streaming`) and no Stop was already requested for it. It then records `stopRequestedFor = chatId` (ref for callbacks, state for rendering) and calls `useChat().stop()` **once**. A double click or repeated key press cannot call it twice.
- `handleFinish` computes `stoppedByStudent = isAbort && stopRequestedFor === originChatId`. It clears the pending-stop marker, and for the current chat records `stoppedFor`. The existing abort branch is unchanged: no message stored as complete, no sidebar invalidation, streaming flag cleared, replay promise resolved `false`.
- **Related fix, offline replay:** previously any aborted replay stayed queued and would be re-sent on the next `online` event. That rule still holds for aborts the student did not request (existing test unchanged). A replay the **student stopped** is now removed from the queue, so a question they cancelled is not sent again automatically.
- Return values: `stop`, `isStopping` (Stop requested, abort still settling), and `stopped` (last request of *this* chat instance was stopped by the student, now idle). `stopped` is keyed to `chatId`, so it disappears on a conversation switch. It is cleared by the next send or Retry.
- The stuck-stream watchdog also clears a pending Stop for the instance it abandons.

### 4.2 UI (`ChatPanel.tsx`)

- While `isStreaming`, the Send button is replaced by a Stop button: `variant="outline"`, `size="icon"`, lucide `Square` icon. It is `type="button"`, so it is never a form submit. Its accessible name is "Stop generating" (sr-only text, also the tooltip). It changes to "Stopping…" and becomes disabled after it is pressed.
- When idle, Send returns exactly as before. Stop never appears when nothing is generating (`ready` or `error`).
- After a student Stop, a muted `role="status"` line appears: *"Response stopped. An unfinished answer isn't saved to this conversation — you can ask again."* It is not an error banner, and Retry is not offered.
- Layout: Stop uses the same `size="icon"` and `shrink-0` as Send, so the input row keeps its footprint on mobile and desktop. Same design-system `Button` and focus ring.
- Unchanged: the input stays disabled while streaming (existing behaviour, Requirement 2.3). It re-enables as soon as the stop settles.

## 5. How cancellation propagates (existing system, reused)

```
Stop button → useChatStream.stopGeneration() → useChat().stop()          [Task 12]
  → AbstractChat aborts activeResponse.abortController                     [AI SDK]
  → DefaultChatTransport fetch(/api/chat) aborted
  → app/api/chat/route.ts: request.signal aborted (l.602–625, l.684–724):
       loop returns, no finalizeAnswer, no persistence, no error log       [existing 4C]
  → services/teamB/client.ts queryStream fetch(signal) aborted (l.150–157)  [existing 4C]
  → FastAPI StreamingResponse: Starlette 0.41.3 listen_for_disconnect
       cancels events() → aclosing(generator.generate_stream) closes the
       Ollama stream; _save not reached                                    [existing shared]
```

No second cancellation system was added. No backend or contract change was needed.

## 6. Partial-response and persistence behaviour (actual)

| Moment Stop lands | Visible to the student | Saved |
|---|---|---|
| Before any verified text (the usual case: the backend withholds the answer until it is verified, so the student sees "Thinking…" or the unverified draft area) | Their question stays in the current view. No assistant bubble (empty assistant messages are not rendered). The draft area is cleared. "Response stopped" note | **Nothing**: no Message in MongoDB (route never reaches `finalizeAnswer`), no backend session turn (`_save` not reached; backend test `test_cancelling_during_drafts_closes_the_model_stream_and_saves_nothing`) |
| While verified text is streaming (short window just before `done`) | Text received so far stays in the bubble **in this view only**, without citations | **Nothing** (the route loop returns on abort before `finalizeAnswer`) |
| After the route received `done` (during `finalizeAnswer`, milliseconds) | Answer text present; citations may not arrive | **Saved complete** (unchanged existing behaviour: `finalizeAnswer` does not check the signal). After a refresh the full answer with citations appears. The note's wording ("an *unfinished* answer isn't saved") stays accurate |

- After a refresh or conversation switch, a stopped question **disappears** from history, because the server saves a question only together with its complete answer (audit PCA-03, a separate product decision). This task does not claim or add persistence of partial or stopped turns. No new message format was introduced.
- The stopped question remains in the in-memory message list until a reload. Sending a new question works normally. The route uses only the latest user message, and the backend session never received the stopped turn, so it does not affect the next answer's context.

## 7. Tests and exact results

### 7.1 Commands run (all in `team4c/` unless noted)

| Command | Result |
|---|---|
| `npx vitest run tests/component/ChatPanel.test.tsx` (first run after implementation) | 54 passed, **1 failed**: the existing "disables input/submit while streaming" test expected a disabled Send button, which no longer exists while streaming (see §7.4) |
| `npx vitest run tests/component/ChatPanel.test.tsx tests/unit/useChatStream-stop.test.tsx` (after updating that assertion) | **2 files, 63/63 passed** |
| `npx vitest run tests/unit/useChatStream-draft.test.tsx tests/unit/useChatStream-historyReadiness.test.tsx tests/unit/useChatStream-offlineQueue.test.tsx tests/unit/useChatStream-requestAttribution.test.tsx tests/unit/useChatStream-restoration.test.tsx tests/unit/useChatStream-sidebarInvalidation.test.tsx tests/unit/useChatStream-stuckWatchdog.test.tsx tests/unit/useChatStream-stop.test.tsx tests/component/ChatPanel.test.tsx tests/component/network-integration.test.tsx tests/component/SourceAttribution.test.tsx tests/unit/chat-api.test.ts tests/unit/teamB-client-stream.test.ts tests/unit/offlineQueue.test.ts tests/unit/draftStream.test.ts` | **15 files, 324/324 passed**, 10.52 s |
| `npx tsc --noEmit` | **Exit 0**, no errors |
| `npx eslint hooks/useChatStream.ts components/chat/ChatPanel.tsx tests/component/ChatPanel.test.tsx tests/unit/useChatStream-stop.test.tsx` | **0 errors**, 1 warning: `react-hooks/incompatible-library` on the existing `useVirtualizer` call (`ChatPanel.tsx` l.104, unchanged code) |
| (repository root) `.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider "tests/test_stream_drafts.py::test_cancelling_during_drafts_closes_the_model_stream_and_saves_nothing"` | **1 passed** (regression check only; backend test not modified) |

### 7.2 Coverage of the required test list

| # | Requirement | Tests |
|---|---|---|
| 1 | Stop appears during generation | ChatPanel: "shows a Stop button instead of Send while a response is streaming"; "also offers Stop while the request is submitted…" |
| 2 | Absent when not generating | ChatPanel: "has no Stop button when nothing is generating (ready, or after an error)"; hook: "does nothing when no response is generating" |
| 3 | Stop calls cancellation exactly once | ChatPanel: "…calls useChat().stop exactly once, even when clicked repeatedly"; hook: "…exactly once per request…" |
| 4 | UI updated, streaming state cleared | ChatPanel: "after the stop settles: no loading state, input re-enabled, 'Response stopped' announced"; hook: "once the abort settles…" |
| 5 | New question after cancellation | ChatPanel: "a new question can be sent after stopping…"; hook: "a new question can be sent after stopping; …can itself be stopped" |
| 6 | Normal completion unaffected | ChatPanel: "a normally completed answer with citations is unaffected"; hook: "a normal completion after an earlier stop is stored as complete"; all existing completion tests |
| 7 | Errors leave chat usable | Existing "inline error with a retry button…" test; ChatPanel: no Stop in error state |
| 8 | Citations unaffected | Existing Source Attribution and draft/citation tests; the completion test above checks the citation chip |
| 9 | Keyboard and mobile | ChatPanel: "Stop is keyboard operable (Tab to it, then Enter)"; "Stop keeps the Send button's footprint…" (class-level, since jsdom has no layout) |
| — | Extra | Non-student aborts are not reported as stopped; stopped state is scoped to its conversation; a stopped offline replay is dequeued; the existing "aborted offline replay stays queued" test still passes |

### 7.3 Not run

- **Browser test (Playwright):** not run. No services were running (ports 3000, 8001, 11434 and 27017 not listening). The config's `webServer` runs `npm run build` (overwrites `.next`), and the E2E specs need MongoDB, the backend, Ollama and an account (database writes). The visual and mobile layout and live cancellation are therefore **unverified in a browser**.
- The full frontend and backend suites were not run (focused runs only, as instructed).

### 7.4 Existing test changed

`tests/component/ChatPanel.test.tsx`, "shows a loading indicator and disables input/submit while streaming — Requirement 2.3". It previously asserted that the Send button is disabled while streaming. Send is now replaced by Stop while streaming. The test now asserts that the input is disabled, that **no Send button is present**, and that Stop is enabled. Requirement 2.3 (cannot submit while streaming) still holds. No E2E spec depends on Send during streaming: all `Send` clicks happen when idle, and `history-restoration.spec.ts` samples Send only during history loading, before any stream.

## 8. Limitations and remaining risks

1. A stopped question is visible only until reload; it is not saved (PCA-03, product decision pending).
2. A Stop pressed after the server already received `done` cannot un-save the answer (existing route behaviour, intentionally unchanged).
3. The input stays disabled while streaming, as before. The student can stop, then type. Typing ahead during generation was not added (not requested; would change Requirement 2.3 behaviour).
4. No Stop for a request still running in a *previous* conversation after switching away. By existing design that request completes and is saved to its own conversation. Stop applies to the visible conversation's request.
5. If `stop()` is pressed during the `submitted` phase before headers arrive, the AI SDK aborts the fetch. If the route had not yet started its Team B request, nothing reaches the backend. Covered by the same route abort handling (`clientClosedResponse`, 499).
6. Not browser-verified (§7.3). Recommended before final handover: one Playwright check (ask, press Stop, assert "Response stopped", ask again) on the running stack.

## 9. Confirmations

- **Team 4AB code was not modified.** No file under `app/` (backend), no prompts, models, retrieval, embeddings, ranking or Team 4AB tests. The original `D:\Accion-Project\team4ab` repository was not touched.
- **No backend or shared contract change.** The existing persistence contract (abort saves nothing) is preserved.
- **No Git operations** (no stage, commit, push, pull, stash, reset, clean, checkout or switch). Existing uncommitted and untracked work is preserved.
- **No database operations**, no environment or secret changes, no dependency installation, and the backup was not touched.
- No other audit task (YouTube duplicates, rename, drafts, account deletion) was started.
