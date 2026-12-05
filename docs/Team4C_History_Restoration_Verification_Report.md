# Team 4C Conversation-History Restoration Fix — Implementation and Verification Report

| Item | Detail |
|---|---|
| Defect | User message disappears during asynchronous conversation-history restoration |
| Branch | `integration/4c-contract` (unchanged; nothing staged, committed, pushed or stashed) |
| Scope | Team 4C frontend only (`team4c/`). No backend or Team 4AB code changed |
| Report date | 19 November 2026 |
| Final result | Fix implemented. Unit, component and full-suite tests pass. Browser verification **passed** with `TEAM_B_STREAM_DRAFTS=true` and `=false`, after five failed attempts caused by test-script or environment issues (§7) |

**Evidence status.** Claims marked **Unverified** could not be checked against preserved evidence and are kept
as reported during implementation. In particular, `team4c/` is untracked in Git and no copy of the three
application files from before this work was kept. Statements about how the code behaved *before* the fix
(§1.2 items 2–3, §1.3, §1.4, and "unchanged", "previous" or "as before" in §3.4, §3.5, §4.3, §4.4 and §8.3)
are therefore **Unverified**. They come from code reading during implementation. For §1.2 items 2–3, the
pre-fix description in `docs/Team4C_Streaming_UX_Fixes_Browser_Verification_Report.md` §6 (written before
these files were changed) is consistent with them.

---

## 1. Problem and root cause

### 1.1 Observed defect

Reported evidence (reproduced 3/3 in the earlier streaming UX verification, see
`docs/Team4C_Streaming_UX_Fixes_Browser_Verification_Report.md` §6):

- Occurred with `TEAM_B_STREAM_DRAFTS` enabled and disabled.
- Occurred when sending immediately after a conversation became available.
- The user message remained saved in MongoDB and the assistant answer still rendered.
- Waiting about 2 seconds before sending avoided it.

### 1.2 Root cause

Sending was allowed before the active conversation's saved history had been loaded into the chat, and
loading that history **replaces** the whole message list.

1. When a conversation becomes active, `useActiveConversation` returns its id. In the same render,
   `useConversationMessages` starts the history request, so `initialMessages` is `undefined`.
2. `ChatPanel` disabled the input only on `isStreaming || !conversationId` (and the same for the send button
   and suggestion chips). `useChatStream.submitMessage` also checked only `conversationId`. A send therefore
   went through, and the AI SDK appended the user message to the chat. (**Unverified**: describes pre-change
   code, which was not preserved; see "Evidence status" above.)
