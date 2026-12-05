# Task 14 — Rename Conversations (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Summary

Users can now rename their own conversations from the sidebar.

- **UI:** each row has a **Rename** action that opens an accessible dialog with **Save** and **Cancel**.
- **API:** the server validates the title and checks ownership before saving it to MongoDB.
- **Sidebar:** updates as soon as the save succeeds.
- **What doesn't change:** the conversation's ID, messages, citations, RAG session, source scope and
  timestamps, including `updatedAt`, so the sidebar order stays the same.
- **Manual titles stay put:** automatic first-message titling can no longer overwrite a renamed
  conversation.

The feature needed no Team 4AB change and no shared-contract change.

## 2. Initial findings (Phase 1, read-only)

| Question | Finding |
|---|---|
| Title field? | **Yes.** `Conversation.title` (`team4c/models/Conversation.ts`) is a required, trimmed string. Its doc comment already says it "is user-editable — Phase 3 only stores the field". |
| Rename API? | **None.** `app/api/conversations/[id]/route.ts` had only `DELETE`. `PATCH .../[id]/scope` writes source scope only. The create route (`POST /api/workspaces/[id]/conversations`) accepts a title only at creation. |
| ID / ownership validation | `lib/conversationAuth.ts` → `assertConversationOwnership(conversationId, workspaceId, userId)`. It checks workspace ownership first (`assertOwnership`), then ObjectId validity, existence, and that the conversation belongs to that workspace. All failures raise `OwnershipError`, which the routes turn into the same `404 Not found.` `DELETE` takes `workspaceId` as a query parameter. |
| Sidebar updates | `components/shared/ConversationSidebar.tsx` uses React Query with key `["conversations", workspaceId]`. Delete calls `invalidateQueries`, and `useChatStream` invalidates the same key when a reply finishes. Row actions (Delete) were `opacity-0 group-hover:opacity-100`, which made them invisible to keyboard users. |
| Auto-title overwrite risk | **Yes, in one case.** `app/api/chat/route.ts` atomically replaces the title only when it equals the literal `"New conversation"`. Any other manual title was already safe, but a user who renamed a conversation to exactly "New conversation" would have had it overwritten by the next message. |
| Delete / history | Delete removes the messages, then the conversation, then the Team 4B session (best effort). History restoration (`GET /api/conversations/[id]/messages`) reads messages by `conversationId`, and citations are stored on messages. Neither depends on the title. |
| Contracts to preserve | The list response `{id, title, createdAt, updatedAt, hasMessages}` and create response `{id, workspaceId, title}` are unchanged. The Team 4B wire contract (`/v1/query`) carries no title. A title is never sent to Team 4AB. |

**Root cause of the missing feature:** the schema stored a user-editable title, but no write endpoint
and no UI control existed. The original build plan deferred it ("Phase 3 only stores the field"), and it
was never completed. The automatic-title guard was written before manual renaming existed, so it had no
way to tell a manual "New conversation" from the default one.

## 3. Design

### 3.1 API — `PATCH /api/conversations/[id]?workspaceId=…` (new, additive)

- **Body:** exactly `{"title": string}`. Any other key, a non-object or array body, or malformed JSON
  gets `400 {"error":"Invalid request."}`. This prevents mass assignment.
- **Validation** (`validateConversationTitle`, shared by the server and the dialog), all answering 400
  with a specific message:
  - non-string → "Conversation title is required."
  - empty or whitespace-only after trimming → "Conversation title can't be empty."
  - more than **100** characters → "Conversation title must be 100 characters or fewer." Characters are
    counted as code points, like the existing name limit, so an emoji counts once. The limit also fits
    the automatic titles (60 characters + "…"), so an existing title can always be saved unchanged.
  - control characters (including newlines and tabs) or bidirectional override/isolate characters →
    "Conversation title contains characters that aren't allowed."
- **Other errors:**
  - `401` when signed out.
  - `400 "workspaceId is required."`, the same as `DELETE`.
  - `404 Not found.` for an unknown, malformed or foreign conversation ID, a wrong workspace, or a
    conversation deleted mid-request.
  - `500` with the fixed message "Couldn't rename this conversation. Please try again." The driver's
    error text is never returned, and only the error class name is logged.
