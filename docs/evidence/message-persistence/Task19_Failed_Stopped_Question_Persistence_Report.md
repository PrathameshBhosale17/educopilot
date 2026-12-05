# Task 19 — Failed and Stopped Question Persistence (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Existing architecture and root cause (inspected before editing)

| Area | Finding |
|---|---|
| Submission | `hooks/useChatStream.ts` → AI SDK `useChat` with `DefaultChatTransport` → `POST /api/chat`. Each user message gets an id `<chatId>::<uuid>`. `retry()` calls `regenerate()`, which (installed SDK, `AbstractChat.regenerate`) **re-sends the last user message with the same id**, including a restored question that has no answer. |
| Server persistence | `app/api/chat/route.ts` `finalizeAnswer()` created the **user and assistant messages together, only after a complete answer**. Every other outcome persisted nothing: Team B errors before or during the stream, missing `done`, Stop / tab close / refresh / connection drop (all appear as `request.signal` aborts), and Task 17's expiry stop, which uses the same abort. |
| Schema | `Message {conversationId, role, content, citations?}`, with `createdAt` only. No status or idempotency field. |
| History | `GET /api/conversations/[id]/messages` returns every message in `createdAt` order. `useConversationMessages` maps them to UI messages. |
| Restoration | `lib/restoreSession.ts` replays **every** stored message into Team B's session when it has expired, so stored unanswered questions would leak into AI context unless excluded. |
| UI | A live failure shows an error banner with Retry (`regenerate`). A live Stop showed "Response stopped. An unfinished answer isn't saved …". Nothing survived a refresh. |
| AI SDK | Persists nothing. The server is the only durable store. |

**Root cause.** The question and the answer were persisted atomically **at the end**, so any outcome other
than a complete answer lost the student's question entirely.

## 2. Persistence design

The smallest reliable change keeps the existing schema and APIs and adds optional fields:

- **The question is stored when the request is accepted:** after authentication, the rate limit, the
  conversation-ownership check and RAG-session resolution, and **before** Team B is called.
- **The AI SDK message id is the idempotency key** (`clientMessageId`), backed by a new unique partial
  index on `{conversationId, clientMessageId}`.
- **The answer's lifecycle lives on the question document:**

```
generating --complete--> answered  (+ exactly one assistant message, replyTo = question)
           --fail------> failed    (fixed message "The answer couldn't be generated. Your question is saved — you can retry.")
           --stop------> stopped   (verified partial text kept in partialAnswer — never as an answer)
failed | stopped | (generating with expired lease) | (answered without a stored answer) --retry--> generating (new attempt id)
```

**New optional `Message` fields** (`models/Message.ts`; no migration, and older documents are treated as
answered):

- `clientMessageId`
- `generationState`
- `generationAttemptId`
- `generationLeaseExpiresAt`
- `generationError`
- `partialAnswer`
- `replyTo` (on the assistant message)

**Exactly when a question becomes durable.** On `POST /api/chat`, after authentication, rate limit,
ownership and RAG session, then `beginQuestionAttempt()`, and before session restoration or any Team B
call. Requests rejected before that point (401, 404, 429, invalid body) were never accepted, so they are
not stored.

## 3. Retry and idempotency

`lib/questionPersistence.ts` `beginQuestionAttempt()`:

1. Looks up the question **only within the ownership-checked conversation**: by database id (a restored
   question is re-sent with its `_id`), else by `clientMessageId`.
2. **New question:** `create` with `generationState: "generating"`, its attempt id and its lease **in the
   same insert**, so the stored question is never unowned. A concurrent duplicate insert gets E11000 and
   continues with the winner, so it's **stored once**.
3. **Already answered**, i.e. the server finished but the browser lost the response: **replays** the
   stored answer and citations. Citations are re-checked with the same workspace rules as history; the
   shared `restoreCitation` was moved to `lib/messageCitations.ts` unchanged. There is no second generation
   and no new message.
