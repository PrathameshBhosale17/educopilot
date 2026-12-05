# Task 16 — Sidebar History Pagination and Accessibility Improvements (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Summary

**Pagination.** The conversation sidebar now has a **Load older conversations** control. It reuses the
list API's existing cursor pagination, so there is **no API, database or shared-contract change**.

- Pages are appended in the existing order (`updatedAt` desc, `_id` desc).
- Each conversation appears once.
- Loading is guarded against duplicate requests.
- Failures can be retried, and the selected conversation and its draft are unaffected.

**Accessibility.**

- Rename and Delete are now always visible: no hover needed, so they work on touch and with keyboard.
- They are labelled, focusable siblings of the selection button.
- Keyboard focus moves to the first newly loaded conversation.
- The list announces its count and busy state.

## 2. Initial investigation findings

| Area | Finding |
|---|---|
| Why only 30 conversations | `ConversationSidebar` used `useQuery` for `GET /api/workspaces/[id]/conversations` with no cursor, and **ignored the `nextCursor` the API already returns**. The route's default page size is 30 (`DEFAULT_PAGE_SIZE`, max 50). **Root cause: the client never requested page 2.** |
| Backend pagination | **Already implemented** (`app/api/workspaces/[id]/conversations/route.ts`): cursor `"<updatedAt ISO>_<_id>"`; query `{workspaceId, $or: [{updatedAt: {$lt}}, {updatedAt: =, _id: {$lt}}]}`; sort `{updatedAt: -1, _id: -1}`; fetches `limit + 1` to detect a next page. It is tested in `m5-conversations-route.test.ts`. |
| Cursor vs page-based | Cursor-based is what exists. It is stable under inserts (offset paging would shift and duplicate rows), and the `_id` tie-breaker makes it deterministic. **Reused unchanged.** |
| Sorting policy | `updatedAt` desc (most recently active first): unchanged. Rename keeps `updatedAt` (Task 14, `timestamps: false`), so renaming never reorders. |
| Ownership / isolation | Every page runs `assertOwnership(workspaceId, userId)` first, and the query is always `{workspaceId, …}`. A cursor carries no authority (tested: a valid cursor used by another user returns 404). |
| React Query cache | Key `["conversations", workspaceId]`. It is invalidated by rename, delete and `useChatStream` (after each reply), and the sidebar refetches when the active conversation changes. No other component reads this cache. `useActiveConversation` fetches `?limit=1` directly. |
| Rename / delete | Rename used `setQueryData` on the single-page shape, then invalidated. Delete invalidated, and cleared the active conversation if it was the one deleted (Task 15 also deletes its draft). |
| Active selection | `chat.activeConversationId` lives in the store, independent of the list's data. Pagination cannot change it. |
| Accessibility (before) | Row actions were `opacity-0`, shown on hover or focus (Task 14 added the focus reveal), so **touch users could not see them**. Targets were 24 px. There was no pagination control or busy state. The row is a real `<button>`, and actions are siblings (not nested), which was already correct. |
| Shared contracts | The list API is called only by Team 4C code. Nothing in it changes. |

## 3. Pagination design

- **`useInfiniteQuery`, same key** (`["conversations", workspaceId]`).
  - `initialPageParam: null`, so the first request is byte-identical to before (no cursor, server
    default of 30).
  - `getNextPageParam` returns `nextCursor`.
  - Existing invalidations keep working, and on invalidation React Query re-fetches **every loaded
    page in order with fresh cursors**.
- **Load more:** `fetchNextPage({cancelRefetch: false})`. The button is disabled while a page is
  loading, and the handler returns early if a request is already in flight, so rapid clicks or Enter
  presses produce one request.
- **Loading state:** the button shows a spinner and "Loading older conversations…", with `disabled` and
  `aria-busy`. The list region also gets `aria-busy`.
- **End of history:** when `nextCursor` is `null` the button is not rendered.
- **Failure:**
  - The loaded list stays.
  - An inline `role="alert"` message, "Couldn't load older conversations.", appears with a **Try
    again** button.
  - The whole-panel "Couldn't load history" state now shows only when nothing at all has loaded.
    `useInfiniteQuery` marks the query as errored after a failed page, so this needed handling.
- **Rename and delete with several pages loaded:** `setQueryData` updates the matching item in
  **every** loaded page (rename changes the title, delete removes the item), so the change is visible
  at once. The cache is then invalidated to re-sync.
- **Active conversation:** never touched by pagination. Selecting a row from an older page uses the
  same store action as before.

### Sorting and duplicate prevention

1. **Server:** a strict `(updatedAt, _id)` ordering with an `$or` boundary. Equal timestamps are ordered
   by `_id`, so the boundary inside a tie neither repeats nor skips rows. A route test pages the real
   handler through 75 conversations, including 70 with one identical timestamp and groups of 7 ties
   across page boundaries, and checks the result equals a single full sort.
