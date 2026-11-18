# Team 4C Streaming UX — Steps 2 and 3, Lifecycle Fixes and Draft Attribution

| Item | Value |
|---|---|
| Project | EduCopilot — Team 4C frontend (Next.js) integrated with the Team 4A/4B backend |
| Repository | `D:\Accion-Project\integration` |
| Branch | `integration/4c-contract` |
| Report date | 2026-11-18 |
| Scope | Team 4C frontend only: AI Tutor streaming cancellation, event compatibility, draft-streaming support and request lifecycle fixes |
| Status | Frontend work implemented and tested. **Draft streaming is disabled by default and not operational end to end**, because the backend draft event has not been implemented. |

---

## 1. Background

The AI Tutor answer path is:

```
ChatPanel.tsx → useChatStream.ts (AI SDK useChat) → POST /api/chat (team4c/app/api/chat/route.ts)
  → realTeamB.queryStream() (team4c/services/teamB/client.ts) → POST /api/v1/query/stream (backend, NDJSON)
```

The backend sends NDJSON events: `{"type":"delta"}`, then exactly one `{"type":"done"}` or
`{"type":"error"}`. A read-only investigation found that the backend (`app/api/canonical_query.py`)
holds back the model's text until citations are verified, then sends the verified answer in one
burst. That buffering is a deliberate citation-safety measure in a shared backend file. It is
**not** changed by this work.

The following Team 4C-only frontend work was carried out:

- **Step 2:** make the frontend robust: cancellation, validation and forward compatibility.
- **Step 3:** prepare the frontend to display provisional *draft* text once the backend can send
  it, behind a disabled feature flag.
- **Lifecycle fixes:** correct how requests finish and which conversation their callbacks
  update.
- **Draft-attribution fix:** tie every draft to the exact request that produced it (§5.3).

### Note on version control

The `team4c/` directory is untracked in this repository as a whole (`?? team4c/` in `git status`).
Its file-level changes therefore do not appear in `git diff`. Changes were verified instead by
comparing SHA-256 hashes of every `team4c/` file (excluding `node_modules`, `.next` and
`.local-uploads`) before and after each step, and by comparing `git status` with a saved copy.

## 2. Ownership

| Component | Owner | Changed by this work |
|---|---|---|
| `team4c/**` (route, client, hook, UI, mock, tests) | Team 4C | Yes |
| `app/api/canonical_query.py` (backend streaming route) | Shared integration file | No |
| `app/services/llm_generator.py`, `app/services/ollama.py` | Team 4AB original files with integration additions | No |
| `D:\Accion-Project\team4ab` (original Team 4AB repository) | Team 4AB | No (HEAD `2ae4ae2`, clean working tree) |

## 3. Step 2 — Frontend compatibility and cancellation

### 3.1 Stream event validation and protocol errors

New module: `team4c/services/teamB/streamEvents.ts`.

- **`classifyTeamBStreamEvent(value)`** checks every known event field by field:
  - `delta`: requires a string `text`.
  - `done`: requires a string `answer` and `session_id`, `source_attributions` as an array of
    objects, and `retrieval_metadata` as an object.
  - `error`: requires a string `detail`.
  - `draft`: requires a string `text` (added in Step 3).
- **Malformed input throws `TeamBStreamProtocolError`.** This covers invalid JSON, a non-object,
  a missing `type`, or a known event with an invalid field. The message shown to the user is
  generic: *"The query service returned an invalid response."* The specific reason is kept on
  the error's `reason` field for server-side diagnosis only.
- **Unknown event types are skipped.** Any other string `type` is reported as unknown so that a
  newer backend's events do not end an otherwise healthy stream.
- **`isAbortError(error)`** tells a cancellation (`name === "AbortError"`) apart from an upstream
  failure.

The client (`client.ts`) validates each NDJSON line with `parseTeamBStreamLine()`. The route
(`route.ts`) validates each event again in `nextKnownStreamEvent()`, because any `TeamBService`
implementation (for example the mock) can supply `queryStream()`.

### 3.2 AbortSignal propagation