4. **Otherwise it claims the question** with one conditional update. The claim succeeds only from
   `failed` / `stopped` / `answered` without an answer / pre-Task-19, or from `generating` whose **lease
   has expired**. A claim that fails gets **409 "This question is already being answered."**
5. **A retry asks the original stored text**, not whatever text the client re-sent.

## 4. Stop and failure behaviour (route integration)

Every terminal path of `POST /api/chat` now settles the attempt:

| Path | Outcome |
|---|---|
| Restoration impossible (502/500), Team B error before any event, first event is an error, empty stream, malformed stream, error after streaming began, stream ended without `done` | `failed` (fixed message). Partial text is **not** stored. |
| `request.signal` aborted before any event, or mid-stream (Stop, tab close, refresh, connection drop, Task 17 expiry stop) | `stopped`. The **verified** text-deltas sent so far are kept as `partialAnswer`; drafts are never kept. |
| `done` received | `answered`, plus one assistant message with authorized citations (unchanged citation rules). |
| Unexpected exception before a response exists | `failed` (a catch-all around the whole route body). |

Response statuses, error texts and the stream protocol are unchanged.

**The server can't tell a student's Stop from a closed tab or a dropped connection;** all of them are
aborts. So the stored state is a neutral "stopped before it finished". The live UI still shows Task 12's
"Response stopped" for a student's Stop.

## 5. Session-expiry integration (Task 17)

- **Expiry still stops streaming:** Task 17's listener calls `useChat().stop()`, which aborts the request.
  The server records the question as `stopped`, with any verified partial text.
- **Nothing is resent:** the client's recovery flow is unchanged, so there is no automatic resend after
  login (tested in the existing `ChatPanel-session-expiry` suite and the new suites).
- **Same safety rules:** the login page still clears local state only after `probeSessionEnded()`
  confirms expiry, and intentional logout is unchanged.
- **After signing in again,** history shows the stopped question with "Ask again".

## 6. Concurrency and late-response protection

- **Lease:** a `generating` attempt renews `generationLeaseExpiresAt` every 30 s while its request is
  alive (2-minute TTL). This is the Task 18 pattern, reused here, not reimplemented. The heartbeat stops
  itself when its conditional update no longer matches. If the server dies, the lease expires: history
  shows `interrupted`, and a retry may claim the question.
- **Fenced terminal writes:** every terminal write is
  `updateOne({_id, generationAttemptId: <this attempt>, generationState: "generating"}, …)`.
  - A superseded attempt matches nothing, so it writes nothing **and creates no assistant message**.
    `complete()` creates the answer only after its conditional update matched.
  - A late *failure* can't turn a newer completed answer into `failed`.
- **Never "complete" by accident:** only `complete()` sets `answered`, and partial text lives only in
  `partialAnswer` of a `stopped` question.
- **Ordering:** the question is inserted at acceptance and the answer later, so `createdAt` order is
  stable.
- **Context isolation:** restoration queries
  `generationState: { $nin: ["generating", "failed", "stopped"] }`, so unanswered questions and partial
  text are never seeded into Team B's session. `$nin` also matches pre-Task-19 messages and all assistant
  messages.

## 7. Frontend

- **`useConversationMessages`:** a stored question's state becomes a `data-generation` part on that user
  message. Answered and pre-Task-19 messages are unchanged.
- **`ChatPanel`:** a restored question without an answer shows its state.
  - **failed:** the fixed message + **Retry**.
  - **interrupted:** "interrupted before it finished" + **Retry**.
  - **stopped:** the verified partial text in a dashed **"Incomplete answer"** box (deliberately not the
    `bg-muted` answer-bubble style) + **"Ask again"**.
  - **generating:** "still being answered…", with no button.
  - **Where buttons appear:** only on the **latest** question, only when nothing is streaming and no live
    error banner is shown. The note disappears once an answer follows the question.
- **Live Stop notice:** "Response stopped. Your question is saved in this conversation; the unfinished
  answer is kept as incomplete." with an **"Ask again"** button. It's deliberately not labelled "Retry",
  keeping Task 12's rule that a stop isn't presented as a failure.