2. **Client:** `flattenConversationPages` keeps only the first, newest occurrence of each ID. This
   covers a conversation that moves between page requests (it received a message), and the route's
   pre-existing behaviour of answering a malformed cursor with page 1.

## 4. Accessibility improvements

| Requirement | Implementation |
|---|---|
| Actions without hover | Rename and Delete are always visible (`text-muted-foreground`, darkening on hover; Delete turns red on hover). `opacity-0` / `group-hover` were removed. |
| Accessible names | "Rename <title>", "Delete <title>" (plus `title` tooltips). The pagination button has a text label. Existing collapse, expand and New chat labels are unchanged. |
| Focus indicators | Rows: `focus-visible:ring-2 ring-ring ring-offset-1`, the design system's ring token, as for `Button`. Actions and Load more use the `Button` focus ring. |
| Tab / Shift+Tab | DOM order is row → Rename → Delete → next row → … → Load older conversations (tested both ways). After Load more, focus moves to the first new row, so focus is never lost when the button disappears at the end. |
| Enter / Space | All controls are native `<button>`s, so both keys activate them (tested on rows and actions). |
| Escape | Radix `Dialog` (rename) and `AlertDialog` (delete) behaviour is unchanged (tested). |
| Actions don't select the row | They are sibling buttons, and the handlers still call `stopPropagation` (tested by click, Enter, Space and touch). |
| Contrast / labels | Existing tokens only (`muted-foreground`, `foreground`, `destructive`). The title and time text are unchanged. |
| Mobile | Actions are visible and usable by tap. Targets grew from 24 to 28 px (WCAG 2.2 AA minimum is 24 px). The existing narrow-viewport auto-collapse and show/hide toggle are unchanged. |
| Semantics | `ul > li` per conversation: one selection button (`aria-current` on the active one) plus a separate action group. The region has a polite `role="status"` line, e.g. "60 conversations shown; older conversations can be loaded." |

No new UI framework: everything uses the existing `Button`, Radix dialogs, lucide icons and Tailwind
tokens.

## 5. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `components/shared/ConversationSidebar.tsx` | `useInfiniteQuery` pagination, exported `flattenConversationPages`, Load more / loading / error / retry UI, focus after load, rename and delete across pages, always-visible accessible actions, row focus ring, status line |
| `tests/unit/conversation-list-pagination.test.ts` | **new**, 7 tests (real route, in-memory store evaluating the cursor query) |
| `tests/component/ConversationSidebar-pagination.test.tsx` | **new**, 18 tests (pagination, accessibility, compatibility) |
| `tests/component/ConversationSidebar-rename.test.tsx` | one Task 14 test updated: it asserted the hover/focus reveal classes, and now asserts the actions are visible without hover and keep a focus ring |

No API route, model, index, environment or Team 4AB file changed.

## 6. Tests and results

### Coverage

- **Pagination:** first page of 30 and the unchanged first URL; next page with the server cursor and
  stable order; 75 conversations (30 + 30 + 15); no duplicates (UI and `flattenConversationPages`
  unit); identical timestamps (route: 70 equal and groups of 7; UI: 45 equal); end of history (button
  gone, status text); failure with Try again; rapid clicks plus Enter send one request; loading
  indicator and `aria-busy`; active conversation stays selected and its draft is unchanged; selecting
  from an older page; exactly 30 means no next page; workspace scoping of every page; a cursor can't
  bypass ownership.
- **Accessibility:** actions visible without hover, with names, not nested, with focus rings; Tab and
  Shift+Tab order including Load more; Enter and Space on rows and actions; action keys don't select
  the row; Escape closes the rename and delete dialogs; touch tap at 375 px opens Rename without
  selecting; focus moves to the first new row.
- **Compatibility:** renaming an item on page 2 updates its title at once; deleting an item on page 2
  removes it, keeps 60 items after re-sync, clears that conversation's draft only (Task 15); switching
  workspace shows only that workspace's history and no stale pages.

**Mutation checks** (file restored afterwards):

- `getNextPageParam` returning nothing: **13 tests failed**.
- Removing the duplicate filter: **1 test failed** (the duplicates test).

### Exact results (run from `team4c/`)

