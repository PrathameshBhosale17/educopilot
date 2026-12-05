# Task 15 — Per-Conversation Draft Persistence (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Summary

The AI Tutor's message input now keeps a separate unsent draft for each conversation.

- **Separation:** drafts survive switching conversations, New chat and page reloads, and never appear in
  another conversation, workspace or user.
- **Clearing:** sending clears only that conversation's draft, deleting a conversation removes its draft,
  and logout removes all drafts.
- **Storage:** browser-local only (`localStorage`), with no backend, API or database change.

**Naming.** The codebase already uses "draft" for the *streaming* draft answer
(`useChatStream().draft`, `lib/draftStream.ts`). This feature is therefore called **composer draft**
in code, so the two are never confused.

## 2. Investigation findings (Phase 1, read-only)

| Question | Finding |
|---|---|
| Where does the input text live? | `components/chat/ChatPanel.tsx` local state, `const [input, setInput] = useState("")`. Submit calls `submitMessage(input); setInput("")`. There was no draft mechanism. |
| Does changing conversation unmount or reset it? | **No.** `ChatPanel` stays mounted (`workspace-dashboard-shell.tsx`), and switching only changes `chat.activeConversationId` in the store. **Before this task, the text in the input followed the user into whichever conversation they opened next**, including a New chat. |
| How are conversation IDs assigned? | Only by the server. `useActiveConversation` adopts the most recent empty conversation or POSTs a new one. New chat → `clearActiveConversation()` → the ID is `null` until the server returns one. The input is **disabled until a conversation ID exists and its history is seeded** (`canSend = !isStreaming && historyReady`), so in practice a new conversation already has its permanent ID before anything can be typed. |
| User and workspace identity on the client | `useAppStore().session.userId` (set by `useWorkspaceInit` from `useSession()`; it holds no token, by design) and the `workspaceId` prop. |
| Browser storage already used? | Yes: zustand `persist` writes `localStorage["app-store"]` (workspace, UI layout, video position). `OfflineQueue` deliberately does **not** persist. Logout runs `useAppStore.logout()` from `logout-menu-item.tsx`. |
| Deletion, rename, workspace switch | Delete (`ConversationSidebar`) clears the active conversation when it was the one deleted. Rename (Task 14) only changes the title. On a workspace switch, `useActiveConversation` returns `null` until a conversation for the new workspace is established. |
| Session expiry | There is no client-side hook. An expired session is redirected to login without `logout()` running, so drafts cannot be relied on to be cleared at that moment (see §4, "retainOnlyUser"). |

**Root cause:** one shared, in-memory input state served every conversation.

## 3. Design

### 3.1 Storage choice and rationale

`localStorage` is the mechanism the app already uses, and it survives a reload, which `sessionStorage`
only does per tab. IndexedDB would add asynchronous complexity for a few kilobytes of text. Drafts are
user data, so the privacy controls in §4 apply.

### 3.2 Key structure and value

```
educopilot.composerDraft.v1.<userId>.<workspaceId>.<conversationId>
value: {"v":1,"text":"…","updatedAt":<epoch ms>}
```

- **One key per conversation.** A write never rewrites a shared blob, so two conversations can never
  overwrite each other, and deletion is a single `removeItem`.
- **Safe segments only.** Every ID segment must match `^[A-Za-z0-9_-]{1,64}$` (ObjectIds in practice).
  Otherwise nothing is persisted, so a key cannot be forged into another user's or workspace's namespace.
- **Versioned.** `v1` is in the key and `v` in the value. A future format bumps `KEY_VERSION`, and older
  keys are pruned as foreign.
- **No sensitive data.** No token, session or authentication data is stored: only the IDs in the key and
  the text.

### 3.3 Lifecycle and limits (`team4c/lib/composerDrafts.ts`)

| Event | Effect |
|---|---|
| Typing | Debounced write (**400 ms**): one `setItem` per pause, not per keystroke. The key is captured when the write is scheduled, so a later conversation switch can never redirect it. |
| Switching conversation, unmount, `pagehide`, tab hidden | The pending write is flushed immediately **to its own key**, so no draft is lost on navigation. |
| Clearing the input manually | Written immediately; the key is removed. |
| Send | `clearDraft`: removes this conversation's stored and pending draft only. |
| Delete conversation (successful) | `deleteConversationDraft`: removes the draft and **tombstones** the key for the page's lifetime, so a late write from a still-mounted input cannot bring it back. Conversation IDs are never reused. A failed delete keeps the draft. |
| Logout (`useAppStore.logout()`) | `clearAllComposerDrafts`: cancels pending writes and removes every composer draft, including the memory fallback. |
| First use by a signed-in user on a page | `retainOnlyUser`: removes **every other user's** drafts and older-version keys from this browser, then prunes this user's expired drafts and drafts beyond the cap. |
| Limits | **20,000 characters** per persisted draft (longer text is kept in memory only, never truncated); **100 drafts** per user (oldest evicted); **30-day** expiry. |
| Quota exceeded | Evict this user's oldest drafts down to 50, retry once, and otherwise fall back to memory. |
| Storage unavailable or throwing, malformed values | Never throws. Malformed, expired or oversized values are discarded. A draft that cannot be written is kept in an **in-page memory fallback**, so per-conversation drafts still work until a reload. |

