# Task 20 — Remaining Small P3 Improvements (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## Pre-condition: Task 19 final acceptance

The first check **failed**, and work stopped as instructed. An empty or whitespace-only question returned
200 and called Team B once, while storing nothing. After approval, the fix was applied: a `400` "Please
enter a question." before session restoration or any Team B call. It is documented in the Task 19 report,
§14.

**Re-verified** with a runtime probe through the real route, for both `""` and `"   "`: `status=400`,
`teamBCalls=0`, `messagesStored=0`. All Task 19-related suites passed (231/231). **All five acceptance
checks pass**, and Task 20 started only after that.

## A. Executive summary

**Investigated:** every P3 item in `docs/Team4C_Complete_Integrated_Project_Audit.md`:

- the defect register §9: PCA-09, 10, 12, 13, 14, 16, 17, 18, 19, 20;
- every inline P3 note in §3, §4, §5, §6 (I-1 to I-6) and §8.

Each was checked against the **current** source and reproduced (or shown fixed) with a focused test or
source check before any edit. After merging duplicates, that's **16 distinct P3 findings**:

| Outcome | Count | Findings |
|---|---|---|
| Already fixed by Tasks 17–19 (verified; PCA-13 got a new regression test) | **2** | PCA-13 (deletion during in-flight work), non-atomic concurrent retries |
| Implemented in Task 20 | **7** | PCA-09, PCA-10, PCA-14, PCA-17 (remaining half; the other half was fixed in Task 17), PCA-19, PCA-20, create-conversation title validation (§5.2) |
| Deferred (product decision, external team, or handover documentation) | **7** | PCA-12, PCA-16, PCA-18, conversation search, last-open conversation after reload, multi-line input, backend/Mongo history divergence (§5.1 / I-6) |

**Open after Task 20:** 0 eligible Team 4C items. The 7 deferred items need a decision, another team, or
the Task 22 handover.

## B. Finding-by-finding audit

| Ref | Original priority | Owner | Status | Evidence | Action / reason |
|---|---|---|---|---|---|
| PCA-09: conversation creation failure leaves chat silently disabled | P3 | 4C | **Fixed (T20)** | `useActiveConversation.ts` only `console.error`'d on a failed create; nothing retried | Store flag plus `ChatPanel` alert with **Try again** (§C1) |
| PCA-10: over-length question gives an unhelpful error | P3 | 4C | **Fixed (T20)** | Backend `MAX_QUERY_CHARS = 2000` (`app/models/canonical.py:29`); the route mapped 422 to "Invalid query request."; no client limit | Server 400 plus client counter and Send guard (§C2) |
| PCA-12: sessions not tied to user existence | P3 (prerequisite for account deletion) | 4C | **Deferred** | `authCallbacks.ts` revocation is per `sid` | Only meaningful with account deletion (PCA-11 / R10), a **product decision** (audit §5.5). Changing auth validity is out of P3 scope |
| PCA-13: deletion during in-flight answer or ingestion leaves orphans or errors | P3 | 4C | **Already fixed (T18, T19)** | Ingestion: Task 18's owned writes; a deleted File is never recreated, and lease loss returns the current state (`processing-recovery` test). Answer: Task 19's `attempt.complete()` is conditional on the stored question, which conversation delete removes | **New regression test**: messages deleted mid-stream → the late answer creates no orphan |
| PCA-14: workspace delete doesn't delete RAG sessions | P3 | 4C | **Fixed (T20)** | `workspaces/[id]/route.ts` deleted conversations without `deleteSession` (conversation delete does call it) | Best-effort `deleteSession` per conversation (§C3) |
| PCA-16: stale contract doc; dead model fields (also I-1, I-2, §3 inventory) | P3 | 4C (fields shared) | **Deferred** | `team4c/docs/api-contracts.md` is still "PROPOSED"; `File.currentIngestionGeneration` is **not dead**, because Team 4A's authority client writes it (`models/File.ts` comment) | The documentation rewrite belongs to the **Task 22 handover** (excluded here). The field cleanup needs **Team 4A coordination**, and `extractedPages` removal needs an approved cleanup |
| PCA-17: login loses the destination; signed-in users can open `/login` | P3 | 4C | **Fixed: callback URL in T17; signed-in redirect in T20** | `proxy.ts` matcher didn't cover `/login`/`/signup` | Signed-in users are redirected to the safe `callbackUrl` or `/dashboard` (§C4) |
| PCA-18: no workspace rename (also §5.6 "optional") | P3 | 4C | **Deferred** | No `PATCH /api/workspaces/[id]` | A **new feature and API**, marked "Optional" by the audit. Needs a product decision; Task 14 covered conversations only |
| PCA-19: full message list sent on every chat request (I-4) | P3 | 4C | **Fixed (T20)** | AI SDK default body; the route reads only `lastUserMessage` (`chat/route.ts`) | `prepareSendMessagesRequest` sends only the last user message (§C5) |
| PCA-20: service-level wording shown to students (I-5) | P3 | 4C | **Fixed (T20)** | "Query service authentication failed." / "…authorization failed." / "Invalid query request." | Plain student text; detail logged (§C6) |
| Concurrent retries not atomic (§4.3) | P3 | 4C | **Already fixed (T18)** | Conditional lease acquisition; two simultaneous retries → one submission (Task 18 tests) | None |
| Create-conversation title unvalidated (§5.2; Task 14 follow-up) | P3 | 4C | **Fixed (T20)** | `POST …/conversations` accepted any non-blank title | Task 14 validation when a title is supplied (§C7) |
| Conversation search (§4.6, part of PCA-06) | P3 | 4C | **Deferred** | Not implemented | A new feature; scope and UX need a **product decision** |
| Last-open conversation after reload (§4.6) | P3 (product choice) | 4C | **Deferred** | `activeConversationId` not persisted | Marked a **product choice** by the audit; it interacts with Task 15 draft scoping |
| Multi-line input (§5.6) | P3 (optional) | 4C | **Deferred** | Single-line `Input` | A UX decision (Enter versus Shift+Enter semantics, accessibility); not a defect |
| Backend/Mongo history divergence (§5.1 residual Stop edge; I-6) | P3 | **Shared (4AB + 4C)** | **Deferred** | The backend `_save`s its session before Next.js persists, and restoration seeds only when the backend session is missing | Needs a Team 4AB contract decision. **Handover:** the backend should skip saving a turn when the request is cancelled, or expose a session-replace operation so Team 4C can reconcile. Task 19 already keeps unanswered turns out of Mongo-based restoration |