| Step | Result |
|---|---|
| 1. Focused pagination tests (`conversation-list-pagination` 7 + `ConversationSidebar-pagination` 18) | **25 / 25 passed** |
| 2–5. Sidebar, rename/delete, drafts and related: `ConversationSidebar` 24, `ConversationSidebar-rename` 18, `ConversationSidebar-drafts` 4, `conversation-rename-route` 36, `conversation-delete-route` 11, `composerDrafts` 27, `useComposerDraft` 20, `ChatPanel-drafts` 11, `ChatPanel` 55, `m5-conversations-route` 23, `conversation-messages-route` 13, `useActiveConversation` 9, 8× `useChatStream-*` 76, `workspace-dashboard-shell` 20 | **all passed** (347 tests) |
| 6. `npx vitest run` (full suite) | **102 files, 1349 / 1349 passed** (after the final fixes below) |
| 7. `npx tsc --noEmit` | **exit 0** |
| 8. `npx eslint` on the 4 changed/new files | **exit 0, no problems** |

**Two issues found during verification and fixed before the final run:**

- **tsc (exit 2):** a type cast in the new route test needed `as unknown as`.
- **ESLint `react-hooks/set-state-in-effect`:** the focus-after-load effect called `setState`. It now
  uses a ref and never calls `setState` in an effect.

Not run, as instructed: Playwright E2E and the demo launcher.

### File integrity

Checked with a byte-level scan of every file changed in Task 16, plus `lib/validation.ts`,
`lib/composerDrafts.ts` and `hooks/useComposerDraft.ts`. All are **valid UTF-8**, with **0 control
characters, 0 bidi characters, 0 NUL bytes and no BOM**.

- **`lib/validation.ts`** (Task 14) was not modified in Task 16. It is valid text, and its
  `DISALLOWED_TITLE_CHARACTERS` regex is stored as escape sequences
  (`/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/`), as corrected during Task 14.
- **Line endings** are mixed (CRLF in some new files, LF in others), matching the repository's existing
  mix, for example `workspace-files.tsx` (CRLF) and `ChatPanel.tsx` (LF). Nothing was converted.

## 7. Compatibility verification

| Feature | Evidence |
|---|---|
| Conversation selection | Existing sidebar suite, plus selecting from page 2 |
| New conversation creation | Existing New chat tests (store flow unchanged); `useActiveConversation` suite |
| Rename (Task 14) | Rename suites pass; renaming on page 2 updates immediately |
| Delete, and deleting the active conversation | Existing delete suite (active conversation cleared → existing adopt-or-create flow); page-2 delete removes the item and re-syncs |
| Drafts (Task 15) and draft deletion | Draft suites pass; page-2 delete clears only that draft; loading pages leaves the active draft intact |
| History restoration, streaming, Stop | `useChatStream-*` (restoration, stop, draft, etc.) and `ChatPanel` suites pass; `useChatStream`'s invalidation still targets the same key |
| Workspace switching and isolation | Workspace-switch UI test; route test confirms every page is scoped and ownership-checked |

## 8. Remaining limitations

1. **Activity-based order.** The list is ordered by most recent activity. If another conversation gets
   a message between two page requests, it can move above the cursor. It is then missing from the
   older page until the next invalidation, which every reply triggers. Duplicates are filtered either
   way. This is inherent to the existing `updatedAt` sort, which was deliberately left unchanged.
2. **Refetch cost.** An invalidation re-fetches every loaded page sequentially (one request per page).
   That's fine for typical histories, but a user who loaded many pages pays N requests per refresh.
3. **Malformed cursor.** The route still answers a malformed cursor with page 1 (pre-existing, kept for
   contract stability, and covered by a test). The client only sends server-issued cursors and filters
   duplicates.
4. **Mobile layout.** The open sidebar keeps its fixed 224 px width on narrow screens (pre-existing),
   while the narrow-viewport auto-collapse remains. A slide-over or overlay layout would be a separate
   design change.
5. **Pre-existing, documented only:** the sidebar's header comment still says "clicking a row does
   nothing (Step 6)", which has been stale since Step 6 implemented selection.

## 9. Deployment considerations

- **None required:** no index, migration or environment change.
- **Optional:** the list query is `{workspaceId}` sorted by `{updatedAt: -1, _id: -1}`, and only
  `workspaceId_1` exists. For workspaces with very large histories, a compound index
  `{workspaceId: 1, updatedAt: -1, _id: -1}` would avoid an in-memory sort. It was not added here
  because it would change `REQUIRED_INDEXES` and need a deployment step.

## 10. Confirmations

- **No live database writes:** all tests use in-memory stores and mocked `fetch`.
- **No environment or backup changes:** `.env`, secrets and the verified backup were not touched.
- **No Git operations:** the tracked-file `git status` is unchanged from the session start, and the
  stash list is empty.
- **No Team 4AB modifications:** only `team4c/` files changed, plus this report.
- **No completed work repeated:** Tasks 14 and 15 logic (rename API and dialog, draft storage) was
  reused as-is. The only change to earlier work is the one Task 14 test assertion, superseded by the
  always-visible actions.
