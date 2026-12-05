# Task 17 — Expired Session Handling and Authentication Recovery (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Summary

The app now detects an expired or revoked session from any protected API call, or from Auth.js's
session state once that is confirmed, and runs **one** recovery flow:

1. stop any streaming answer;
2. clear session, workspace, conversation and chat state, composer drafts (Task 15 mechanism) and the
   React Query cache;
3. sign out through Auth.js, which runs the existing revocation event;
4. send the user to `/login` with a "Your session has expired" notice and a **validated** return path.

Ordinary errors (400/403/404/409/429/5xx), the backend-service 401, network failures and intentional
logout never trigger it.

**Not changed:** session lifetime, JWT strategy, Auth.js configuration and server-side revocation are
untouched.

## 2. Initial investigation findings

| Question | Finding |
|---|---|
| How expiry is represented | Auth.js JWT session (`lib/auth.ts`, default 30-day `maxAge`, unchanged). An expired JWT, or one whose `sid` was revoked on logout (`lib/authCallbacks.ts` `jwt()` returns `null`; `lib/sessionRevocation.ts`), makes `auth()` return `null`. |
| 401 or redirect? | **Pages:** `proxy.ts` redirected `/dashboard` and `/workspace/*` to a bare `/login`, with no return path and no hint. **APIs:** every protected route answers `401 {"error":"Unauthorized."}` before any DB or backend work. This is verified for all 17 handlers by a new contract test. |
| Consistent across routes? | Yes, with **one important exception:** `/api/chat` also answers **401 `{"error":"Query service authentication failed."}`** when the *backend's service JWT* is rejected (Team 4B). That is a configuration problem, not a user session expiry. Treating every 401 as "logged out" would wrongly sign users out. |
| Stuck after expiry? | **Yes.** No client code reacted to 401. `useActiveConversation` logged the failure and left `conversationId` null, so the input stayed disabled forever. The sidebar showed "Couldn't load history". File polling and history failed silently. Only a full page navigation (proxy) recovered. |
| Repeated redirects from several 401s? | Not possible before, since nothing redirected. A naive fix would have produced one redirect per failing request. |
| Can a failed request clear valid state? | Nothing cleared state on API errors. But `useWorkspaceInit` calls `clearSession()` whenever `useSession()` reports `unauthenticated`. **next-auth also reports `unauthenticated` when its own session fetch merely fails** (`next-auth/lib/client.js fetchData` returns `null` on any error, including offline). Pre-existing and tested (§9). |
| Logout | `logout-menu-item.tsx`: `useAppStore.logout()` (clears session, workspace, chat and uploads, plus Task 15 drafts), then `signOut({redirect:false})` → revocation event → `router.push`. The React Query cache was **not** cleared. |
| Expiry vs logout | Logout is user-initiated, cleans up client-side and revokes server-side. Expiry had no client handling at all. |
| Login | Always went to `/dashboard`. There was no callback URL handling to preserve, and no expiry message. |
| Streaming | The AI SDK resolves `globalThis.fetch` per request (`node_modules/ai/dist/index.js`, `this.fetch ?? globalThis.fetch`), so a fetch observer also sees chat requests. `useChat().stop()` aborts the request (Task 12). |
| Drafts (Task 15) | Scoped by user. Cleared by `logout()`. The next user's first use purges other users' drafts (`retainOnlyUser`). |

**Root cause:** the client had no handling for the session-expired API contract. Only page
navigations were protected, so an expiry during use left the app in a half-working, stuck state, with
no explanation and no way back except a manual reload.

## 3. Expiry detection design

### 3.1 The contract (`team4c/lib/sessionExpiry.ts`)

A response counts as a session expiry **only** if **all** of these hold:

- the request is **same-origin** and the path starts with `/api/`;
- it is **not** an Auth.js endpoint (`/api/auth/…`, which includes login and signup) or a public one
  (`/api/health`, `/api/network-check`);
- the status is **401**;
- the JSON body is exactly `{"error":"Unauthorized."}`.

Everything else is ignored:

- 400/403/404/409/429/5xx;
- the backend-token 401 (different body);
- non-JSON 401s;
- aborted requests and network failures (fetch rejects; the observer re-throws unchanged).

### 3.2 Two signals, one flow

