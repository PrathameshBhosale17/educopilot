# Task 14 — Final Acceptance Review: Rename Conversations (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

**Recommendation: ACCEPT Task 14,** with the two small defects found in this review fixed (§4).

## 1. Source files inspected (actual current code, after Tasks 15–18)

- `lib/validation.ts`: `validateConversationTitle`, `MAX_CONVERSATION_TITLE_LENGTH`.
- `lib/conversationAuth.ts`: `assertConversationOwnership`.
- `models/Conversation.ts`: `titleSetManually`.
- `app/api/conversations/[id]/route.ts`: `PATCH` (rename) and `DELETE`.
- `app/api/chat/route.ts`: automatic first-message title.
- `app/api/workspaces/[id]/conversations/route.ts`: create and list.
- `components/shared/ConversationSidebar.tsx`: rename dialog, Task 16 pagination, Task 15 draft
  deletion.
- Tests: `tests/unit/conversation-rename-route.test.ts`, `tests/component/ConversationSidebar-rename.test.tsx`,
  the manual-title tests in `tests/unit/chat-api.test.ts`, and the Task 16 `ConversationSidebar-pagination` /
  Task 15 draft suites.

## 2. Backend findings (verified in source, not from test names)

| # | Requirement | Finding |
|---|---|---|
| 1–2 | Only the owner can rename; no other user or workspace | `PATCH` calls `assertConversationOwnership(conversationId, workspaceId, userId)` **before** any write. That checks workspace ownership, then that the conversation exists **in that workspace**. The write is also scoped: `findOneAndUpdate({ _id: conversationId, workspaceId }, …)`. These are two independent layers. |
| 3 | Invalid, malformed or nonexistent IDs are handled safely | A malformed ID fails `Types.ObjectId.isValid`, and a nonexistent ID gets `findById → null`; both give the same `404 Not found.` No upsert happens, so a conversation deleted between the check and the write also gets 404. A missing `workspaceId` gives 400. |
| 4 | Only the exact title field is accepted | The body must be a non-array object whose **only** key is `title`; anything else gives `400 Invalid request.`. A JSON `"__proto__"` key is an own key and is rejected too. `$set` is built server-side: `{ title, titleSetManually: true }`. |
| 5–8 | Empty, whitespace, >100 characters, control/bidi, trimming | `validateConversationTitle`: non-string → required; `trim()`; empty → "can't be empty"; more than 100 **code points** → too long; control characters (C0/C1, so newlines and tabs) and bidi overrides/isolates (U+202A–U+202E, U+2066–U+2069) → not allowed. The trimmed value is what's stored, and the schema also has `trim: true`. **Gaps found and fixed:** §4.1. |
| 9 | Messages, citations, ownership, RAG session and scope untouched | The only fields written are `title` and `titleSetManually`. No Message write happens. `workspaceId`, `ragSessionId` and `sourceScopeDocumentIds` can't be set (mass-assignment guard). |
| 10 | `updatedAt` unchanged | `findOneAndUpdate(…, { returnDocument: "after", timestamps: false, runValidators: true })`. |
| 11 | Auto-title doesn't overwrite a manual title | `app/api/chat/route.ts` uses `findOneAndUpdate({ _id, title: "New conversation", titleSetManually: { $ne: true } }, { $set: { title: generated } })`. A conversation renamed even to the literal text "New conversation" is protected. |
| 12 | Concurrent rename vs auto-title | Both are single atomic MongoDB updates. **Rename first:** the auto-title filter (`titleSetManually: {$ne: true}`) no longer matches, so nothing is written. **Auto-title first:** the rename then overwrites it and sets the flag. A manual title therefore always ends up final. |

Errors: a database failure gives `500` with a fixed message. The driver's text is never returned, and only
the error class name is logged.

## 3. Frontend findings

| Requirement | Finding (`ConversationSidebar.tsx`) |
|---|---|
| Rename action | A labelled `Rename <title>` button on each row, always visible (Task 16). `stopPropagation` keeps it from selecting the row. |
| Dialog with the current title | Pre-filled, `autoFocus`, text selected on focus. |
| Save / Cancel / Enter / Escape | The form submits on Save or Enter. Cancel and Escape go through Radix `onOpenChange` → `closeRename`. |
| Understandable errors | Shared validator. Inline `role="alert"` with `aria-invalid` and `aria-describedby`. Server 400/404/5xx, non-JSON and network failures each get a readable message, and the old title stays visible. |
| Double submission | `renameInFlightRef` plus the disabled "Saving…" button. Cancel and Escape do nothing while saving. An unchanged title sends no request. |
| Older pagination pages | `setQueryData` with `mapPages(...)` updates whichever loaded page holds the item, then invalidates (Task 16). |
| Drafts and selection preserved | Rename doesn't touch composer drafts (Task 15) or `activeConversationId`. |
| No accidental select or delete | Rename and Delete are separate sibling buttons; tested. |

## 4. Defects found in this review, and the fixes

### 4.1 Title validation gaps (both API and dialog, shared validator)

A probe of the actual validator showed these inputs were **accepted**:

| Input | Effect | Fix |
|---|---|---|
| Only zero-width or format characters (U+200B, U+2060, ZWJ, soft hyphen) or a lone combining mark | The title rendered **blank** in the sidebar (an effective bypass of "empty title rejected"), and the row buttons got an empty accessible name ("Rename "). | Requires at least one visible character: `VISIBLE_TITLE_CHARACTER = /[^\s\p{Cf}\p{M}]/u`. Otherwise "Conversation title can't be empty." |
| U+2028 / U+2029 (line/paragraph separator) inside a title | Renders as a line break, inconsistent with the existing newline rejection. | Added to `DISALLOWED_TITLE_CHARACTERS`. |
| Unpaired UTF-16 surrogate | Can't be stored as UTF-8; the driver silently replaces it, so the stored title differs from what was sent. | `LONE_SURROGATE` check → "contains characters that aren't allowed". |