## C. Implementation details

### C1. PCA-09: conversation start failure is visible and retryable

- **Root cause:** `useActiveConversation`'s create failure (non-2xx or network) was only logged. The chat
  input stays disabled while `conversationId` is null, with no explanation and no retry until reload.
- **Change:**
  - `store/appStore.ts`: new non-persisted `chat.conversationInitFailedFor` and
    `conversationInitAttempt`, set/cleared by `setConversationInitFailed()` and
    `retryConversationInit()`. They're included in the initial and logout states.
  - `hooks/useActiveConversation.ts`: records the failure, clears it on success (create or adopt), and
    re-runs when the attempt counter changes.
  - `components/chat/ChatPanel.tsx`: a `role="alert"` banner, "We couldn't start a conversation. Check
    your connection and try again.", with a **Try again** button.
- **Before:** a silently disabled chat. **After:** a clear message, and a retry that happens only when the
  student asks.
- **Why safe:** the hook's return type is unchanged (many test files mock it), there's no automatic retry
  loop, and a 401 is still handled by Task 17's recovery.
- **Tests:** `useActiveConversation-init-failure.test.tsx` (5); `task20-chat-ui.test.tsx` (2).

### C2. PCA-10: over-length questions

- **Root cause:** the backend refuses queries over 2,000 characters (code points). The route turned
  Team B's 422 into "Invalid query request.", and Retry repeated the same failure.
- **Change:**
  - `lib/validation.ts`: `MAX_QUESTION_CHARS = 2000` (mirrors `MAX_QUERY_CHARS`),
    `QUESTION_TOO_LONG_MESSAGE` and `questionLength()` (code points).
  - `app/api/chat/route.ts`: a 400 "Your question is too long. Please keep it under 2,000 characters."
    **before** the question is stored or Team B is called.
  - `ChatPanel.tsx`: a counter from 1,800 characters (`aria-live`); above 2,000 the same message,
    `aria-invalid`, `aria-describedby`, Send disabled, and Enter blocked.