1. **Fetch observer** (`installSessionExpiryFetchObserver`). It wraps `window.fetch` once, and only
   while the protected layout is mounted (`SessionExpiryWatcher` in `app/(dashboard)/layout.tsx`).
   The caller always receives the original `Response`. Only a protected 401 is inspected, through a
   `clone()`, so the caller can still read its body. It covers component fetches, React Query, the AI
   SDK chat transport and background polling.
2. **Auth.js "unauthenticated"** (SessionProvider re-checks on window focus). Because next-auth also
   reports this when its request merely failed, the watcher calls **`confirmSessionExpired()`**:
   - one `GET /api/workspaces` probe;
   - recovery runs only if the probe answers the contract;
   - offline, 5xx, 403 or 200 mean nothing happens.

### 3.3 Loop and race protection

- **Single-flight:** the `recoveryStarted` flag means any number of simultaneous 401s produce one
  sign-out and one redirect.
- **Intentional logout:** `markIntentionalLogout()` is called first in the logout handler, so the
  logout's own 401s and its "unauthenticated" state are ignored. If the logout fails,
  `clearIntentionalLogout()` restores expiry handling.
- **No loop from public pages:** the watcher lives only in the protected layout, so `/login` and
  `/signup` are never observed. The callback URL can never point at `/login`.

## 4. State cleanup and cache isolation

The recovery calls `clearSignedOutClientState()`:

- `useAppStore.getState().logout()`: session, workspace, active conversation and its workspace, chat
  messages, `isStreaming`, offline queue, video and uploads, the persisted `app-store` copy, **and all
  composer drafts through Task 15's `clearAllComposerDrafts()`**, the same lifecycle as an explicit
  logout;
- `clearClientQueryCache()`: the registered `QueryClient` (`query-provider.tsx`) is cleared.

The flow then **does a full-page navigation** (`window.location.assign`), so every in-memory structure of
the old session (hooks, refs, caches) is discarded.

**Other places the cache is cleared:**