- `route.ts` calls `teamB.queryStream({ ...teamBRequest, signal: request.signal })`, passing the
  incoming Next.js request's signal through.
- `client.ts` passes it to `fetch(..., { signal: request.signal })`.
- The signal is never serialized into the request body. The canonical body stays
  `{query, session_id, retrieval_config}`, and the existing contract-freeze test still passes.
- `TeamBStreamControl { signal?: AbortSignal }` was added to `team4c/types/teamB.ts`.

### 3.3 Reader cancellation and cleanup

In `realTeamB.queryStream()`:

```ts
} finally {
  if (!fullyRead) {
    await reader.cancel().catch(() => undefined);
  }
  try {
    reader.releaseLock();
  } catch {
    // Already released or the stream is gone.
  }
}
```

- **When the body was not fully read** (abort, parse error, or the caller stopping early with
  `return()`), the reader is cancelled first and then the lock is released. The lock is released
  exactly once.
- **A fully read stream is not cancelled.**
- **A non-ok response's unread body is cancelled** before `TeamBQueryError` is thrown.
- **The order was checked.** A post-implementation review ran a scratch script under Node
  v22.17.1. Releasing the lock *before* cancelling makes `cancel()` reject with a `TypeError`,
  and the stream's own cancel callback never runs. The test "a consumer stopping early
  (return()) cancels…" expects that callback to run exactly once, so it would detect a reversed
  order.
- **The route always closes the upstream stream.** A `finally` block calls
  `closeStreamQuietly(events)` (that is, `events.return()`) after `done`, after an error and after
  an abort. Previously the route stopped reading at `done` without releasing the upstream reader.

### 3.4 Aborts, malformed events and incomplete streams

| Situation | Route behaviour |
|---|---|
| Abort before the first event | Empty response with status **499**; no Team B error log; nothing saved |
| Abort during the stream | Stops quietly: no error part, nothing saved, no retry |
| A service ignores the signal and still sends `done` after an abort | `signal.aborted` is checked before each event, so nothing is saved |
| Malformed known event as the first event | **502** response; nothing saved |
| Malformed known event mid-stream | Stream ends with the safe error message; nothing saved |
| Unknown event type (first or mid-stream) | Skipped; the stream continues normally |
| Stream ends without `done` | Stream ends with an error ("The query service ended the stream unexpectedly."); nothing saved |
| Only unknown events, then the stream ends | **502**; nothing saved |

### 3.5 No saving of incomplete answers

Messages are written to MongoDB only in `finalizeAnswer()`, which runs only after a valid `done`
event. Every path in §3.4 returns or throws before that point. One deliberate exception: if the
abort arrives *after* `done` has been received, the complete, verified answer is still saved. The
backend has already stored that turn in its own session, and skipping it would make the
MongoDB history and the backend session disagree.

### 3.6 Offline queue

`isNetworkError()` (`team4c/components/chat/OfflineQueue.ts`) classifies only `TypeError` as a
network failure. An `AbortError` is therefore never queued for automatic replay. A regression
test was added for this (`tests/unit/offlineQueue.test.ts`).

### 3.7 Step 2 tests

- `tests/unit/teamB-client-stream.test.ts`: unknown events skipped; 10 malformed-event cases
  rejected; the signal reaches `fetch()` and is not in the body; an abort while reading rejects
  with an `AbortError` and releases the lock; an aborted `fetch()` is not a `TeamBQueryError`;
  an early `return()` and a parse error each cancel the reader; a fully read stream is not
  cancelled; a non-ok body is cancelled.
- `tests/unit/chat-api.test.ts` (two new describe blocks): the signal is passed through; an abort
  mid-stream closes the upstream stream and saves nothing; abort before `done` with a service that
  ignores the signal; abort before the first event gives 499; a successful stream still saves the
  answer and citations and closes the upstream stream; unknown, malformed and no-`done` cases.

## 4. Step 3 — Frontend draft-streaming support

### 4.1 Intended contract (backend not implemented)

The frontend is prepared for a new optional backend event:

```json
{"type":"draft","text":"provisional answer text"}
```