3. When the history response arrived, the seeding effect in `useChatStream.ts` (previously at lines 559–563,
   **Unverified**: `team4c/` is untracked in Git and no pre-change copy of the file was kept, so its old line
   numbers cannot be checked; the streaming UX report §6 recorded them before the change as "around lines
   560–561") saw that the conversation had not been seeded yet and called `setMessages(initialMessages)`. In
   the installed packages, `setMessages` from `useChat` (`@ai-sdk/react@4.0.73`) assigns `chat.messages`,
   whose setter in `ai@7.0.70` assigns `state.messages` outright, so the local user message was removed.
4. When the stream then wrote the reply, the AI SDK compared the reply's id with the last message, found it no
   longer matched, and used `pushMessage`. The reply was appended after the restored history. That is why the
   answer still rendered while the question disappeared.

This matches all of the evidence. The server saves the user message from the request body, so MongoDB was
always correct. Drafts are not involved. After about 2 seconds the seed had already run, and `seededForRef`
prevented it from running again.

### 1.3 Scenarios affected before the fix

| Scenario | Affected |
|---|---|
| Newly created conversation, or an existing empty one adopted on load | Yes (`setMessages([])` removed the message) |
| Existing conversation with saved messages, not in the React Query cache | Yes (the send was replaced by older history) |
| Conversation already in the cache | No (seeded on the first render) |
| Switching conversations while a history request is pending | No cross-conversation mixing; the new conversation had the same race |
| Several messages before restoration finished | All would be lost (normally only one is possible, because sending is blocked while streaming) |
| Offline replay during restoration | Same race (display only; replay saves under the queued item's own conversation) |

### 1.4 Related defect found during investigation: stale cached history

`useConversationMessages` used `staleTime: 10_000` (**Unverified**: `team4c/` is untracked in Git and no
pre-change copy of the file was kept, so the previous value cannot be checked; the 10-second figures below
depend on it), and nothing invalidated the history query. Returning to a conversation within 10 seconds seeded the cached copy without refetching. After 10 seconds, the cached copy
was seeded first, and the background refetch arrived too late to be used (`seededForRef` blocked it). In both
cases, messages sent since the earlier visit were silently left out until a full page reload.

---

## 2. Changes implemented

### 2.1 Files modified or added

All paths are relative to `D:\Accion-Project\integration`. The whole `team4c/` folder is untracked in Git, so
these changes do not appear as individual entries in `git status` (see §8.2).

| File | Type | Change |
|---|---|---|
| `team4c/hooks/useChatStream.ts` | Application, modified | History readiness: `seededFor` state, `historyReady` return value, send guard in `submitMessage`, error-path seeding, readiness reset on conversation switch and watchdog, deferred offline replay, post-watchdog fresh-history wait. New optional 4th parameter `{ historyFailed, historyUpdatedAt }` (type `ChatHistoryStatus`). Docstrings updated |
| `team4c/hooks/useConversationMessages.ts` | Application, modified | Stale-cache fix: `staleTime: 0`; `initialMessages` exposed only when `isFetchedAfterMount`; `isLoading` redefined as "restoring"; returns `historyUpdatedAt` |
| `team4c/components/chat/ChatPanel.tsx` | Application, modified | Passes `historyFailed`/`historyUpdatedAt` to the hook. `isRestoring = conversationId !== null && !historyReady`. Input, Send button and suggestion chips use `canSend = !isStreaming && historyReady` |
| `team4c/tests/unit/useChatStream-historyReadiness.test.tsx` | Test, new | 14 tests |
| `team4c/tests/unit/useConversationMessages.test.tsx` | Test, modified | 10 tests in total. 4 of them added by this work (**Unverified**: no pre-change copy of the file was kept, so the number added cannot be checked) |
| `team4c/tests/component/ChatPanel.test.tsx` | Test, modified | 40 tests in total. 5 of them added by this work (**Unverified**: no pre-change copy of the file was kept, so the number added cannot be checked). One existing test updated (§4.4) |
| `team4c/tests/e2e/history-restoration.spec.ts` | Test, new | Playwright browser test with a delayed history API |

Files **not** changed: backend (`app/`), Team 4AB code, `.env` files, `package.json`, Git configuration and
remotes. (**Unverified**: no snapshot was taken before the work started; `git-status-before.txt` was taken
only before the browser runs. File modification times are consistent with the claim: the newest change under
`app/` is 21:45 on 18 November, before the earliest modified file of this work at 23:27, and
`team4c/package.json` was last modified on 22 September 2026.)

### 2.2 Final SHA-256 hashes

| File | SHA-256 |
|---|---|
| `team4c/hooks/useChatStream.ts` | `3c88b34217e2fdaec4489a9b62425a6a84cb240f28a51c30a8e1220cdb706bc9` |
| `team4c/hooks/useConversationMessages.ts` | `5b51cbcaf70f95859679bc680d95317aeeae0c3eab618a26314fc59a36ac6642` |
| `team4c/components/chat/ChatPanel.tsx` | `b5e994f5a7368314fa88e840b43f140bc1173859537174cccbcd7b49a61d3be9` |
| `team4c/tests/component/ChatPanel.test.tsx` | `f8e2f9111e4d48473e21332c67ec015fbaa4d4fc9907663d67c2179d8c0f2984` |
| `team4c/tests/unit/useConversationMessages.test.tsx` | `e2448d014bb29337ac08df4cd1b132acf62390fd974bef98ee0271f8f14656e8` |
| `team4c/tests/unit/useChatStream-historyReadiness.test.tsx` | `161f14e6f69512a8853679284c0398e670a617657236bb0e52962f4eb13aa55b` |
| `team4c/tests/e2e/history-restoration.spec.ts` | `439cbf5b7828c2582fcff7cc9cf09ce03a17436e6094d45cf9855e05c876adce` |

The first six were re-checked with `sha256sum -c` after all browser runs and matched (**Unverified** as a
record: that command's output was not preserved). All seven hashes were recomputed during the final report
audit and match the files and the preserved records `changed-file-hashes.txt` and
`changed-file-hashes-final-spec.txt`. The e2e spec was edited
during browser verification (§7) and its final hash is shown. No hash snapshot was taken before work started,
so there is no pre-change baseline to compare against.

---

## 3. Technical explanation

### 3.1 History readiness

- `seededForRef` (existing) records which conversation id has been seeded into the current chat instance. It
  is the synchronous authority, read by `submitMessage` and the window `online` handler.
- `seededFor` (new state) mirrors it so the UI re-renders when readiness changes.
- `historyReady = conversationId !== null && seededFor === conversationId` is returned from the hook.
- `submitMessage` returns without sending unless `seededForRef.current === conversationId`. Reading the ref
  rather than the state closes the gap between the render in which history arrives and the effect that seeds
  it.
- `ChatPanel` disables the input, Send button and suggestion chips until `historyReady`, and shows
  "Loading conversation…" for the same span.
- **Failed history request:** when `historyFailed` is true, the effect seeds `initialMessages` if a cached copy
  exists, otherwise `[]`. Sending was blocked until then, so nothing local can be erased.
- **Conversation switch:** a new conversation id is not equal to `seededFor`, so readiness is false until that
  conversation is seeded. Returning to an earlier conversation re-seeds it into its fresh chat instance.

### 3.2 Stale-cache handling

- `staleTime: 0` makes every change of query key (every visit) refetch. In `@tanstack/query-core@5.102.8`, a
  key change triggers a fetch only if the data is stale (`shouldFetchOptionally` → `isStale`), so a non-zero
  `staleTime` would skip the refetch.
- `initialMessages` is exposed only when `isFetchedAfterMount` is true. In `queryObserver.js`, the baseline for
  this flag is captured whenever the observed query changes (`query !== prevQuery ? query.state : …`), so it
  resets on each visit and cached data from an earlier visit is never seeded.
- A background refetch (for example on window focus) does not reset `isFetchedAfterMount`, so a conversation
  already on screen never flips back to loading.
- If the refetch on a revisit fails, `isFetchedAfterMount` becomes true through `errorUpdateCount`, so the
  cached copy is used as the fallback.

### 3.3 Offline replay

- The replay function is kept in `replayOfflineQueueRef` (refreshed when `sendMessage` changes) and is called
  by both the `online` listener and a readiness effect.
- If an `online` event arrives while history is not ready, `replayPendingRef` is set instead of replaying.
  Several events while waiting still produce one replay.
- When `historyReady` becomes true and a replay is pending (and the browser is online), the flag is cleared
  and the queue is replayed once.
- No duplicates: the flag is cleared before replaying, `flushOfflineQueue` has a module-level re-entrancy
  guard, and it dequeues an item only after success.
- Unchanged: each replay still uses the queued item's own `workspaceId`, `conversationId` and
  `videoTimestamp`, recorded on its `ChatRequestRecord`.

### 3.4 Watchdog behaviour

- When the 240-second stuck-stream watchdog fires, it now also clears readiness (`seededForRef` and
  `seededFor`), records `seedNotBeforeRef = { conversationId, at: Date.now() }`, and invalidates
  `["conversation-messages", conversationId]`.
- The seeding effect waits until `historyUpdatedAt >= at`, so the fresh chat instance is not seeded with a
  cached copy that predates turns sent in the session.
- If that refresh fails (`historyFailed`), the effect seeds what is known so the user is not blocked.
- If `historyUpdatedAt` is not supplied (older callers and the existing tests), the gate is skipped and
  behaviour matches the previous watchdog.

### 3.5 Behaviour preserved

Request attribution (`<chatId>::<uuid>` message ids, `originChatId`, `errorOriginChatId`), draft acceptance
rules in `onData`, `finishedRequestIdsRef`, `retry()`/`regenerate()`, abort handling in `handleFinish`, and
offline-queue metadata were not changed (**Unverified**: no pre-change copy exists to compare against). Tests in
§4.2 cover these after restoration.

---

## 4. Automated test results

### 4.1 Summary

| Check | Command | Result |
|---|---|---|
| Focused tests | `npx vitest run` on the 10 files listed in §4.2 | **132/132 passed**, 10 files |
| Full frontend suite | `npx vitest run` | **947/947 passed**, 75 files |
| TypeScript | `npx tsc --noEmit -p .` | **Passed**, no errors |
| ESLint, changed files | `npx eslint` on the 7 files in §2.1 | **0 errors**, 1 warning (pre-existing, §4.3) |
| ESLint, whole project | `npx eslint` | **Not clean: 9 errors, 3 warnings** (§4.3) |

### 4.2 Focused test files

`tests/unit/useChatStream-historyReadiness.test.tsx`, `useChatStream-restoration.test.tsx`,
`useChatStream-offlineQueue.test.tsx`, `useChatStream-stuckWatchdog.test.tsx`, `useChatStream-draft.test.tsx`,
`useChatStream-requestAttribution.test.tsx`, `useChatStream-sidebarInvalidation.test.tsx`,
`useConversationMessages.test.tsx`, `offlineQueue.test.ts`, and `tests/component/ChatPanel.test.tsx`.

New tests by area:

| Area | Tests |
|---|---|
| Sending blocked before restoration | Refuses while `initialMessages` is `undefined`; not ready with no conversation |
| Sending after restoration | Sends immediately after seeding; a later history update never re-seeds |
| Failed history | Empty seed unblocks sending; cached copy seeded when a refetch fails |
| Conversation switching | Readiness resets for B, re-seeds A on return |
| Watchdog | Invalidates history, waits for a copy fetched after the timeout, re-seeds and allows sending; not blocked if the refresh fails |
| Offline replay | Deferred until ready, sent once with original metadata despite repeated `online` events; dequeued on success and not replayed again; immediate replay when already ready; no replay without a missed event; offline send still queued |
| Draft attribution and lifecycle | Send after restoration tags ids with the chat key, accepts its own draft, refuses another chat's draft, clears the draft on finish, records the answer as `complete`, refuses a late draft |
| Stale cache (`useConversationMessages`) | Revisit waits for a refetch and shows newer messages; background refetch keeps history; failed refetch falls back to cache; not loading without a conversation |
| `ChatPanel` controls | Input and Send disabled while loading and a programmatic submit sends nothing; input, Send and chips enabled after restore and the first send goes through; chip sends after restore; failed history does not leave sending disabled; chips disabled while streaming |

### 4.3 ESLint details

- **Changed files:** one warning, `react-hooks/incompatible-library` on `useVirtualizer()` at
  `team4c/components/chat/ChatPanel.tsx:92`. This line predates the fix (**Unverified**: no pre-change copy
  of `ChatPanel.tsx` exists).
- **Whole project:** 9 errors (`@typescript-eslint/no-explicit-any`) and 2 further warnings
  (`no-unused-vars`) are in files this work did not touch: `services/teamA/client.ts`,
  `tests/unit/m5-conversations-route.test.ts`, `tests/unit/m5-ragSession.test.ts` and
  `tests/unit/useSourceScope.test.tsx`. **The project as a whole does not have clean ESLint results.**
- Two warnings introduced during implementation were resolved: a missing `queryClient` dependency in the
  watchdog effect (suppressed with an explanatory comment, because adding it would restart the 4-minute timer
  whenever the client reference changed) and an unused `eslint-disable` directive (removed). A scratchpad
  backup of `useChatStream.ts` taken before these two edits (`useChatStream.bak`, 18 November 23:30) differs
  from the final file by exactly these two changes.

### 4.4 Existing test updated

`ChatPanel.test.tsx` → "does not show a loading state once restored messages are already present". It mocked
`initialMessages: undefined` (not loading, not failed) while messages were already shown, which the readiness
gate no longer allows. It now supplies the restored history and keeps its original assertion. (The current
version is confirmed in the test file. Its previous content is **Unverified**: no pre-change copy exists;
the test's own comment describes it the same way.)

### 4.5 Mutation check

Each guard was removed temporarily from a backup copy, the relevant tests were run, and the file was restored.
As reported at implementation time, each restored file was byte-for-byte identical to its backup, confirmed
with `cmp` (**Unverified**: the `cmp` output was not preserved, so this restoration check cannot be
independently verified from the available evidence). The current hashes of the modified files match §2.2,
which records their final contents but does not reproduce the `cmp` comparison.

**Unverified:** the failure counts below were not saved to any file, and re-running the check would require
editing application code. They are kept as reported during implementation.

| Mutation | Tests failing (Unverified) |
|---|---|
| Send guard removed from `submitMessage` | 3 of 14 (`useChatStream-historyReadiness`) |
| Offline replay deferral disabled | 1 of 14 (`useChatStream-historyReadiness`) |
| Old cache behaviour restored (`staleTime: 10_000`, no `isFetchedAfterMount`) | 2 of 10 (`useConversationMessages`) |

---

## 5. Browser verification

### 5.1 Environment

| Component | Detail |
|---|---|
| Browser | Chromium (Playwright 1.62.1), headless |
| Frontend | Team 4C Next.js dev server (`npm run dev -- -p 3000`), `USE_MOCK_TEAM_A=false`, `USE_MOCK_TEAM_B=false` |
| Backend | FastAPI (`uvicorn app.main:app`, port 8001), Qdrant in embedded local mode |
| Models | Ollama `llama3:latest` for answers, `all-minilm` for embeddings. Embedding size of 384 dimensions is **Unverified**: `start-verify.ps1` measures it and prints it only to the console, and no preserved log records it. It matches the `vector_size` default of 384 in `app/core/config.py` |
| Database | Local MongoDB |
| Launcher | Scratchpad copy of `D:\Accion-Project\.work\demo\start-demo.ps1` (`start-verify.ps1`) with the same backend settings and secret handling. `TEAM_B_STREAM_DRAFTS` set on the frontend process only. `e2e_demo.py` not run. Logs and JWKS written to the scratchpad |
| Playwright config | Scratchpad `pw.verify.config.ts`: same browser and base URL as `team4c/playwright.config.ts`, reuses the running dev server, 1 worker, no retries, `navigationTimeout` 60 s, `actionTimeout` 30 s |
| Test | `team4c/tests/e2e/history-restoration.spec.ts` |
| Data | A fresh account per run, a new workspace, and `tests/fixtures/sample-course-notes.pdf` ingested |

### 5.2 What the test does

Every `GET /api/conversations/{id}/messages` is delayed by 2000 ms with `page.route`.

1. **Initial load:** reload the workspace page. While the history request is pending, sample the input and
   Send button repeatedly (a 150 ms pause after each sample; 11 samples over the roughly 2.1–2.2 s restore
   window in both runs), force-click Send and press Enter in the input, and record any `POST /api/chat`.
2. **Send immediately:** as soon as the input is enabled, send the question and wait for the answer.
3. **Away and back:** click "New chat", then return to the first conversation from the sidebar (within the
   old 10-second cache window; that previous value is Unverified, §1.4). Sample the controls again during
   that restore.
4. **Reload:** reload. The app adopts the most recently updated conversation if it has no messages, here the
   empty one "New chat" created (designed behaviour, §7 attempt 5), so
   the question's conversation is reopened from the sidebar, with the controls sampled again. The saved
   messages are fetched from the API.

### 5.3 Results

| Check | Drafts ON | Drafts OFF |
|---|---|---|
| Playwright result | **Passed** (23.0 s, exit 0) | **Passed** (28.5 s, exit 0) |
| Samples during initial restore | 11 | 11 |
| Input disabled in every sample | Yes | Yes |
| Send disabled in every sample | Yes | Yes |
| "Loading conversation…" seen | Yes | Yes |
| Forced send attempt during restore | Made | Made |
| `POST /api/chat` before history response | 0 | 0 |
| History response → input enabled | 6 ms | 6 ms |
| Input enabled → question sent | 119 ms | 142 ms |
| Question visible after sending | Yes | Yes |
| Assistant answer visible | Yes (152 characters) | Yes (152 characters) |
| Draft area observed | Yes | No (expected, drafts off) |
| Sidebar return: same conversation | Yes | Yes |
| Sidebar return: time from leaving to restored | 4588 ms | 4575 ms |
| Sidebar return: input disabled in every sample while loading (Send state not recorded for this step) | Yes | Yes |
| Sidebar return: question and answer shown | Yes | Yes |
| Reload landing conversation | A different, empty conversation (by design) | A different, empty conversation (by design) |
| After reload, reopened via sidebar: question and answer shown | Yes | Yes |
| After reload, reopened via sidebar: input disabled in every sample while loading (Send state not recorded for this step) | Yes | Yes |
| Saved messages (API) | `user`, `assistant` | `user`, `assistant` |
| Saved user message equals the question | Yes | Yes |
| Total `POST /api/chat` | 1 | 1 |

The question used was "In one or two sentences, what is this document about?". Both answers began "This
document appears to be an introduction to computer science or a related field…", with citations to
`sample-course-notes.pdf` pages 1, 2 and 3 (visible in the drafts-ON failure snapshot of §7 attempt 4 and in
screenshot `02` of the passing runs).

### 5.4 Timelines (milliseconds from test start)

**Drafts ON** (`run-drafts-true-rerun2`)

| ms | Event |
|---|---|
| 4225 | PDF ready |
| 5117 | Initial load: history request (conversation `6afdf0036924bf7dd493f01f`) |
| 5377 | Forced send attempt during restoration |
| 7349 | History response (200) |
| 7355 | Input enabled |
| 7470 | `POST /api/chat` |
| 12911 | Answer complete |
| 15388 → 17545 | Return via sidebar: request → response → enabled (5 ms after response) |
| 18318 → 20569 | Reload, landing conversation `6afdf00d6924bf7dd493f023`: request → enabled |
| 20607 → 22771 | Reopened via sidebar (`6afdf0036924bf7dd493f01f`): request → enabled (5 ms after response) |

**Drafts OFF** (`run-drafts-false`)

| ms | Event |
|---|---|
| 8940 | PDF ready |
| 9778 | Initial load: history request (conversation `6afdf048a993767843f362ac`) |
| 10089 | Forced send attempt during restoration |
| 11864 | History response (200) |
| 11870 | Input enabled |
| 12008 | `POST /api/chat` |
| 18432 | Answer complete |
| 21006 → 23162 | Return via sidebar: request → response → enabled (6 ms after response) |
| 23936 → 26000 | Reload, landing conversation `6afdf054a993767843f362af`: request → enabled |
| 26073 → 28208 | Reopened via sidebar (`6afdf048a993767843f362ac`): request → enabled (7 ms after response) |

---

## 6. Evidence

Root folder:
`<SCRATCH>\verify\`

This is a session scratchpad and may be cleared by a reboot or routine cleanup. A copy of 37 evidence files is
kept in `docs/evidence/history-restoration/` (layout and sensitive-content notes in its `MANIFEST.md`). During
the final report audit, `sha256sum -c SHA256SUMS.txt` passed for all 37 copies.

### 6.1 Passing runs

| Folder | Contents |
|---|---|
| `run-drafts-true-rerun2\evidence\` | `01-restored-ready.png`, `02-answer-with-question.png`, `03-returned-via-sidebar.png`, `04-after-reload.png`, `results.json` (checks and timeline), `conversation-messages.json` (saved messages from the API) |
| `run-drafts-true-rerun2\playwright.txt` | Playwright output (`1 passed (23.8s)`, `exit=0`) |
| `run-drafts-false\evidence\` | Same six files for drafts OFF |
| `run-drafts-false\playwright.txt` | Playwright output (`1 passed (29.1s)`, `exit=0`) |

Screenshots:

| Screenshot | Shows |
|---|---|
| `01-restored-ready.png` | Empty conversation after the delayed restore, controls enabled |
| `02-answer-with-question.png` | The question bubble and the assistant answer with citations |
| `03-returned-via-sidebar.png` | The first conversation after returning through the sidebar |
| `04-after-reload.png` | The same conversation after reload and reopening from the sidebar |

In each run, `03` and `04` are byte-identical: their SHA-256 hashes match, so the same conversation was
rendered identically after returning through the sidebar and after reload.

| Run | `03` / `04` size | `03` / `04` SHA-256 |
|---|---|---|
| Drafts ON (`run-drafts-true-rerun2`) | 100,007 bytes each | `c367aa024cd8fd432b238f8cf348a826c6de00e82343daa7e562396b22bf3371` |
| Drafts OFF (`run-drafts-false`) | 99,787 bytes each | `2249b9df0c2ab29ab1163270b6deae12ed6c574e9c72224ee9ab8fe36698a734` |

### 6.2 Server logs

| Log | Run |
|---|---|
| `run-drafts-true\frontend.log`, `run-drafts-true\backend.log` | All drafts-ON attempts (one server session) |
| `run-drafts-false\frontend.log`, `run-drafts-false\backend.log` | Drafts-OFF run |

### 6.3 Other files

| File | Purpose |
|---|---|
| `start-verify.ps1`, `stop-verify.ps1` | Launcher and stopper used for the runs |
| `pw.verify.config.ts` | Scratchpad Playwright config |
| `git-status-before.txt`, `git-status-after.txt`, `git-status-final.txt` | Git status snapshots |
| `changed-file-hashes.txt`, `changed-file-hashes-final-spec.txt` | SHA-256 records (§2.2) |

---

## 7. Failed test attempts and their actual causes

All failed attempts were caused by the test script, its configuration, or the environment. None was caused by
the application fix. Their evidence is preserved.

| # | Mode | Outcome | Actual cause | Resolution | Evidence |
|---|---|---|---|---|---|
| 1 | Drafts ON | Failed during sign-in, after signup. Reported as a 10-minute test timeout (**Unverified**: attempt 4 overwrote this attempt's `playwright.txt`) | Auth.js `MissingCSRF`: the CSRF cookie was missing on `POST /api/auth/callback/credentials` while the dev server was compiling auth routes for the first time (`GET /api/auth/session` took 1887 ms). Environment issue | Before the drafts-OFF run, auth pages were requested once to warm them up; the error did not recur. A scratchpad config with bounded navigation was added | `run-drafts-true\frontend.log` (MissingCSRF stack trace) |
| 2 | Drafts ON | Did not run | **Unverified** (no output preserved; the absolute-path import in `pw.verify.config.ts` is consistent with it): the scratchpad Playwright config could not resolve `@playwright/test` from outside the project (`MODULE_NOT_FOUND`). Configuration issue | Import by absolute path | Task output only (not preserved as a file) |
| 3 | Drafts ON | Failed after the answer | **Unverified** (its output was overwritten; the server log shows this attempt's workspace and a completed `POST /api/chat`, and the final spec scopes `chatMessage` to `ul[aria-live="polite"]`). Selector: `getByText(QUESTION)` matched both the chat bubble and the sidebar title (the auto-generated title repeats the question). Strict-mode violation | Limited to the chat list (`ul[aria-live="polite"]`) | Overwritten by attempt 4 (same `run-drafts-true` folder) |
| 4 | Drafts ON | Failed, 10-minute test timeout | Selector: `getByLabel("Conversation history")` also matched the "Hide conversation history" button (substring match). The swallowed error led the test to click a non-existent "Show conversation history" button with no action timeout. The page snapshot showed a correct app state (question, answer, 3 citations, sidebar entry) | Exact `[aria-label="Conversation history"]` selector, 10 s click timeouts, 30 s `actionTimeout` | `run-drafts-true\pw-output\…\error-context.md`, `trace.zip`, `run-drafts-true\evidence\01–02` |
| 5 | Drafts ON | Failed at the reload step (steps 1–3 passed, screenshot `03` written) | Test assumption: the test expected the reload to reopen the question's conversation. By design, on load `useActiveConversation` adopts the most recently updated conversation if it has **no messages** (here the one "New chat" had created), and otherwise creates one. The log shows the reload loaded conversation `…f01c` while `…f018` stayed in the sidebar | After the reload, reopen the question's conversation from the sidebar and check it there | `run-drafts-true-rerun\pw-output\…\error-context.md`, `trace.zip`, `run-drafts-true-rerun\evidence\01–03`, `run-drafts-true\frontend.log` |

During attempt 4, a watcher command used to wait for the run was interrupted by the user. The Playwright
process itself was not interrupted. It was confirmed still running and waited for. (**Unverified**: the
interruption and the running-process check left no preserved record.) It ended with the test timeout
(`10.0m` and `1 failed` in `run-drafts-true\playwright.txt`; the spec sets `test.setTimeout(600_000)`).

- Process IDs, reported as 26656, 19040 and 34192: **Unverified**. They are not recorded in any preserved
  file, including `pids.json`.
- Exit code, reported as 1: **Unverified**. Unlike the other runs' output files, this `playwright.txt` has no
  `exit=` line.

---

## 8. Cleanup, Git status and remaining limitations

### 8.1 Cleanup performed

| Item | Action |
|---|---|
| Backend (port 8001) and frontend (port 3000) | Stopped with `stop-verify.ps1` (`taskkill /T /F` on the two recorded process trees, then a port check). Both ports confirmed free; no `next dev`, `uvicorn` or Playwright processes left (**Unverified**: the stop script's output and the process check were not preserved. Neither port was listening during the final report audit) |
| `team4c/AGENTS.md`, `team4c/CLAUDE.md` | Absent before the runs (**Unverified**: no preserved record); recreated by `next dev` (confirmed: "Generated AGENTS.md and CLAUDE.md" in `run-drafts-true\frontend.log`); deleted after the servers stopped (both absent during the final report audit) |
| `team4c/test-results/`, `playwright-report/`, `blob-report/` | Not created (Playwright output was directed to the scratchpad). All three absent during the final report audit |
| `team4c/.next/` | Left in place (existed before this work: folder created 28 October 2026) |
| `team4c/.local-uploads/` | Not cleaned: the five runs that reached ingestion each stored a copy of `sample-course-notes.pdf` under their workspace id (`6afdebd9…f00b`, `6afdec1a…f011`, `6afdef9c…f017`, `6afdf002…f01e`, `6afdf044…62aa`). The folder is ignored by `team4c/.gitignore` |
| Screenshots, logs, traces | Preserved in the scratchpad and copied to `docs/evidence/history-restoration/` (§6) |
| Local MongoDB | Not cleaned. According to the frontend logs, the runs created 6 throwaway `@example.test` accounts (5 in the drafts-ON server session, 1 drafts-OFF) and 5 workspaces with conversations and the ingested sample PDF. Attempt 1 created only an account, and attempt 2 did not run. The database itself was not inspected |

### 8.2 Git status

- `git status --porcelain` after cleanup is **identical** to the snapshot taken before the browser runs
  (`git-status-before.txt` vs `git-status-final.txt`).
- Branch: `integration/4c-contract`. Nothing staged (`git diff --cached` empty), no stash entries, remotes
  unchanged. No commits, pushes, resets or branch switches. During the final report audit, nothing was
  staged, there were no stash entries, and the reflog showed no entry after the commit `23f955e` (18 November,
  18:09), so there were no commits, resets or checkouts. The only remote, `team4ab-local`, has push disabled.
  "Remotes unchanged" is **Unverified**: no record of the remotes from before the work was kept.
- Limitation: `team4c/` is untracked as a whole (`?? team4c/`), so Git status cannot detect changes inside it.
  The SHA-256 hashes in §2.2 are the record of the final file contents.
- This report adds one new entry: `?? docs/Team4C_History_Restoration_Verification_Report.md`.

### 8.3 Remaining limitations

1. **Delay when history fails:** React Query's default of 3 retries (no override in
   `components/shared/query-provider.tsx`) means about 7 seconds before `isError`, during which sending stays
   blocked.
2. **Refetch on every visit:** with `staleTime: 0`, returning to a conversation always waits for a refetch
   (about 2 seconds in these runs, because of the artificial delay), even right after leaving it.
3. **Offline queue on page load:** the readiness effect replays only after an `online` event that arrived
   while history was loading. A queue that was already waiting when the page loaded still needs a new
   `online` event, as before.
4. **Replay target chat:** replayed user messages still appear in the current chat instance, even when they
   are saved to a different conversation (existing behaviour, unchanged; "unchanged" and "as before" in items
   3–4 are **Unverified**, see "Evidence status").
5. **Browser test dependencies:** `history-restoration.spec.ts` needs the real backend, MongoDB and a local
   model. It skips when the backend is unreachable.
6. **Reload behaviour:** a reload does not reopen the last-viewed conversation (designed behaviour of
   `useActiveConversation`). It is documented here because it affected the test design, not as a defect of
   this fix.
7. **No pre-change hash baseline** exists for the modified files (§2.2).

### 8.4 Unresolved defects

None found in the restoration fix. The project-wide ESLint errors in §4.3 predate this work and are outside its
scope.