- **Retry paths:** every retry goes through the existing `retry()` → `regenerate()`, which re-sends the
  same id, so the server reuses the question. Composer drafts (Task 15) aren't touched.

## 8. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `models/Message.ts` | optional lifecycle fields; `GENERATION_STATE_VALUES`; unique partial index `conversation_client_message_unique` |
| `lib/requiredIndexes.ts` | the new required index (the drift test keeps the schema and the list in sync) |
| `lib/questionPersistence.ts` | **new**: `beginQuestionAttempt`, `QuestionAttempt` (complete / fail / stop, lease heartbeat), `presentedGenerationState` |
| `lib/messageCitations.ts` | **new**: `restoreCitation`, moved unchanged from the history route |
| `lib/restoreSession.ts` | restores only completed exchanges |
| `app/api/chat/route.ts` | question stored at acceptance; every terminal path settles the attempt; replay of answered questions; `finalizeAnswer` completes through the attempt |
| `app/api/conversations/[id]/messages/route.ts` | serializes `generation` for unanswered questions; uses the shared `restoreCitation` |
| `hooks/useConversationMessages.ts` | `data-generation` part |
| `components/chat/ChatPanel.tsx` | question-status rendering, Retry / Ask again, updated stopped notice |
| Tests (**new**) | `tests/unit/question-persistence.test.ts` (21), `tests/component/ChatPanel-question-status.test.tsx` (8), `tests/unit/useConversationMessages-generation.test.tsx` (1) |
| Tests (**updated**) | `tests/unit/chat-api.test.ts`, `tests/unit/restoreSession.test.ts` (+1), `tests/component/ChatPanel.test.tsx` (+1) |

**Why existing assertions were updated.** In `chat-api.test.ts`:

- The `MessageModel` mock gained `findOne`/`updateOne`.
- **21** assertions of the old Task 12 rule "persist nothing on failure/abort" were replaced with a
  stricter helper. It asserts exactly one stored **question**, **no** answer, and the right state:
  `stopped` for the 5 abort cases, `failed` for the rest. The error-text assertions in those tests are
  unchanged and pass.
- The two "no duplicate on retry" tests now prove the retry **reuses** the stored question.
- The restoration-query assertion includes the new filter.
- The internal-error test targets the answer's insert, now the second one.
- **15 test titles** that said "persists nothing" / "ZERO messages" were corrected.

## 9. Tests and results

### Required cases