- **Request:** `POST /api/v1/query/stream?draft=1`.
- **Assumed order:** draft events are incremental, and the backend still sends the verified
  `delta`/`done` afterwards.
- **Status:** this contract is a proposal awaiting agreement for the shared backend file. **The
  backend does not send draft events today**, so this feature does not work end to end.

### 4.2 Feature flag `TEAM_B_STREAM_DRAFTS`

- `isDraftStreamingEnabled()` returns true only when the server environment variable is exactly
  `"true"`. It is read on each call. **It is disabled by default.**
- **When disabled:**
  - the backend URL is unchanged (no `?draft=1`);
  - any draft event a backend sends is skipped like an unknown event, including as the first
    event;
  - no draft data ever reaches the browser.
- **When enabled:** drafts are requested and forwarded on a separate channel (§4.3).
- The development mock (`services/teamB/mock.ts`) sends drafts before its normal deltas only when
  the flag is enabled.
- The flag is not yet documented in `team4c/.env.example`.

### 4.3 AI SDK 7 transient data-part approach

The installed packages were checked directly: `ai@7.0.70` and `@ai-sdk/react@4.0.73`.

- In `node_modules/ai/dist/index.js` (stream processing), a `data-*` chunk with
  `transient: true` is passed **only** to `useChat`'s `onData` callback and is **not added to
  `message.parts`**. A non-transient data part with an `id` would be stored on the message.
- On the server side, the transient chunk is still forwarded to the browser.
- `@ai-sdk/react`'s `useChat` forwards `onData`.

Drafts are therefore sent as transient `data-draft` parts (`team4c/lib/draftStream.ts`):

- `{ delta: string }` appends provisional text.
- `{ clear: true }` discards the whole draft.

Final answer text continues to travel only as `text-delta` parts.

### 4.4 Parsing and forwarding

- **Types:** `team4c/types/teamB.ts` adds `TeamBStreamDraft` to `TeamBStreamEvent`.
- **Client:** `client.ts` parses and yields validated draft events.
- **Route, when the flag is on:**
  - each draft goes out as a transient `data-draft` part;
  - a `{clear:true}` part is written before the first verified `text-delta`;
  - the `finally` block also clears the draft whenever the loop ends: on `done`, an error, an abort
    or a missing `done`;
  - every draft and clear part is tagged with the ID of that request's own last user message, so
    the browser can tell which request a draft belongs to (added by the attribution fix, §5.3).

### 4.5 Display in the chat UI

`team4c/components/chat/ChatPanel.tsx`:

- **Label:** while a draft is shown, the status line reads **"Drafting — verifying sources…"**
  instead of "Thinking…".
- **Separate area:** the draft appears in its own dashed, italic area (`data-testid="draft-answer"`),
  not as an assistant bubble. It deliberately avoids the `rounded-lg bg-muted` classes that the
  end-to-end tests use to identify real assistant bubbles.
- **Accessibility:** it has `aria-live="off"`, so assistive technology announces only the verified
  answer.
- **No provisional citations:** `draftDisplayText()` removes citation markers such as `[1]` and
  `[C3]`, including one still being typed at the end. No citation chips are shown with a draft;
  chips come only from the verified message's `data-citations` part.
- **Replacement:** once the assistant message has verified text, the draft is not shown at all.
  A withheld ("not enough context") answer replaces the draft the same way.

### 4.6 Clearing the draft

- **By the route:** before verified text, and on every exit from the stream loop.
- **By the hook (`useChatStream.ts`):**
  - on a clear part;
  - in `onFinish`, which the AI SDK calls for every outcome;
  - in `onError`;
  - on `submitMessage` and `retry`.
- **Always hidden** when the chat is not streaming, after a conversation switch and after a
  stuck-stream watchdog reset. This visibility is computed during render, so it does not depend on
  a clear part arriving.

### 4.7 Drafts are not saved