- **Why safe:** the limit equals the backend contract and counts characters the same way. Shorter
  questions behave exactly as before, and nothing is persisted for a refused question (consistent with
  the Task 19 blank-question rule).
- **Tests:** route — 2001 refused, exactly 2000 accepted, 2000 emoji (4,000 UTF-16 units) accepted, 2001
  emoji refused. UI — no counter for short text; a counter at 2000 and Send works; over the limit: message,
  invalid state, Send disabled, Enter doesn't send.

### C3. PCA-14: workspace delete ends RAG sessions

- **Root cause:** workspace delete removed conversations but never called Team B's `deleteSession`
  (conversation delete does), so sessions lingered until their TTL.
- **Change (`app/api/workspaces/[id]/route.ts`):** the conversations are read with `ragSessionId`. After
  the full Mongo cascade, `Promise.allSettled` runs over `teamB.deleteSession(sessionId, {sub, workspace_id})`,
  and failures are logged.
- **Why safe:** it uses the **existing** Team B contract, exactly as conversation delete already does. It's
  best effort and runs after the authoritative deletion, so it never blocks or reverts it. It's skipped
  when the service has no `deleteSession`.
- **Tests (`task20-routes.test.ts`, 4):** sessions ended after Mongo deletion with the owner's identity; a
  failure is non-fatal and the others are still tried; a service without `deleteSession`; a foreign
  workspace → 404 with nothing touched.

### C4. PCA-17: signed-in users at `/login` / `/signup`

- **Root cause:** the proxy matcher didn't cover these pages, so a signed-in user saw a login form.
- **Change (`proxy.ts`):** the matcher adds `/login` and `/signup`. A signed-in user is redirected to
  `afterLoginPath(callbackUrl)`, i.e. the validated Task 17 allow-list or `/dashboard`. Signed-out users are
  served as before, including the expiry notice with a stale cookie.
- **Why safe:** it reuses the open-redirect-safe `lib/callbackUrl.ts`. A crafted `?reason=session-expired`
  link opened while signed in now simply redirects, an extra protection on top of the Task 17 probe guard.
- **Tests (`callbackUrl.test.ts`, +10):** 6 signed-in redirects (including external and protocol-relative
  callbacks → `/dashboard`); 3 signed-out pass-throughs; stale-cookie expiry still served.

### C5. PCA-19: only the last user message is sent

- **Root cause:** the AI SDK default body includes the whole conversation, and the route reads only the
  last user message.
- **Change:**
  - `lib/chatRequest.ts`: `messagesForChatRequest()`.
  - `hooks/useChatStream.ts`: `DefaultChatTransport({ prepareSendMessagesRequest })` rebuilds
    `{...body, id, messages: [last user message], trigger, messageId}`. Per-call body overrides (offline
    replay) are kept.
- **Why safe:**
  - The route uses `messages` only for `lastUserMessage`, whose id is kept (Task 19 retry/replay key, draft
    tagging).
  - For `regenerate`, the last user message is still selected.
  - The server keeps history in MongoDB and Team B its own session.
- **Tests:** `chatRequest.test.ts` (4); `task20-chat-ui.test.tsx` transport wiring (1).

### C6. PCA-20: student-facing backend errors

- **Root cause:** `teamBErrorResponse` showed service-level wording for misconfiguration (401/403) and for
  backend validation (422).
- **Change (`app/api/chat/route.ts`):**
  - 401/403 → "The tutor is temporarily unavailable. Please try again in a few minutes.";
  - 422 → "Your question couldn't be processed. Please rephrase it and try again.";
  - the status codes are unchanged, and the detail is logged with the status.
- **Why safe:** clients only display the text. The Task 17 session contract
  (`{"error":"Unauthorized."}`) is never produced here (tested), so a backend 401 still never signs the
  student out. Task 19 still marks the question failed.
- **Tests:** `question-persistence.test.ts` (+4): 401/403/422 text and status, detail logged, question
  failed, the 401 body ≠ "Unauthorized.".

### C7. Create-conversation title validation (§5.2)

- **Root cause:** `POST /api/workspaces/[id]/conversations` accepted any non-blank title (any length,
  control or bidi characters).
- **Change:** a supplied non-blank title is validated with Task 14's `validateConversationTitle`, and an
  invalid one gets 400. An omitted, blank or non-string title still means "New conversation", which is all
  the UI ever sends (`{}`).