| # | Case | Where |
|---|---|---|
| 1 | Success persists exactly one question and one answer | `question-persistence` "stores exactly one question and one answer…"; the existing `chat-api` success tests |
| 2–3 | Failed keeps the question; Retry shown | `question-persistence` (pre-stream and mid-stream failure); `ChatPanel-question-status` failed + Retry |
| 4–5 | Stopped keeps the question; incomplete output marked | `question-persistence` abort mid-stream (partial kept, no answer), drafts not kept, abort before first event; UI "Incomplete answer" not styled as an answer |
| 6 | Retry reuses the original question | same id; restored database id after refresh; original text used even if the client re-sends other text |
| 7 | Two retries can't create duplicate attempts | simultaneous retries → one 200 + one 409, one Team B call; double submit of a new question → stored once |
| 8 | A late older attempt can't overwrite a newer one | late *answer* stores nothing; a late *failure* can't downgrade `answered` |
| 9–10 | Refresh / history restore failed and stopped states | history route returns `generation` (failed / stopped with partial / generating / interrupted / answered-without-answer → failed); hook mapping test; UI tests |
| 11–12 | Session expiry keeps the question; no automatic resend | abort path → `stopped` (the same server path as Task 17's stop); the existing `ChatPanel-session-expiry` suite (stop once, nothing resent) passes |
| 13 | Network interruption doesn't duplicate | abort → `stopped`; a retry reuses it; a lost-response retry **replays** the stored answer (no Team B call, no new message) |
| 14 | Ownership and workspace enforced | another user's workspace → 404, nothing stored; a crafted foreign question id is never reused or modified; history never shows another conversation |
| 15 | Citations and completed answers intact | the success test checks stored and restored citations; replay includes citations; all existing citation tests pass |
| 16 | Drafts independent | Retry leaves the composer draft untouched; Task 15 suites pass |
| 17 | Stop through the AI SDK abort path | Task 12 suites pass; the live notice's "Ask again" uses `regenerate` |

**Also covered:**

- the lease is renewed while streaming and stops renewing after settle;
- a live attempt blocks a retry (409, history "generating"), while an expired one allows it ("interrupted"
  → retry succeeds);
- pre-Task-19 history serializes byte-identically, and a pre-Task-19 answered question re-sent by id is
  replayed;
- restoration excludes unanswered questions and partial text.

### Mutation checks (each file restored byte-identical, verified with `cmp`)

| Mutation | Failing tests |
|---|---|
| Terminal writes not attempt-conditional | 2 |
| Claim allowed despite a live lease | 3 |
| No replay of an answered question | 2 |
| Retry asks the client's text instead of the stored question | 1 |
| Concurrent duplicate insert not recovered | 1 |
| Stopped attempt drops its partial text | 1 |
| Restoration seeds every message again | 3 |
| Mid-stream abort not recorded | 6 |

### Exact results (run from `team4c/`)

| Step | Result |
|---|---|
| Focused Task 19: `question-persistence` 21, `ChatPanel-question-status` 8, `useConversationMessages-generation` 1, `restoreSession` 11 | **41 / 41 passed** |
| Chat API, persistence and history: `chat-api` 115, `conversation-messages-route`, `models`, `required-indexes`, `m5-ragSession`, `session-contract` | **6 files, 194 / 194 passed** |
| Stop and streaming: `ChatPanel` (56), 8× `useChatStream-*`, `teamB-client-stream`, `draftStream` | **11 files, 183 / 183 passed** |
| Session expiry: `sessionExpiry`, `session-expiry-watcher`, `ChatPanel-session-expiry`, `login-session-expired` | **4 files, 80 / 80 passed** |
| Drafts, sidebar and rename: `composerDrafts`, `useComposerDraft`, `ChatPanel-drafts`, 4× `ConversationSidebar*`, `conversation-list-pagination`, `conversation-rename-route`, `conversation-delete-route` | **10 files, 187 / 187 passed** |
| `npx vitest run` (full suite) | **114 files, 1577 / 1577 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on all 15 changed/new files | **exit 0**, 0 errors, 1 pre-existing warning (`react-hooks/incompatible-library` on `useVirtualizer` in `ChatPanel.tsx`, reported in earlier tasks; its line number shifted) |
| Backend (Python) tests | **Not run:** no backend file was changed. |

**Flaky tests:** the first full run after the schema change reported `mongodb.test.ts` and one
`ConversationSidebar-pagination` test as failed. Both passed in isolation and in the final full run, so
they were load-related, not caused by this change. Playwright and the demo launcher were not run, and
there were no live database reads or writes.

## 10. Remaining limitations

1. **The server can't distinguish a student's Stop from a closed tab or dropped connection** (all are
   aborts). All are stored as "stopped before it finished"; only the live UI knows it was the student's
   Stop.
2. **Partial text is kept only for stops, not failures,** to avoid presenting text from a failed
   generation. It's limited to 20,000 characters.
3. **A server crash between marking `answered` and inserting the answer** leaves an answered question
   without an answer. History shows it as failed and retry regenerates it. This needs two writes in a
   rare crash window; a multi-document transaction would need a replica set.
4. **Retry is offered only for the latest question** (AI SDK `regenerate` works on the last message).
   Older unanswered questions are labelled but can be re-asked only as new questions.
5. **The live partial assistant bubble right after a Stop** still renders like a normal bubble (Task 12
   behaviour). After a refresh it's shown as "Incomplete answer". The notice marks it as unfinished in the
   meantime.
6. **Team B's own Redis session** may already contain a stopped or failed turn (Team 4AB behaviour,
   unchanged). Restoration from MongoDB never adds such turns.