| Destination | Why a draft cannot reach it |
|---|---|
| Final message text | Drafts are only written as transient `data-draft` parts, never `text-delta` |
| MongoDB messages | `finalizeAnswer()` saves only `done.answer` |
| Generated conversation title | The title is built from the user's question |
| Browser message history (`useChat` messages) | Transient parts are never added to `message.parts` |
| App store (saved to localStorage) and offline queue | The draft lives only in component state; `onFinish` reads only `text` parts |

These points are covered by route tests (saved content and title calls contain no draft text) and
hook tests (the serialized store contains no draft text after completion, abort, error or
disconnect).

### 4.8 Step 3 tests

- `tests/unit/teamB-client-stream.test.ts`: draft parsing (including split chunks); malformed
  draft rejected; flag unset, `"1"` and `"true"` produce the correct URL.
- `tests/unit/chat-api.test.ts`:
  - flag off: drafts never forwarded, including as the first event;
  - flag on: transient parts are cleared before verified text; the draft never reaches saved
    messages or the title; citations come only after the clear; a withheld answer replaces the
    draft; `done` with no deltas is handled; error, missing `done` and abort all clear the draft
    and save nothing.
- `tests/unit/teamB-mock.test.ts`: mock event order with the flag off and on.
- `tests/unit/useChatStream-draft.test.tsx` (new): draft accumulation, clear, ignoring malformed
  parts, clearing on every `onFinish` outcome and on `onError`, hiding when not streaming, after a
  conversation switch and after a watchdog reset.
- `tests/component/ChatPanel.test.tsx`: label, marker removal, no chips, replacement by verified
  text, chips only for verified content, withheld answer, error and abort.
- `tests/unit/draftStream.test.ts` (new): marker-removal and part-parsing edge cases.

## 5. Lifecycle fixes after Step 3

Both fixes are in `team4c/hooks/useChatStream.ts`, with new tests in
`tests/unit/useChatStream-requestAttribution.test.tsx`.

### 5.1 Completion status

**Root cause.** In `ai@7.0.70`, `onFinish` runs in a `finally` block for every outcome, with
`isAbort`, `isError` and `isDisconnect` flags. On an error, `onError` runs immediately before it.
The previous code caused three problems:

1. It ignored these flags and stored aborted and failed replies as `status: "complete"`.
2. On an application error, `onError` called `setMessageError()`, which rewrites the store's last
   message. At that moment the last message was the **previous, completed answer**, so that
   answer was overwritten with the error text.
3. An aborted offline replay resolved the queue's promise as success, so the queued item was
   removed.

**Fix:**

| Outcome | Behaviour now |
|---|---|
| Success | Stored as `complete` with its text and citations; sidebar refreshed; network marked healthy |
| Abort | Nothing stored; draft cleared; not queued; an aborted replay **stays queued** |
| Error (application) | Recorded as its own `status: "error"` entry; earlier answers untouched; draft cleared |
| Network failure | Queued once (a replay that fails is left in place, not duplicated); nothing stored |

### 5.2 Conversation attribution

**Root cause.** In `@ai-sdk/react@4.0.73`, changing `useChat`'s `id` builds a new chat object
**without stopping the old one**, and every chat object calls the latest render's
`onData`/`onFinish`/`onError`. A request still running in a conversation the user had left could
update the new conversation's draft and store state, or queue its question under the wrong
conversation.

**Fix:**

- **Request records:** one record per chat instance with a request in flight. It holds the
  conversation, workspace, question text and video timestamp the request was sent with, any
  offline-replay item and queue resolver, and its draft identity (§5.3). Records are created by
  `submitMessage`, `retry` and offline replay.
- **Request IDs identify their chat instance.** `useChat` receives a `generateId` that produces
  message IDs of the form `<chatId>::<uuid>`. The SDK keeps the `generateId` each chat was
  constructed with, so the user message of every request carries its originating chat, and
  `onFinish` reads it back.
- **Errors:** `onError` receives only the error. With one request in flight, the error belongs to
  it. With requests from more than one chat in flight, the error is handled in the `onFinish`
  that the SDK calls immediately afterwards, which can be attributed.
- **Drafts:** a draft is accepted only while the current chat has a request in flight, and only
  from that request's own draft identity. As first implemented, this identity was the first
  random draft-part ID the request received, which left a narrow race. That race was fixed
  afterwards; §5.3 describes the current behaviour.