### 3.4 The hook (`team4c/hooks/useComposerDraft.ts`)

- **Slot.** A draft's slot is `(userId, workspaceId, conversationId)`. When the slot changes, the new
  slot's draft is read **during that same render** (React's "adjust state on prop change" pattern), so
  the previous conversation's text is never rendered under the new one, not even for one render.
- **Freshness.** `readDraft` prefers a not-yet-written pending value over storage, so returning quickly
  to a conversation shows its newest text, not stale storage.
- **Carry-over.** Text typed before the slot is fully known moves to the new slot only when it provably
  belongs there:
  1. the user ID becomes known for the **same** conversation in the **same** workspace (session still
     loading); or
  2. a **new conversation** (no ID yet, same user and workspace) receives its permanent ID. The text is
     saved under that ID.

  It never moves to another conversation, workspace or user. A sign-out or user change empties the input
  at once.

### 3.5 Integration points

- **`ChatPanel`:** `input` and `setInput` now come from `useComposerDraft(userId, workspaceId,
  conversationId)`. Submit calls `clearAfterSend()`. Nothing else in the panel changed: streaming, Stop,
  suggestions, offline queue and restoration are untouched.
- **`ConversationSidebar`:** after a **successful** delete, calls
  `deleteConversationDraft({userId, workspaceId}, id)`.
- **`appStore.logout()`:** calls `clearAllComposerDrafts()` before resetting state, which keeps the
  store's existing "logout clears all persisted state" guarantee in one place.

## 4. User and workspace isolation

- **Scoping:** keys are scoped by user and workspace, and reads only ever use the current user's and
  workspace's key.
- **Workspace switch:** the slot changes, and the other workspace's drafts are never read. This holds even
  for an identical conversation-ID string, because the workspace segment differs.
- **Different users on one browser:**
  - Logout removes every draft.
  - If a session expired without logout, the next user's first use removes the previous user's drafts
    (`retainOnlyUser`).
  - A user change while mounted empties the input at once, and nothing carries over.
- **Unknown user:** when no user ID is known yet, nothing is persisted; the input works in memory only.

## 5. New conversation handling

Normally the server assigns the permanent ID before the input is enabled, so a new conversation's draft
is keyed by its real ID from the first keystroke.

- **New chat:** clicking New chat empties the input. The previous conversation's draft is saved under that
  conversation's own key.
- **Typing before the ID exists:** the hook handles this (tested) by carrying the text to the permanent
  ID and saving it there.
- **No reload during creation:** this pre-ID text is not persisted. It has no key yet and cannot be typed
  in the current UI.

## 6. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `lib/composerDrafts.ts` | **new**: storage, keys, debounce and flush, tombstones, limits, user retention, logout clearing, memory fallback |
| `hooks/useComposerDraft.ts` | **new**: per-slot draft state for the input |
| `components/chat/ChatPanel.tsx` | input state from `useComposerDraft`; `clearAfterSend()` on submit |
| `components/shared/ConversationSidebar.tsx` | delete → `deleteConversationDraft` (after success only) |
| `store/appStore.ts` | `logout()` → `clearAllComposerDrafts()` |
| `tests/unit/composerDrafts.test.ts` | **new**, 27 tests |
| `tests/unit/useComposerDraft.test.tsx` | **new**, 20 tests |
| `tests/component/ChatPanel-drafts.test.tsx` | **new**, 11 tests (real ChatPanel and useChatStream) |
| `tests/component/ConversationSidebar-drafts.test.tsx` | **new**, 4 tests |

No existing test was modified. There are no backend, API, database or Team 4AB changes.

## 7. Tests and results

All tests use jsdom's `localStorage`, cleared before each test, plus mocked storage failures and mocked
`fetch` and AI SDK. No server and no database were used.

### Coverage (the 15 required cases)