7. **Without the new index** (if `npm run db:indexes` isn't run), sequential retries are still
   deduplicated by the lookup. Only two **simultaneous** first submissions with the same id could
   duplicate.

## 11. Deployment and migration

- **Run `npm run db:indexes:check`, then `npm run db:indexes`,** to create
  `messages.conversation_client_message_unique`. It's partial on `clientMessageId` being a string, so
  existing messages are unconstrained and creation can't fail. In development, Mongoose `autoIndex` creates
  it too.
- **No data migration:** all new fields are optional, and existing messages behave as answered.

## 12. Confirmations

- **Tasks 12–18 reused, not reimplemented:** Task 12 Stop (`useChat().stop()` abort path) and its notice,
  Task 15 drafts, Task 16 sidebar, Task 17 expiry stop and the login probe, and the Task 18 lease pattern.
  Only the persistence point and question state were added.
- **No Git operations:** the tracked-file `git status` is unchanged and the stash list is empty.
- **No backup, `.env`, credential or authentication-lifetime changes.**
- **No Team 4AB or AI/RAG modifications:** the Team B request and response contract is unchanged.
- **No existing messages, conversations or uploads deleted.** Live database: none accessed.
- **Work stopped at Task 19;** Task 20 was not started.

## 13. Review follow-up: suspected duplicate user message in `finalizeAnswer()`

**Investigation (actual source, not mocks).** The reported line,
`await MessageModel.create({ conversationId, role: "user", content: queryText });`, was **not
unconditional**. It was guarded by `if (!attempt)`, and the assistant insert sat in the `else` of
`if (attempt)`.

- `attempt` is `null` only when `beginQuestionAttempt` returns `{kind: "none"}`, i.e. an empty or
  whitespace-only question (`lib/questionPersistence.ts`).
- `busy` and `replay` return before `finalizeAnswer` is reached.

So **a successful answer to a real question did not create a duplicate user message.** The existing
suites already asserted one question and one answer.

**The fallback was not genuinely required,** so it was removed anyway. The UI can never send an empty
question (`ChatPanel` and `useChatStream` both refuse it), so the fallback was reachable only by a crafted
request. There it stored a blank "question" plus an **assistant answer without `replyTo`**, which is
inconsistent with the Task 19 model.

**Fix (`team4c/app/api/chat/route.ts`):**

- `finalizeAnswer()` no longer inserts any message. It stores the answer only through
  `attempt.complete(...)`, which inserts the **one** assistant message with `replyTo` = the question, and
  only while the attempt still owns it.
- The route no longer imports `MessageModel` at all. The only message inserts in the codebase's chat flow
  are in `lib/questionPersistence.ts`: the question once, at acceptance, and the answer once, on
  completion.
- An empty or whitespace-only question stores nothing.

**Regression tests:**

- `tests/unit/question-persistence.test.ts`, describe "regression: exactly one question and one answer per
  successful request" (6 tests). Each counts every `MessageModel.create` **by role** through the real
  route:
  - streaming path;
  - non-streaming `query()` path (both reach `finalizeAnswer`);
  - successful retry after a failure;
  - duplicate concurrent submission;
  - replay of a completed answer (no insert of any kind, no Team B call);
  - empty question (nothing stored).

  Every success case also asserts `answer.replyTo === question._id`.
- `tests/unit/message-schema-task19.test.ts` (new, 4 tests), against the **real** Mongoose model and the
  **real** route source, with no model mocks:
  - question and answer documents validate, and `replyTo` is a real field;
  - an unknown state is rejected;
  - the unique partial index is declared;
  - the chat route source contains no `MessageModel.create` and no `Message` model import, and stores
    the answer via `attempt.complete(`.

**Proof the tests catch the reported bug:** I reintroduced an unconditional user insert into
`finalizeAnswer()`, and **20+ tests failed**, including all new regression tests, the source guard and the
existing success-path tests. The file was then restored byte-identical (`cmp`).

**Results after the fix (run from `team4c/`):**

| Step | Result |
|---|---|
| Focused: `question-persistence` (27), `message-schema-task19` (4), `chat-api` (115), `ChatPanel-question-status` (8), `restoreSession` (11) | **165 / 165 passed** |
| `npx vitest run` (full suite) | **115 files, 1587 / 1587 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on the changed files | **exit 0, no problems** |

**Confirmations:**

- No Git operations: the tracked `git status` is unchanged and the stash list is empty.
- No backup or `.env` changes, no live database access, and no Team 4AB modifications.
- Task 20 was not started.

## 14. Final acceptance correction: blank questions rejected with HTTP 400

**Issue found at the Task 20 pre-check** (source plus a runtime probe through the real route). After §13,
an empty or whitespace-only question was no longer *stored*, but it was **not rejected**:

- `beginQuestionAttempt()` returns `{kind: "none"}` (`lib/questionPersistence.ts`).
- The route returned early only for `busy` and `replay`, so the request continued to Team B.
- The probe recorded `status=200`, `teamBCalls=1` and `messagesStored=0` for both `""` and `"   "`.

**Fix (approved).** In `team4c/app/api/chat/route.ts`, directly after the `busy` and `replay` early
returns:

```ts
if (begun.kind === "none") {
  return new Response(JSON.stringify({ error: "Please enter a question." }), {
    status: 400, headers: { "Content-Type": "application/json" },
  });
}
```

This runs after authentication, the rate limit and the conversation-ownership check, and **before**
session restoration (`restoreSessionIfMissing`), `getTeamBService()` and any generation. Nothing is stored,
because `beginQuestionAttempt` writes nothing for a blank question. Successful, failed, stopped, retry and
replay behaviour is unchanged.

**Tests:**

- `tests/unit/chat-api.test.ts`: the existing "does not generate a title from an empty/whitespace-only
  message" test is replaced by `it.each` over `""` and `"   "`. It asserts a **400** with the exact
  message, **no Team B `query`**, **no `hasSession`/`seedSession`** (no restoration), **no**
  `Message.create`/`updateOne`, and no title write.
- `tests/unit/question-persistence.test.ts` (real route over the in-memory store): the previous "empty
  question stores nothing" test is replaced by:
  - 2 cases on the non-streaming path: 400 + message, 0 Team B calls on both paths, 0 inserts, 0 updates,
    0 messages;
  - 2 cases on the streaming path;
  - 1 test showing that a normal question after a rejected blank one is still stored exactly once and
    answered.
- **Mutation check:** with the `none` rejection disabled, **7 tests failed**. The route was then restored
  byte-identical (`cmp`).
- **Runtime probe re-run** (temporary file, deleted): `status=400`, `teamBCalls=0` and
  `messagesStored=0` for both `""` and `"   "`.

**Acceptance checks:**

| Check | Result |
|---|---|
| Empty or whitespace-only question rejected with HTTP 400 | **Pass** |
| Rejected before session restoration, any Team B call or generation | **Pass** |
| No user or assistant message stored for it | **Pass** |
| Normal questions stored exactly once | **Pass** |
| Retry, replay, stopped and failed behaviour intact | **Pass** |

**Results (run from `team4c/`):**

| Step | Result |
|---|---|
| All Task 19-related suites: `chat-api` 116, `question-persistence` 31, `message-schema-task19` 4, `restoreSession` 11, `useConversationMessages-generation` 1, `ChatPanel-question-status` 8, `ChatPanel` 56, `ChatPanel-session-expiry` 4 | **231 / 231 passed** |
| `npx vitest run` (full suite) | **115 files, 1592 / 1592 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint app/api/chat/route.ts tests/unit/chat-api.test.ts tests/unit/question-persistence.test.ts` | **exit 0, no problems** |

**Files changed in this correction:**

- `team4c/app/api/chat/route.ts`
- `team4c/tests/unit/chat-api.test.ts`
- `team4c/tests/unit/question-persistence.test.ts`

**Confirmations:**

- No Git operations: the tracked `git status` is unchanged and the stash list is empty.
- No backup or `.env` changes, no live database access, and no Team 4AB modifications.