- **Late callbacks** from an old conversation do not change the current conversation's draft,
  store entries, inline error or streaming flag. They still refresh the sidebar and settle their
  own replay promise.
- **Offline replay failures** keep their original conversation, workspace and video timestamp.
  A failed replay is not re-queued, so no duplicate is created. A fresh send from an old
  conversation that fails on the network is queued under its own conversation.
- **Stuck-stream watchdog:** when it abandons a chat, that chat's record is discarded and its
  replay promise is settled as failed.

### 5.3 Draft-attribution race

**Root cause.**

- In `ai@7.0.70`, a transient data part reaches `useChat`'s `onData` callback as the chunk alone
  (`node_modules/ai/dist/index.js`, stream processing). It carries no reference to the request or
  chat that produced it. The only identifying field is the part's own `id`, which the route sets.
- The route set that `id` to a random UUID generated for each response, so the browser could not
  tell which request a draft came from. The hook therefore locked a request onto the first draft
  ID it received.
- **The race:** an old request might send no draft before the user switches conversations. If
  its *first* draft then arrived before the new request's first draft, the old draft could be
  locked onto, and shown as, the new request's draft. This mattered only with
  `TEAM_B_STREAM_DRAFTS=true`.

**Identity used by the fix.** Every `/api/chat` request body sent by the AI SDK already contains
`messages`. The last user message's ID is generated by `useChatStream`'s own `generateId` (§5.2)
in the form `<chatId>::<uuid>`. It is unique to each request and names the chat instance that
sent it.

**Implemented fix:**

- **`team4c/lib/draftStream.ts`:** new `draftPartIdFor(userMessageId)`. It returns the ID
  unchanged if it is a short, plain identifier (`/^[A-Za-z0-9#:._-]{1,200}$/`); otherwise it
  returns a random UUID. The ID comes from the browser, so it is used only as an opaque tag.
- **`team4c/app/api/chat/route.ts`:** every draft and clear part is tagged with
  `draftPartIdFor(lastUserMessage?.id)`, the last user message ID of that specific request. The
  answer text part keeps its own random ID.
- **`team4c/hooks/useChatStream.ts`:** `onData` accepts a draft only when all of these hold:
  1. its tag identifies the **current chat instance**. Drafts from a conversation the user has
     left, or from a chat abandoned by the stuck-stream watchdog, are refused whenever they
     arrive. Untagged or unrecognised tags are refused as well (fail closed).
  2. its tag is **not in the finished-request set**. `onFinish` adds each request's user message
     ID to this set for every outcome: completed, aborted or failed. A late draft therefore never
     reaches a newer request.
  3. it matches the draft identity the current request locked onto with its first accepted draft.
- **Retry:** `regenerate()` resends the last user message with the same ID, so `retry()` removes
  that ID from the finished set before resending. The retried request's drafts are then accepted.

**What the fix does not change.** `sendMessage` arguments, the request body, backend code
(including `app/api/canonical_query.py`) and the Team 4AB implementation are unchanged. The change
is confined to the Team 4C route and hook.

### 5.4 Old requests are not cancelled server-side on a switch

Switching conversations does **not** cancel a request that is already running. This is
intentional: the old request continues on the server, and its verified answer is still saved to
the conversation it was sent from (the route uses the `conversationId` captured when the message
was sent). The lifecycle fixes only stop that request's *browser-side* callbacks from changing the
conversation currently on screen.

### 5.5 Visible behaviour changes

- An aborted offline replay now stays queued.
- The app store's message list (an in-memory copy that is not saved to localStorage and is not
  read by the UI) now contains only the current conversation's results, and failures appear as
  separate error entries.
- Browser-side message IDs now look like `<chatId>::<uuid>`. Apart from the draft tag check in
  §5.3, no application code depends on their format.
- Draft parts are now tagged with the request's user message ID (§5.3). When that ID fails the
  safety check, drafts for that request stay hidden; the verified answer is unaffected.