Legitimate input is unaffected and tested:

- emoji ZWJ sequences (e.g. "👩‍💻 coding notes");
- combining accents ("e" + U+0301);
- other symbols ("½");
- trimming;
- the 100-code-point limit.

Bidi **marks** (U+200E/U+200F/U+061C) remain allowed. They aren't overrides or isolates, and Hebrew and
Arabic text legitimately uses them.

### 4.2 A raw invisible bidi character in a Task 14 test file

`tests/unit/conversation-rename-route.test.ts:262` contained a **literal U+202E (right-to-left
override)** inside the string for its "bidi override" case, rather than the escape sequence `‮`. The
test still worked, but invisible bidi controls in source are a "Trojan Source" hygiene risk: they can make
code display differently from what it is. It was replaced with the escape sequence. A scan of all
`team4c` app, lib, component, hook and test sources found **no other** raw control, bidi, zero-width or
surrogate characters.

(Root cause: some escape sequences were decoded into real characters by the tooling when the test was
written. All edits in this review were made with scripts that build every escape from `chr(92)`, and the
resulting files were byte-scanned.)

## 5. Known limitations: blocker assessment

| Limitation | Assessment |
|---|---|
| **The create endpoint** (`POST /api/workspaces/[id]/conversations`) accepts any non-empty title (`body.title.trim()`, no length or character rules). | **Not a Task 14 blocker.** It's outside the rename feature. It's owner-only (`assertOwnership`), so a caller can only affect their own workspace. The UI always sends `{}` and gets the default "New conversation". A title created this way is still subject to the rename rules when edited. Recommended follow-up, deliberately not done here to avoid scope expansion: apply `validateConversationTitle` when a title is supplied. |
| **Other browser tabs** don't receive a live title update. | **Not a blocker, and mostly mitigated.** The sidebar query has `staleTime: 10_000`, and the app's `QueryClient` keeps React Query's default `refetchOnWindowFocus: true`. Another tab therefore shows the new title as soon as it regains focus (once its data is over 10 s old). Only a tab that stays unfocused keeps the old title until then. Delete behaves the same way. |

## 6. Tests and exact results (run from `team4c/`)

### Added in this review

- `conversation-rename-route.test.ts` (+9): 8 new rejection cases (zero-width only, joiners only, soft
  hyphen only, lone combining mark, line separator, paragraph separator, unpaired high/low surrogate) and 1
  positive test (emoji ZWJ sequence, combining accent, "½" accepted and stored exactly).
- `ConversationSidebar-rename.test.tsx` (+2): the dialog rejects a zero-width-only title ("can't be empty",
  accessible alert, no request) and a title containing a line separator.

### Mutation checks (each file restored byte-identical, verified with `cmp`)

| Mutation | Failing tests |
|---|---|
| Invisible-only check removed | 5 |
| Lone-surrogate check removed | 2 |
| Separators removed from the disallowed set | 3 |
| Manual-title guard removed from the auto-title filter (`chat/route.ts`) | 2 |
| Ownership check (`assertConversationOwnership`) removed from `PATCH` | 2 |
| Workspace scope removed from the rename's update filter | 6 |
| `timestamps: false` removed (`updatedAt` would change) | 3 |
| Mass-assignment guard removed | 4 |

### Results

| Step | Result |
|---|---|
| Focused rename API (45) and rename component (20) | **65 / 65 passed** |
| Automatic-title preservation (`chat-api` title tests) | **11 / 11 passed** |
| Sidebar pagination, drafts and related: `ConversationSidebar`, `ConversationSidebar-pagination`, `ConversationSidebar-drafts`, `conversation-list-pagination`, `composerDrafts`, `useComposerDraft`, `ChatPanel-drafts`, `conversation-delete-route`, `conversation-messages-route`, `m5-conversations-route`, `material-validation`, `chat-api`, `session-contract` | **13 files, 334 / 334 passed** |
| `npx vitest run` (full suite) | **111 files, 1545 / 1545 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on all Task 14 files (`lib/validation.ts`, `models/Conversation.ts`, `app/api/chat/route.ts`, `app/api/conversations/[id]/route.ts`, `components/shared/ConversationSidebar.tsx`, both rename test files, `chat-api.test.ts`) | **exit 0, no problems** |

Playwright and the demo launcher were not run.

## 7. Files changed in this review

| File | Change |
|---|---|
| `team4c/lib/validation.ts` | Requires a visible character; U+2028/U+2029 disallowed; unpaired surrogates rejected. Comments explain each. |
| `team4c/tests/unit/conversation-rename-route.test.ts` | Raw U+202E replaced by the `‮` escape; +8 rejection cases, +1 acceptance test. |
| `team4c/tests/component/ConversationSidebar-rename.test.tsx` | +2 dialog validation cases. |

There were no changes to the rename route, model, chat route or sidebar component: they were verified
correct as they stand.

## 8. Confirmations

- **No Git operations:** no add, commit, push, stash, reset, clean, checkout or branch switch. The
  tracked-file `git status` is unchanged and the stash list is empty.
- **No backup, `.env`, credential or live database changes.** All tests use mocks.
- **No Team 4AB modifications.** All existing uncommitted and untracked work is preserved.
- **Tasks 15–18 were not repeated.** Task 19 was not started.