- **Why safe:** there's no change for the UI, and ownership is still checked first (foreign workspace →
  404 before validation).
- **Tests (`task20-routes.test.ts`, 7):** defaults unchanged; a valid title trimmed; four invalid titles
  (over 100 characters, newline, bidi override, zero-width-only) → 400 with nothing created; a foreign
  workspace → 404.

### PCA-13 verification (no code change)

A new regression test in `question-persistence.test.ts`: the conversation's messages are deleted while
the answer streams, and the late answer creates **no orphan** message.

## D. Verification results (run from `team4c/`)

**New tests:** 43.

| File | New tests |
|---|---|
| `tests/unit/task20-routes.test.ts` (new) | 11 |
| `tests/unit/chatRequest.test.ts` (new) | 4 |
| `tests/unit/useActiveConversation-init-failure.test.tsx` (new) | 5 |
| `tests/component/task20-chat-ui.test.tsx` (new) | 6 |
| `tests/unit/callbackUrl.test.ts` (35 → 45) | +10 |
| `tests/unit/question-persistence.test.ts` (31 → 38) | +7 |

**Updated existing tests:** `tests/unit/appStore.test.ts` (3 exact-shape `chat` literals extended with the
two new fields; logout is verified to reset them).

**Mutation checks** (each disabled once, file restored byte-identical with `cmp`, no markers left):

| Mutation | Failing tests |
|---|---|
| Server length check removed | 2 |
| Client Send guard removed | 1 |
| Old service wording restored | 2 |
| Workspace session cleanup removed | 2 |
| Create-title validation removed | 4 |
| Signed-in auth-page redirect removed | 6 |
| Whole history sent again | 1 |
| Conversation start failure not recorded | 2 |

| Step | Result |
|---|---|
| Focused Task 20 (new and extended files) | **109 / 109 passed** (6 files) |
| Regression areas: chat API, `ChatPanel*`, `useChatStream-*`, restoration and history, drafts, sidebar (rename, delete, pagination), session expiry, session contract, workspaces and ownership, PDF/YouTube files and dedup, processing recovery, workspace files, app store, logout | **44 files, 800 / 800 passed** |
| `npx vitest run` (full suite) | **119 files, 1635 / 1635 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on all 18 changed and new files | **exit 0**, 0 errors, 1 pre-existing warning (`react-hooks/incompatible-library` on `useVirtualizer` in `ChatPanel.tsx`, reported since Task 15) |
| Integrity scan of all 18 files | Valid UTF-8; 0 control, bidi, zero-width or surrogate characters; 0 NUL; no duplicate declarations; no leftover mutation markers |

**Not performed:** Playwright or other browser runs, the demo launcher, live database tests, and backend
(Python) tests (no backend file changed).

## E. Remaining limitations

- **Deferred, product decisions:**
  - PCA-12 (with account deletion);
  - PCA-18 workspace rename;
  - conversation search;
  - last-open conversation after reload;
  - multi-line input.
- **Deferred, shared with Team 4AB:** backend/Mongo history divergence on cancel (handover recommendation
  in §B).
- **Deferred, documentation and coordination:** PCA-16. The contract doc rewrite is for the Task 22
  handover. `currentIngestionGeneration` is used by Team 4A; any field cleanup needs their agreement.
- **PCA-10 coupling:** `MAX_QUESTION_CHARS` mirrors the backend constant. If Team 4AB changes
  `MAX_QUERY_CHARS`, the Team 4C constant must change too. The comment in `lib/validation.ts` says so.
- **PCA-14 best effort:** a session whose deletion fails still expires by TTL, as before. The failure is
  logged.

## F. Integrity and safety

- **No Git operations:** no stage, commit, push, stash, reset, clean, checkout or branch switch. The
  tracked-file `git status` is unchanged from the session start, and the stash list is empty. Only
  read-only `git status` was used.
- **No backup changes.** No `.env`, credential or secret changes.
- **No live database access or writes;** all tests use mocks or in-memory stores.
- **No Team 4AB or Team 4A code changes.** Backend files were only *read*, to confirm `MAX_QUERY_CHARS`.
- **No dependency installs or upgrades.**
- **No Task 21 or Task 22 work.** Completed Tasks 1–19 weren't repeated: Task 17's `callbackUrl` helpers,
  Task 14's title validator and Task 19's persistence were reused.