| # | Case | Test(s) |
|---|---|---|
| 1, 2 | Draft kept after switching; each conversation restores its own | ChatPanel "keeps each conversation's draft across switches…"; hook "separate drafts per conversation", "never rendered under the new one…" |
| 3, 4 | New-conversation draft survives creation and is saved under the permanent ID | hook "text typed for a new conversation before its id exists…"; ChatPanel "New chat shows an empty input…" (the draft is stored under the new ID) |
| 5, 6 | Sending clears only the current draft; others intact; the sent text never returns | ChatPanel "sending clears only this conversation's draft…"; hook "sending clears only…" |
| 7 | Manual clear removes the saved draft | ChatPanel and hook "manually clearing…" |
| 8 | Delete removes the draft (and it cannot reappear) | sidebar "deleting a conversation removes its draft…", "cannot reappear through a late write", "a FAILED delete keeps…"; hook "deleted while its draft is still pending…"; module tombstone tests |
| 9 | Workspace isolation | ChatPanel and hook "switching workspace never shows…"; hook "pending text never carries into another workspace" |
| 10 | User switch and logout | ChatPanel "logout clears drafts; the next user…"; hook "signing out hides…", "direct user switch…", "after logout… cannot re-save"; module `retainOnlyUser`; store "logout() removes every composer draft" |
| 11 | Malformed storage | module (7 malformed shapes, expired); hook; ChatPanel "malformed stored data does not crash" |
| 12 | Storage unavailable or quota exceeded | module (blocked storage, throwing get/set/remove, quota → evict and retry, quota persisting → memory fallback); hook "storage unavailable"; ChatPanel "quota exceeded does not crash; sending still works" |
| 13 | Streaming and Stop unaffected | ChatPanel "streaming and Stop Generation are unaffected…", plus all 8 existing `useChatStream-*` suites and `ChatPanel.test.tsx` unchanged and passing |
| 14 | History, rename and delete intact | existing `ConversationSidebar`, `ConversationSidebar-rename`, `conversation-delete-route`, `conversation-rename-route`, `useChatStream-restoration` suites pass |
| 15 | Rapid typing and switching never restore stale text | hook "rapid typing while rapidly switching…" (5 rounds, under the debounce window), "a debounced write scheduled for A lands on A…" |

Also covered: drafts survive a remount (reload); `pagehide` flushes; one write per debounce window;
the 20,000-character limit and 100-draft cap; no auth fields in stored values; nothing persisted without
a user.

### Mutation checks (files restored afterwards)

- **No per-conversation switching** (the hook keeps the text on a slot change): **14 tests failed**
  across the ChatPanel and hook suites.
- **Logout and delete without draft clearing:** **4 tests failed** (sidebar delete ×2, store logout,
  ChatPanel logout).

### Exact results (run from `team4c/`)

| Command | Result |
|---|---|
| Focused: `composerDrafts` 27, `useComposerDraft` 20, `ChatPanel-drafts` 11, `ConversationSidebar-drafts` 4 | **62 / 62 passed** |
| Related: `ChatPanel`, `ConversationSidebar`, `ConversationSidebar-rename`, 8× `useChatStream-*`, `draftStream`, `appStore`, `logout-menu-item`, `useActiveConversation`, `conversation-delete-route`, `conversation-rename-route`, `workspace-dashboard-shell`, `offlineQueue` | **19 files, 308 / 308 passed** |
| `npx vitest run` (full suite) | **100 files, 1324 / 1324 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint <all 9 changed/new files>` | **exit 0**, 0 errors, 1 warning. The warning is pre-existing: `react-hooks/incompatible-library` on `useVirtualizer` in `ChatPanel.tsx`, the same warning previously reported at line 104 and now at line 108 after the insertion. |

Not run, as instructed: Playwright E2E and the demo launcher.

## 8. Known limitations and recovery behaviour

1. **Two tabs, same conversation:** last write wins. There is no live cross-tab sync through `storage`
   events; the other tab sees the draft after it switches or reloads.
2. **Expired session without logout:** the previous user's drafts remain in this browser's storage until
   the next user signs in here, which purges them, or until they expire after 30 days. They are never
   shown to anyone else.
3. **Text typed before a conversation ID exists** is held in memory only until the ID arrives. The current
   UI disables the input during that window, so this cannot happen today.
4. **Storage full or blocked:** drafts fall back to memory and are lost on reload, while the chat works
   normally. Separately, zustand's own `persist` for `app-store` (pre-existing, not changed here) does not
   catch quota errors itself; the draft quota test therefore fails only draft-key writes.
5. **Recovery:** malformed or foreign-version values are discarded on read or by retention, never
   restored. Deleting a draft key by hand only loses that draft.

## 9. Confirmations

- **No live database writes:** client-side only; tests use jsdom storage and mocks.
- **No environment or backup changes:** `.env`, secrets and the verified backup were not touched.
- **No Git operations:** the tracked-file `git status` is unchanged from the session start, and the
  stash list is empty.
- **No Team 4AB modifications:** only `team4c/` files changed, plus this report.