### 5.6 Lifecycle and attribution tests

`tests/unit/useChatStream-requestAttribution.test.tsx`, first 10 tests (lifecycle fixes):

- **Completion status:** successful completion with citations; aborted completion; failed
  completion (error entry added, earlier answer untouched); network failure queued once; aborted
  offline replay stays queued.
- **Attribution:** conversation switch during generation; late callbacks that cannot overwrite the
  newer draft or result; an old request's network failure queued under its own conversation; an
  old request's error while both requests are in flight; two successive requests in different
  conversations.

No existing test was edited or removed for the lifecycle fixes.

Draft-attribution race (§5.3). The tests generate draft tags with each chat instance's own
`generateId`, exactly as the route would echo them:

- **Hook (`useChatStream-requestAttribution.test.tsx`, 11 further tests):**
  - an old request's first draft arriving after a conversation switch, with nothing sent in the
    new conversation;
  - an old draft arriving **before** the new request's first draft (refused; the new draft is
    shown);
  - an old draft arriving **after** the new request's first draft, plus an old clear part (both
    refused; the new draft is unchanged);
  - a tag from an older chat instance of the same conversation (watchdog reset);
  - untagged, random-UUID and other-chat tags (refused);
  - two successive requests in the same conversation: the first request's late draft cannot
    reach the second, and no draft text appears in the stored app state;
  - late drafts after completion, abort and error, both with and without a newer request;
  - retry: the reused user message ID is accepted again;
  - draft accumulation and clearing for the current request.
- **Route (`chat-api.test.ts`, 3 tests):** draft and clear parts carry the originating request's
  last user message ID, not the text-part ID; IDs with unsafe characters and over-long IDs fall back
  to a random UUID, and the verified answer is unaffected.
- **Helper (`draftStream.test.ts`, 6 tests):** `draftPartIdFor` keeps valid IDs and replaces
  non-string, empty, unsafe and over-long values with a random UUID.

**Existing inputs updated.** The protocol now rejects untagged draft IDs, so 10 existing Step 3
and lifecycle tests that delivered drafts with IDs such as `"stream-1"` had those **input IDs**
changed to realistic request-tagged IDs (`<chatId>::<request>`). This affected
`useChatStream-draft.test.tsx`, `ChatPanel.test.tsx` and `useChatStream-requestAttribution.test.tsx`.
All of their assertions were preserved.

## 6. Verified results

Latest run, after the draft-attribution fix (§5.3):

| Verification | Result |
|---|---|
| Focused tests across 15 files (hook, ChatPanel, network integration, chat API, client, offline queue, contract, draft helpers, app store, mock) | **307/307 passed** |
| Full frontend Vitest suite | **904/904 passed, 74 files** |
| TypeScript (`npx tsc --noEmit`) | Passed |
| ESLint on the 8 files changed by the attribution fix | Passed, no findings |

### Earlier runs

| Run | Result |
|---|---|
| Baseline, before Step 2 | 782 passed, 10 failed (mostly timeouts in unrelated component tests) |
| After Step 2, focused tests | 153/153 passed |
| After Step 3, focused set (12 files) | 250/250 passed |
| Full suite after Step 2 and after Step 3 | All passed except `tests/unit/mongodb.test.ts` |
| After the lifecycle fixes (§5.1–5.2) | Focused 79/79 and 187/187 passed; full suite 884/884 passed; TypeScript and ESLint on the two changed files passed |

**About the MongoDB test timeout.** That test has a deliberate 2000 ms limit. It timed out only
when the whole suite ran in parallel, and passed every time it was run alone. The two most recent
complete runs passed every test (884/884, then 904/904).

**About the ESLint warning.** In Step 3, ESLint reported one warning on `ChatPanel.tsx`: the React
Compiler notice for `useVirtualizer()`. The same warning appears on the untouched original Team 4C
`ChatPanel.tsx`, so it predates this work.

## 7. Limitations and open items

- **Not production-ready and not fully integrated.** Draft streaming is disabled by default and
  cannot work end to end until the backend sends draft events. That requires an agreed change to
  the shared `app/api/canonical_query.py`.