- **Explicit logout** (it wasn't before).
- **A successful sign-in**, so a new session always starts empty.
- **Arriving at `/login?reason=session-expired`**, which also covers a reload with an expired cookie,
  where no client code of the old session ran. **Only after `probeSessionEnded()` confirms** that a
  protected API answers the session contract. The URL parameter alone never clears anything (corrected
  in the final verification, §12).

**Never touched:**

- **Server data:** recovery makes no API request (tested). Conversations, messages and files remain.
- **Browser storage:** unrelated keys stay. Draft clearing is limited to this browser's composer-draft
  keys, the same as logout. Only one Auth.js user can be signed in per browser, so no other
  authenticated user's data exists to remove.
- **Temporary failures:** a network error or ordinary API error clears nothing (tested).

## 5. Redirect and login recovery

- **Client-detected expiry:** goes to `/login?reason=session-expired&callbackUrl=<current path>`, after
  `signOut({redirect:false})`.
  - The sign-out is best effort, with a 3-second timeout, and the redirect happens even if it fails.
  - It removes the stale cookie and runs the **existing** revocation event.
- **Page request with an invalid session (`proxy.ts`):**
  - The redirect now carries `callbackUrl` (path and query of the requested page).
  - It adds `reason=session-expired` **only when a session cookie is present but invalid**, meaning
    expired or revoked, as opposed to never having signed in. Only cookie *names* are inspected; values
    are never read or echoed (tested).
- **Login page** (`app/(auth)/login/page.tsx`):
  - Reads `searchParams` with React `use()`, as documented for client pages in the bundled Next 16 docs.
  - Shows `role="status"`: "Your session has expired. Please sign in again." There are no error details,
    cookies or tokens in the UI. A login error replaces the notice.
  - After a successful sign-in it clears the query cache, then goes to `afterLoginPath(callbackUrl)`.
- **Callback safety** (`lib/callbackUrl.ts`, shared by the proxy, login and recovery):
  - Accepted: only root-relative in-app paths matching `/dashboard…` or `/workspace/<id>…`, with the
    fragment dropped.
  - Rejected, falling back to `/dashboard`: absolute or protocol-relative URLs, `/\` tricks, backslashes,
    control characters or whitespace, `/login`, `/signup`, `/api/…`, `/`, look-alikes such as
    `/dashboardx`, traversal (`/workspace/../api/…` normalises to `/api` and is rejected), over 2,048
    characters, and non-strings.
- **New user after expiry:** the store, drafts (cleared, and in any case purged for other users by Task 15)
  and the query cache all start empty. Normal chat works, and a message is sent exactly once (tested).
- **No automatic re-send:** a failed message submission is never retried by this code (tested: one chat
  POST, no `sendMessage` or `regenerate` calls).

## 6. Streaming cancellation

`useChatStream` registers an `onSessionExpired` listener. While an answer is streaming, it calls the AI
SDK's `stop()`, the same abort the Stop button uses (Task 12). The abort reaches `app/api/chat/route.ts`
as `request.signal`, which already cancels the upstream stream and persists nothing.

- It is **not** routed through `stopGeneration()`, so no "Response stopped" notice appears for something
  the student didn't do.
- It is called once even when several expiry signals arrive, and not at all when idle (both tested).
- The full-page navigation that follows would abort any remaining request anyway.

## 7. Security considerations

- **Open redirect prevented:** strict allow-list for callback paths (§5), with tests for the common
  bypasses.
- **No leakage:** UI messages are fixed text. Cookie values are never read. The observer never logs
  response bodies.
- **Least surprise:** the backend-service 401 and all 403s, which are authorization failures, never log
  the user out, because these are not session problems.
- **Revocation preserved:** `lib/auth.ts`, `lib/authCallbacks.ts` and `lib/sessionRevocation.ts` are
  unchanged. The recovery's `signOut` goes through the same `events.signOut` revocation path, and the
  existing revocation suites pass (`auth-session-revocation`, `session-revocation-store`).
- **Server contract pinned:** `session-contract.test.ts` runs every protected handler without a session
  and asserts `401 {"error":"Unauthorized."}`, returned before the database or backend services are
  touched. A future route that deviates fails CI instead of silently escaping detection.

## 8. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `lib/sessionExpiry.ts` | **new**: contract, fetch observer, confirmation probe, single recovery flow, intentional-logout flag, query-client registry |
| `lib/callbackUrl.ts` | **new**: `safeCallbackPath`, `afterLoginPath`, `loginPath`, `hasSessionCookieName` (pure) |
| `components/shared/SessionExpiryWatcher.tsx` | **new**: installs the observer, confirms "unauthenticated" |
| `app/(dashboard)/layout.tsx` | mounts `<SessionExpiryWatcher />` (protected area only) |
| `components/shared/query-provider.tsx` | registers the `QueryClient` for clearing |
| `components/shared/logout-menu-item.tsx` | marks the logout as intentional, clears the query cache, unmarks on failure |
| `hooks/useChatStream.ts` | stops an in-flight answer on expiry (listener) |
| `proxy.ts` | redirect carries a safe `callbackUrl`; `reason=session-expired` when a stale session cookie is present |
| `app/(auth)/login/page.tsx` | expiry notice, safe callback navigation, cache clear on sign-in, local cleanup on `reason=session-expired` |
| Tests (**new**) | `tests/unit/sessionExpiry.test.ts` (45), `tests/unit/callbackUrl.test.ts` (30, includes `proxy.ts`), `tests/unit/session-contract.test.ts` (17), `tests/component/login-session-expired.test.tsx` (12), `tests/component/session-expiry-watcher.test.tsx` (8), `tests/component/ChatPanel-session-expiry.test.tsx` (4) |

No existing test was modified. There are no auth configuration, lifetime, model, environment, backend or
Team 4AB changes.

## 9. Tests and results

### Coverage (the required cases)

- **Detection:**
  - Protected 401 contract → recovery.
  - Several simultaneous 401s (sidebar, files, history, chat, `Request` object) → one recovery.
  - Each of these causes no logout: 403, 404, 409, 429, 500, 400 validation, the backend-token 401, a
    non-JSON 401, a login failure on `/api/auth/callback/credentials`, signup and public endpoints, a
    cross-origin request, a network failure (on both the observer and the probe).
- **Cleanup:**
  - Session, workspace, active conversation and streaming flag are cleared, drafts are removed and the
    query cache is emptied.
  - Unrelated storage is kept, and recovery makes no server request (so no deletions).
  - The existing revocation suites pass, and `signOut` is invoked once.
- **Races:**
  - Streaming is stopped exactly once, and idle expiry calls no stop.
  - Concurrent `handleSessionExpired` calls run once.
  - Intentional logout: its 401s and unauthenticated state cause no second redirect or sign-out, and its
    cache is cleared. A failed logout re-enables expiry handling.
  - Background 500 and 403 responses don't redirect.
  - A hanging or failing `signOut` still redirects, so the app can't get stuck.
  - Workspace data can't leak: the store and every cached workspace query are cleared, then the page is
    replaced.
- **Recovery:**
  - The login notice appears.
  - Safe callback paths are honoured, and an external URL, protocol-relative URL, `/login` or `/api`
    callback falls back to `/dashboard`.
  - Arriving at the expired-login page clears the old local state, while a normal visit doesn't.
  - The query cache is emptied on sign-in.
  - The new user sees an empty composer, and sending works exactly once.
  - The proxy adds a callback and `reason` only for a stale cookie, and never echoes cookie values.
  - A signed-in request passes through.

### Mutation checks (files restored afterwards)

| Mutation | Result |
|---|---|
| Any 401 counts (body check removed) | **3 failed** |
| No single-flight guard | **5 failed** |
| Intentional-logout flag ignored | **4 failed** |
| No stop-on-expiry listener in `useChatStream` | **1 failed** |

### Exact results (run from `team4c/`)

| Step | Result |
|---|---|
| 1. Focused (initial run): `sessionExpiry` 45, `callbackUrl` 30, `session-contract` 17, `login-session-expired` 12, `session-expiry-watcher` 8, `ChatPanel-session-expiry` 4 | **116 / 116 passed** (after the final verification: **132 / 132**, see §12) |
| 2. Session, logout and auth: `auth-session-revocation`, `session-revocation-store`, `logout-menu-item`, `credentials-authorize`, `auth-rate-limit`, `auth-csrf-retry`, `auth-pages-rate-limit`, `signup-route`, `appStore`, `useWorkspaceInit`, `phase2d-security`, `serviceJwt` | **12 files, 134 / 134 passed** |
| 3–6. API client and React Query, streaming and Stop, drafts, workspace isolation: 8× `useChatStream-*`, `ChatPanel`, `chat-api`, `teamB-client-stream`, `composerDrafts`, `useComposerDraft`, `ChatPanel-drafts`, 4× `ConversationSidebar*`, `ownership`, `workspaces-api`, `useActiveConversation`, `WorkspaceSwitcher` | **22 files, 432 / 432 passed** |
| 7. `npx vitest run` (full suite) | **108 files, 1465 / 1465 passed** (after the final verification: **108 files, 1481 / 1481**, see §12) |
| 8. `npx tsc --noEmit` | **exit 0** |
| 9. `npx eslint` on all 15 changed/new files | **exit 0, no problems** |

Not run, as instructed: Playwright E2E and the demo launcher.

**File integrity:** all changed and new files, plus `lib/validation.ts`, are valid UTF-8 with 0 control
characters, 0 bidi characters, 0 NUL bytes and no BOM. Line endings follow the repository's existing mix.

## 10. Remaining limitations

1. **`useWorkspaceInit` (pre-existing, tested contract, unchanged):** it clears the store's
   `session.userId` whenever next-auth reports `unauthenticated`, including a failed session fetch while
   offline. Effect: the composer briefly shows empty. The draft stays in storage and returns when the
   session is re-established. Nothing is deleted, and no logout or redirect happens, because
   `confirmSessionExpired` blocks that. Changing it would alter an existing, tested behaviour, so it is
   only documented here.
2. **Expiry while idle with no focus change:** detected by the next protected request, or when the window
   regains focus. There is no timer-based polling, deliberately, to avoid extra load.
3. **Reload with an expired cookie:** handled server-side by the proxy, so no client code of the old
   session runs. The login page's `reason=session-expired` cleanup then clears local state. If the cookie
   was already removed (e.g. by the browser), the proxy can't tell expiry from never signing in, and the
   plain login page appears.
4. **The full-page navigation is intentional:** it guarantees no in-memory state survives. The cost is a
   page load instead of a client-side transition.
5. **Session lifetime** stays Auth.js's 30-day default. No requirement called for changing it.
6. **The "Log out failed" path** (pre-existing) has already cleared the local store before `signOut`
   fails. That behaviour is unchanged; the only change is that expiry handling re-arms.

## 11. Confirmations

- **No live database writes:** all tests use mocks and jsdom. No server or script was started.
- **No environment or backup changes:** `.env`, secrets and the verified backup were not touched.
- **No Git operations:** the tracked-file `git status` is unchanged from the session start, and the
  stash list is empty.
- **No Team 4AB modifications:** only `team4c/` files changed, plus this report.
- **No unnecessary changes to session lifetime or authentication architecture:** `lib/auth.ts`,
  `lib/authCallbacks.ts` and `lib/sessionRevocation.ts` are unmodified. JWT strategy, `maxAge`, providers
  and the revocation flow are as before. Tasks 1–16 work was reused (Task 15 draft clearing via
  `logout()`, Task 12 stop), not reimplemented.

## 12. Final source verification and corrections

The final source files were re-read directly, not the earlier summary or test output. Every check below
is against the code as it now stands.

### 12.1 Issue 1: `components/shared/SessionExpiryWatcher.tsx` (verified correct, no change needed)

- **Imports:** only `confirmSessionExpired` and `installSessionExpiryFetchObserver`.
- **On `status === "unauthenticated"`:** it calls `void confirmSessionExpired()` (line 27).
  `handleSessionExpired` is **not imported or called** anywhere outside `lib/sessionExpiry.ts`
  (repository-wide grep).
- **`confirmSessionExpired()`:** returns early during recovery or an intentional logout. Otherwise it runs
  one `GET /api/workspaces` probe (`probeSessionEnded()`) and calls `handleSessionExpired()` only on the
  exact `401 {"error":"Unauthorized."}`.
- **Probe results that never recover:** 200, 403, 500, a backend-token 401, a non-JSON 401 or a network
  error.
- **Genuine expiry from API calls:** still handled by the fetch observer.

**New regression tests** in `session-expiry-watcher.test.tsx`:

- `unauthenticated` with a probe answering 200, 403, 500, a backend-token 401 or a non-JSON 401: exactly
  one probe, no `signOut`, no redirect, session intact.
- A confirmed expiry starts recovery **once**, even when `unauthenticated` is reported again.

**Proof:** I changed the watcher to call `handleSessionExpired()` directly, and **6 tests failed**. The
file was then restored byte-identical (`cmp`).

### 12.2 Issue 2: `proxy.ts` (verified correct, no change needed)

- There is exactly **one** `NextResponse.redirect` in the file, built from
  `loginPath({sessionExpired, callbackPath})`. No earlier unconditional `redirect(loginUrl)` exists; the
  old `loginUrl` variable no longer exists anywhere in `team4c/`.
- `sessionExpired` comes from `hasSessionCookieName(req.cookies.getAll().map(c => c.name))`, so only
  cookie names are read. Signed-in requests return `NextResponse.next()`. There is no `middleware.ts` that
  could shadow it.

**New regression tests** in `callbackUrl.test.ts`, covering 5 cases (with and without a query string;
session cookie plain or chunked; unrelated Auth.js cookies only). Each asserts:

- the exact `/login?…callbackUrl=…` target, with `reason=session-expired` only when a session-cookie
  name is present;
- the same origin;
- a non-empty query, so never a bare `/login`;
- no cookie value in the redirect.

**Proof:** I inserted an earlier unconditional bare redirect, and **8 tests failed**. The file was then
restored byte-identical.

### 12.3 Defect found and corrected: the login page cleared local state from a URL parameter alone

**Found while checking "network failures never clear valid user state or drafts".**
`app/(auth)/login/page.tsx` called `clearSignedOutClientState()` whenever `?reason=session-expired` was
present, and that clears the store, composer drafts and the query cache. Because `reason` is just a URL
parameter, two things could wipe a valid user's local drafts and state:

- a crafted or stale link to `/login?reason=session-expired` opened by a user who is **still signed in**;
- the same link opened while **offline**.

**Correction:**

- `lib/sessionExpiry.ts` now exports **`probeSessionEnded()`**: true only when a protected API answers
  the session contract right now.
- `confirmSessionExpired()` is refactored to use it. Its behaviour is unchanged and its tests are
  unchanged.
- The login page runs the cleanup **only when `probeSessionEnded()` resolves true**, with a cancellation
  guard on unmount.
- The notice is still shown, and a normal visit to `/login` (no `reason`) makes no probe.

**New and updated tests** in `login-session-expired.test.tsx`:

- **Confirmed expiry (probe 401 contract):** state, drafts and cache are cleared.
- **Probe 200 (still signed in), network failure, 500, 403, backend-token 401:** nothing is cleared. The
  drafts, store session and workspace, and query cache are all intact, and the notice still shows.
- **Normal visit:** no probe.

**Proof:** I restored the old behaviour (clear on `reason` alone), and **5 tests failed**. The file was
then restored.

### 12.4 Additional checks (verified in source and by tests)

| Check | Result |
|---|---|
| Single-flight (`lib/sessionExpiry.ts`) | `recoveryStarted` is set **synchronously before any `await`** in `handleSessionExpired`. The observer and `confirmSessionExpired` also check it first. Covered by the concurrent-call, 5-simultaneous-401 and repeated-`unauthenticated` tests. |
| Intentional logout can't trigger recovery | `markIntentionalLogout()` runs before `logout()` and `signOut()`. It is checked in `handleSessionExpired`, `confirmSessionExpired` (no probe is even sent) and the observer. It is reset only if the logout fails. Covered by watcher and module tests. |
| Network failures never clear state or drafts | Observer: a rejected fetch is re-thrown untouched. Probe: `catch` returns false. Login page: now probe-gated (§12.3). Tested in all three places. |
| Backend-service 401 doesn't sign out | The body check requires `{"error":"Unauthorized."}`. Tested in the observer, the probe, the watcher and the login page. |
| Streaming cancelled without re-sending | `useChatStream` listener → `useChat().stop()` once while streaming, never `sendMessage` or `regenerate`. Tested (`ChatPanel-session-expiry`). |
| Open redirect protection | `safeCallbackPath` allow-list (`/dashboard…`, `/workspace/<id>…`) is unchanged. 18 rejection cases plus login-page fallbacks are tested. |
| Unreachable code / duplicates / malformed text | All 15 Task 17 files: valid UTF-8, 0 control, bidi or NUL characters, no BOM, **no duplicate top-level declarations**, no leftover mutation markers. `proxy.ts` has a single redirect, and the watcher has a single expiry call path. Remaining Task 17 edits (`logout-menu-item.tsx`, `query-provider.tsx`, dashboard `layout.tsx`, `useChatStream.ts`) were re-read: no unintended edits. |

### 12.5 Results after the final verification (run from `team4c/`)

| Step | Result |
|---|---|
| Focused: `sessionExpiry` 45, `callbackUrl` 35 (includes `proxy.ts`), `session-contract` 17, `login-session-expired` 17, `session-expiry-watcher` 14, `ChatPanel-session-expiry` 4 | **132 / 132 passed** |
| Session and logout regression: `auth-session-revocation`, `session-revocation-store`, `logout-menu-item`, `credentials-authorize`, `auth-rate-limit`, `auth-csrf-retry`, `auth-pages-rate-limit`, `signup-route`, `appStore`, `useWorkspaceInit` | **10 files, 117 / 117 passed** |
| Streaming and drafts: 8× `useChatStream-*`, `ChatPanel`, `chat-api`, `composerDrafts`, `useComposerDraft`, `ChatPanel-drafts`, `ConversationSidebar-drafts` | **14 files, 308 / 308 passed** |
| `npx vitest run` (full suite) | **108 files, 1481 / 1481 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on all 15 Task 17 files (including the 3 touched in this verification) | **exit 0, no problems** |

**Files changed in this verification:**

- `lib/sessionExpiry.ts`: `probeSessionEnded()` added; `confirmSessionExpired()` delegates to it.
- `app/(auth)/login/page.tsx`: probe-gated cleanup.
- Tests: `tests/component/login-session-expired.test.tsx` (+5 cases, 1 updated),
  `tests/component/session-expiry-watcher.test.tsx` (+6), `tests/unit/callbackUrl.test.ts` (+5).

`SessionExpiryWatcher.tsx` and `proxy.ts` were verified and **not** changed.

**Confirmations (unchanged):**

- No live database writes, and no `.env`, secret or backup changes.
- No Git operations: the tracked-file `git status` is unchanged and the stash list is empty.
- No Team 4AB modifications.
- No change to session lifetime, JWT architecture or server-side revocation: `lib/auth.ts`,
  `lib/authCallbacks.ts` and `lib/sessionRevocation.ts` are untouched.
- Playwright and the demo launcher were not run.