- **The write:**
  `findOneAndUpdate({_id, workspaceId}, {$set: {title, titleSetManually: true}}, {returnDocument: "after", timestamps: false, runValidators: true})`.
  It is scoped to the workspace even after the ownership check, never upserts, and leaves `updatedAt`
  alone.
- **Response 200:** `{id, title, createdAt, updatedAt}`.

### 3.2 Database

- New optional field `Conversation.titleSetManually: Boolean`. It has no default and no migration;
  absent means "not manual". It needs no index.
- The auto-title filter is now
  `{_id, title: "New conversation", titleSetManually: {$ne: true}}`. MongoDB still evaluates it
  atomically at write time, so a rename that lands first always wins, and an auto-title that lands first
  is simply replaced by the rename.

### 3.3 Sidebar UI

- **Rename action:** a pencil button per row, labelled "Rename <title>", placed before Delete. Both row
  actions now also appear on keyboard focus (`focus-visible` / `group-focus-within`), not only on hover.
  Clicking Rename does not select the conversation.
- **Dialog:**
  - Titled "Rename conversation". The labelled input "Conversation title" is pre-filled, focused, and
    its text is selected.
  - **Save** submits, as does Enter. **Cancel**, Escape and clicking outside close without a request.
  - Errors appear inline (`role="alert"`, with `aria-invalid` and `aria-describedby` on the input). The
    user's edit is kept so they can retry.
- **Not optimistic:** the list keeps the old title until the server confirms, so a failure leaves nothing
  to roll back. On success the cached list entry is updated in place, so the change shows immediately,
  then the list is invalidated to re-sync. A success toast appears.
- **Duplicate-submit guard:** a ref blocks a second request even before React has re-rendered the
  disabled button. While saving, Save shows "Saving…" and is disabled, and Cancel and Escape do nothing.
  An unchanged title closes the dialog without a request.
- **Error messages** for 404, server-validation 400, 5xx or non-JSON responses, and network failures are
  all fixed, readable text.

## 4. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `models/Conversation.ts` | `titleSetManually` field |
| `lib/validation.ts` | `MAX_CONVERSATION_TITLE_LENGTH`, `validateConversationTitle()` |
| `app/api/conversations/[id]/route.ts` | new `PATCH` handler (`DELETE` unchanged) |
| `app/api/chat/route.ts` | auto-title filter adds `titleSetManually: {$ne: true}` (one line) |
| `components/shared/ConversationSidebar.tsx` | Rename action and dialog, focus-revealed row actions, wider right padding for two icons |
| `tests/unit/conversation-rename-route.test.ts` | **new**, 36 tests |
| `tests/component/ConversationSidebar-rename.test.tsx` | **new**, 18 tests |
| `tests/unit/chat-api.test.ts` | Stage 6 filter assertion updated; +1 test for manual-title protection |

## 5. Ownership and security

- Ownership is enforced on the server by the existing `assertConversationOwnership`, reused as-is. It
  runs before any read of the conversation for writing, and the update filter repeats `workspaceId`.
- Tests confirm that each of these answers the identical `404 Not found.` and leaves the record
  unmodified:
  - another user's conversation in their own workspace;
  - another user's conversation addressed through the attacker's own workspace;
  - the owner's conversation from workspace B addressed through workspace A;
  - nonexistent, malformed and foreign IDs.
- Validation runs before the database is touched. An operator object (`{"$ne": null}`) is rejected as a
  non-string. Protected fields cannot be set: any extra key is refused, and the server builds `$set`
  itself.
- No database error text reaches the client or the log. A test injects a driver error naming a host and
  collection and asserts neither appears.

## 6. Tests and results

All tests are isolated. The models are in-memory mocks; no MongoDB connection was opened and no record
was written to the real database. The route suite reads the same in-memory store back through the **real**
list route and the **real** history-restore route.

### Coverage