- **No backend draft-event implementation** exists. The `?draft=1` contract is a proposal.
- **No Team 4AB original implementation was changed.**
- **Not tested live.** All behaviour is verified with unit, route and component tests. Live
  browser checks are outstanding, in particular that Next.js fires `request.signal` when a real
  browser disconnects.
- **A retry reuses the same user message ID.** `regenerate()` resends the original user message,
  so a retry and its failed first attempt carry the same draft tag and cannot be told apart by it.
  In the installed AI SDK, a stream delivers nothing after it errors or aborts, so no late draft
  from the failed attempt can arrive during the retry.
- **Invalid or unusual message IDs hide drafts.** If a user message ID fails the route's safety
  check, the route uses a random draft tag, which the hook refuses. Drafts for that request stay
  hidden; the verified answer continues normally.
- **The finished-request ID set grows** by one short string per request for as long as the hook
  stays mounted.
- **Errors without a matching `onFinish`.** If `onError` fires while requests from more than one
  chat are in flight and no `onFinish` follows, a fallback attributes the error to the current
  chat. The SDK always calls `onFinish` once a request has started.
- **Old requests keep running server-side** after a conversation switch and save their results to
  their own conversations (§5.4).
- **The backend may keep generating after a cancel.** Cancelling the upstream fetch closes the
  HTTP connection; how quickly the backend stops generation depends on the backend.
- **The development mock ignores the abort signal.** The route's `signal.aborted` check still
  prevents saving.

## 8. Files changed (Team 4C only)

"Attribution" refers to the draft-attribution fix in §5.3.

| File | Step | Changes |
|---|---|---|
| `team4c/services/teamB/streamEvents.ts` (new) | 2, 3 | Event validation, protocol error, abort detection, draft flag |
| `team4c/services/teamB/client.ts` | 2, 3 | Signal passed to `fetch()`, reader cleanup, line validation, `?draft=1` behind the flag |
| `team4c/app/api/chat/route.ts` | 2, 3, attribution | Signal passed through, abort handling, unknown-event skipping, upstream closing, draft forwarding; draft and clear parts tagged with the request's last user message ID |
| `team4c/types/teamB.ts` | 2, 3 | `TeamBStreamControl`, `TeamBStreamDraft` |
| `team4c/lib/draftStream.ts` (new) | 3, attribution | Draft-channel constants and helpers; `draftPartIdFor()` |
| `team4c/hooks/useChatStream.ts` | 3, lifecycle, attribution | Draft state; completion status; request records and attribution; draft acceptance by request tag and finished-request set; retry handling |
| `team4c/components/chat/ChatPanel.tsx` | 3 | Draft display and label |
| `team4c/services/teamB/mock.ts` | 3 | Drafts in the mock when the flag is on |
| `team4c/tests/unit/teamB-client-stream.test.ts` | 2, 3 | Client parsing, cancellation, draft and flag tests |
| `team4c/tests/unit/chat-api.test.ts` | 2, 3, attribution | Route cancellation, compatibility and draft tests; draft-part ID tests |
| `team4c/tests/unit/offlineQueue.test.ts` | 2 | `AbortError` is not a network error |
| `team4c/tests/unit/teamB-mock.test.ts` | 3 | Mock event order with the flag off and on |
| `team4c/tests/component/ChatPanel.test.tsx` | 3, attribution | Draft display tests; draft input IDs updated to request tags |
| `team4c/tests/unit/useChatStream-draft.test.tsx` (new) | 3, attribution | Hook draft-state tests; draft input IDs updated to request tags |
| `team4c/tests/unit/draftStream.test.ts` (new) | 3, attribution | Helper tests, including `draftPartIdFor` |
| `team4c/tests/unit/useChatStream-requestAttribution.test.tsx` (new) | lifecycle, attribution | Lifecycle tests; draft-attribution race tests; draft input IDs updated to request tags |

`team4c/tsconfig.tsbuildinfo` (a gitignored TypeScript cache) was rewritten by the type-check runs.
None of this work was staged, committed or pushed.