| Required case | Where |
|---|---|
| Successful rename | route: "renames (trimmed)…"; UI: "saves: sends only {title}…" |
| Persistence after refresh / history restoration | route: "the sidebar list (fresh GET…)", "history restoration returns the same messages and citations…"; UI: "persists across a remount" |
| Empty / whitespace-only | route `it.each` validation; UI `it.each` inline rejection |
| Maximum length | route: "exactly the maximum length…" (100, plus 100 emoji), "too long (max + 1)"; UI: too long |
| Invalid input | number, null, object or operator, array, missing, newline, control character, bidi override; extra fields; array, string or null bodies; malformed JSON |
| Non-existent conversation | route: nonexistent and malformed ID → 404; deleted mid-request → 404; UI 404 message |
| Another user's conversation | route: two cross-user cases → 404, unmodified |
| Workspace isolation | route: "workspace B cannot be renamed through workspace A"; foreign workspaceId |
| Database failure | route: 500 with fixed text, no leak; UI: 500, 502 non-JSON, network failure keep the old title |
| Cancel does not save | UI: Cancel button and Escape |
| Sidebar updates after saving | UI: immediate title change, unchanged order, new accessible name |
| Keyboard / accessibility | UI: Tab order (row → Rename → Delete), Enter opens, focus in input, Enter saves; alert role, aria-invalid, aria-describedby; actions revealed on focus |
| Duplicate requests | UI: disabled "Saving…", repeated click, Enter and Escape → exactly 1 PATCH; unchanged title → 0 requests |
| Auto-title doesn't overwrite a manual title | chat-api: "Task 14 — never overwrites a MANUAL title…" (also shows an un-renamed default still gets titled) |
| Timestamps / ID / scope / messages preserved | route: "preserves the conversation id, ragSessionId, source scope and timestamps", "never touches messages" |

**Mutation check:** I temporarily removed `titleSetManually: {$ne: true}` from the chat route. Both
the Stage 6 filter test and the new manual-title test failed (2 failures), confirming they depend on
the guard. The file was then restored.

### Exact results (run from `team4c/`)

| Command | Result |
|---|---|
| Focused: `conversation-rename-route` (36), `ConversationSidebar-rename` (18) | **54 / 54 passed** |
| Related: `ConversationSidebar` 24, `chat-api` 115, `conversation-delete-route` 11, `conversation-messages-route` 13, `m5-conversations-route` 23, `scope-route` 13, `restoreSession` 10, `models` 26, `material-validation` 44 | **all passed** (333 total, including the focused 54) |
| Streaming and history: 8 `useChatStream-*` suites, `draftStream`, `teamB-client-stream` (plus the rename UI suite in the same run) | **11 files, 145 / 145 passed** |
| `npx vitest run` (full suite) | **96 files, 1262 / 1262 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint <every changed file>` | **exit 0, no problems** (one warning in the new test file was fixed) |

Not run, as instructed: Playwright E2E and the demo launcher.

## 7. Compatibility

- **History restoration:** messages are read by `conversationId`, which never changes. The test shows the
  restored payload, including citations, is identical before and after a rename.
- **Citations:** they are stored on messages, and messages are never written by this path.
- **Streaming and the RAG session:** `ragSessionId` and `sourceScopeDocumentIds` are untouched, and the
  Team 4B query contract has no title. All streaming suites pass.
- **Sidebar order:** `updatedAt` is not bumped, so renaming does not move a conversation. Its displayed
  time is unchanged.
- **Automatic titling:** unchanged for conversations that were never renamed (tested).
- **Create, delete and list APIs:** unchanged, and their suites pass.

## 8. Remaining limitations

1. The **create** endpoint still accepts any caller-supplied title without the new length and character
   rules. The UI never sends one, so this is pre-existing and out of scope here. Applying
   `validateConversationTitle` there is a small follow-up.
2. Titles that are already stored but would fail the new rules, such as a very long title from the create
   endpoint, still display. Saving them requires a valid title.
3. Renaming does not refresh another open tab's sidebar until that tab refetches. This is the same
   behaviour as delete.
4. No browser (Playwright) verification was done, as instructed.

## 9. Confirmations

- **No Git operations** (no stage, commit, push, stash, reset, clean or branch switch). The tracked-file
  `git status` matches the snapshot from the start of the session.
- **No live database writes:** tests use in-memory mocks only, and no script or app server was started.
- **No environment changes:** `.env`, secrets and the verified backup were not touched.
- **No Team 4AB modifications:** nothing outside `team4c/` was edited apart from this report.
