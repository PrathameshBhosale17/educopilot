# Task 21 — Final Integrated Regression and Deployment Verification

Date: 2026-11-20 · Branch: `integration/4c-contract` (working tree, uncommitted) · Scope: Phases 1–12 of the Task 21 prompt.
No source file, test, `.env`, secret, backup, index or Team 4AB/4A file was changed by this task. Task 22 was not started.

---

## 1. Executive summary

No new Team 4C regression was found. Every failure seen in Task 21 was traced to a cause and classified (§7). They fall into four groups:

- outdated or desktop-only end-to-end (E2E) specs;
- answer-quality behaviour of the Team 4AB backend;
- one-off environment problems in the test harness;
- deployment configuration that sits outside the repository.

Four separate readiness statuses follow.

| # | Readiness question | Status |
|---|---|---|
| R1 | **Team 4C code / feature readiness** (Tasks 12–20 integrated, no regressions) | **READY** — 1635/1635 unit tests, `tsc` clean, the 30-step browser workflow passed 30/30 at 1440×900. At 390×844 every Team 4C step passed; the one failed step is the Team 4AB decline. |
| R2 | **Integrated system test readiness** (frontend + backend + database + LLM, real browser) | **PASS WITH DOCUMENTED EXCEPTIONS** — every remaining failure is classified in §7. None is a Team 4C defect. |
| R3 | **Local demo deployment readiness** (the user's launcher, single machine, loopback only) | **READY WITH CONDITIONS** — both build modes build and start, and the production fail-safes work. The out-of-repo launcher runs the backend in development mode and waits on a route that production mode removes (§6.2, D-1/D-2). |
| R4 | **Public production deployment readiness** | **NOT READY / UNVERIFIED** — rule 12 applies. TLS/reverse proxy, real secret management, a managed MongoDB with backups, the live-database index check, multi-instance storage and a production-mode backend launch were **not verified**. Team 4AB answer-quality issues (§7.3) are also open. |

---

## 2. Environment used (controlled, isolated)

The isolated stack ran next to the user's running demo (frontend 127.0.0.1:3000, backend 127.0.0.1:8001). **The demo was never stopped, restarted or contacted.** Its processes were confirmed alive at the end.

| Component | Isolated instance |
|---|---|
| MongoDB | Separate `mongod`, data folder in the session scratchpad, `127.0.0.1:27999`, database `educopilot_t21`. Shut down and discarded after testing. |
| Backend (Team 4AB code, unmodified) | `uvicorn app.main:app` on `127.0.0.1:8101` with **`ENVIRONMENT=production`**, `STORAGE_MODE=local`, embedded Qdrant and ingest folder in the scratchpad, Ollama `llama3:latest` + `all-minilm`, ephemeral ES256 JWKS. |
| Frontend (Team 4C) | `next start` from `team4c` (production build) on `127.0.0.1:3100`, `NODE_ENV=production`, mocks off. Uses an ephemeral `AUTH_SECRET` and ES256 private key generated for this task (never written to the repo, never printed). |
| Test-only overrides | Sign-up/login rate limits raised (`AUTH_SIGNUP_IP_LIMIT=500` and similar) after the default 10 sign-ups per hour correctly blocked the E2E suite (§7.4). `AUTH_URL` / `INGEST_ALLOWED_ORIGINS` = `http://localhost:3100` (§6.3). |
| Browser | Playwright Chromium (installed `chromium-1234`, no installs). Projects at **1440×900** and **390×844** (mobile, touch, DPR 3). |
| Data | Synthetic accounts only (`@example.test`; verified: 0 non-synthetic e-mails). The only documents used were the repository's synthetic fixture `tests/fixtures/sample-course-notes.pdf` and the public test video already used by the repo's specs (`youtu.be/wdaBwIv7Jso`). |
| Exposure | Behavioural check: every service, the demo included, answers on loopback only. Ports 3000/3100/8001/8101/27999 refuse connections on both LAN addresses. |

Durable evidence is kept beside this report in `artifacts/`:
- per-step workflow JSON for both viewports;
- the two scratch specs and the Playwright configs;
- the direct backend probe script.

Logs and traces stayed in the session scratchpad and are not durable.

---

## 3. Test results

### 3.1 Frontend (Phase 2)

| Check | Result |
|---|---|
| Vitest (`npx vitest run`) | **119 files, 1635 / 1635 passed**, about 43 s |
| TypeScript `tsc --noEmit --incremental false` | **exit 0** (read-only; no `tsbuildinfo` write) |
| ESLint (project-wide) | **12 problems (9 errors, 3 warnings), all pre-existing**, all in test files or unused-variable warnings: `no-explicit-any` in `tests/unit/m5-conversations-route.test.ts` (113, 131, 167) and `tests/unit/m5-ragSession.test.ts` (75, 95, 124 — two each); warnings in `services/teamA/client.ts:99`, `tests/unit/useSourceScope.test.tsx:49` and the ChatPanel `useVirtualizer` compiler warning. None was introduced by Tasks 12–20. |

### 3.2 Backend (Phase 3)

| Run | Result | Classification |
|---|---|---|
| 1st run from the repo root | 727 passed, **1 failed, 71 errors**, 4 skipped, 8 xfailed | **Environment.** All 71 errors (and the one failure, `test_production_ignores_attempt_to_reenable_workbench`) were `Storage folder data/qdrant is already accessed by another instance of Qdrant client`. The user's running demo backend holds the embedded-Qdrant lock on `data/qdrant`. |
| Rerun from an empty scratch working directory (relative `data/` paths resolve there; no repo files touched) | **798 passed, 0 failed, 0 errors, 5 skipped, 8 xfailed, 1 warning**, 32 s | Clean. The former failure passes. |

- **Skipped (5), all expected:**
  - 4 × `test_service_auth_interop.py` (needs `INTEROP_TOKENS_FILE` / `TEAM4C_JWKS_FILE`, supplied only by the P6 interop script);
  - 1 × `test_production_hardening.py:117` (a conditional skip for the allow-listed history route).
- **XFAIL (8), known Team 4AB defects:**
  - MD-1: Indic-script PDF extraction drops conjuncts (4 cases);
  - MD-2: the BM25 tokenizer splits Indic words (4 cases).

### 3.3 Cross-task regression, Tasks 12–20 (Phase 4)

Each task's own suites are inside the 1635 passing Vitest tests:
- `youtube-dedup`, `upload-dedup` (T13);
- `conversation-rename-route` (T14);
- `composerDrafts`, `useComposerDraft`, `useChatStream-draft`, `draftStream` (T15);
- `conversation-list-pagination`, `useChatStream-sidebarInvalidation` (T16);
- `sessionExpiry`, `session-contract`, `auth-session-revocation`, `session-revocation-store` (T17);
- `processing-recovery` (T18);
- `question-persistence`, `message-schema-task19`, `restoreSession` (T19);
- `task20-routes` and the T20 UI/transport tests (T20).

Each task's main behaviour was also exercised together in one real-browser session (§4). This found **no interaction regression** between tasks, for example:
- drafts (T15) survive a rename (T14) and a reload;
- stopped questions (T19) reload correctly inside a renamed, paginated (T16) conversation;
- session expiry (T17) returns to the right workspace.

### 3.4 Production build and smoke test (Phase 9)

| Check | Result |
|---|---|
| `npm run build` (= `next build`, Turbopack, the repo script) in `team4c` | **exit 0**, compiled in 4.7 s, 10/10 static pages |
| `npx next build --webpack` (the command the launcher uses) in `team4c` | **exit 0**, 37 s total |
| `next start` smoke (both builds) | `/api/health` 200 `{"status":"ok"}`, `/` 200, `/login` 200, `/signup` 200, `/dashboard` 307 to login, `/api/workspaces` 401; prints `[startup] production configuration validated` |
| **Fail-safe:** start with unsafe settings (short `AUTH_SECRET`, mocks on, missing URLs/key) | **Refused, exit 1.** Prints `refusing to start: unsafe production configuration` and lists each problem by setting name (no values). |
| Build in a copied folder with a junctioned `node_modules` | Fails (Turbopack: symlink outside the root; webpack: resolve error). **Environment only.** The real folder builds. |

Note: `team4c/.next` (git-ignored) now holds the webpack build from this task. It was already a build output, and nothing tracked changed.

---

## 4. End-to-end browser results (Phase 5)

### 4.1 30-step student workflow (scratch spec `artifacts/t21-student-workflow.spec.ts`)

| # | Step (task covered) | 1440×900 | 390×844 |
|---|---|---|---|
| 1 | Sign up student A | ✅ | ✅ |
| 2 | Dashboard greeting | ✅ | ✅ |
| 3 | Create workspace | ✅ | ✅ |
| 4 | Open workspace | ✅ | ✅ |
| 5 | Upload synthetic PDF, real ingestion to Ready | ✅ 4 s | ✅ 1 s |
| 6 | Identical PDF again is reused, one card (T8/T13) | ✅ | ✅ |
| 7 | Add YouTube URL to Ready (external network) | ✅ 43 s | ✅ 40 s |
| 8 | Same video, other URL form: "already in this workspace", one card (T13) | ✅ | ✅ |
| 9 | Ask: streamed answer | ✅ 24 s, 264 chars | ✅ 13 s, 78 chars |
| 10 | Answer has a source citation | ✅ 13 citation controls | ❌ **Team 4AB decline** (§7.3, AQ-2) |
| 11 | Follow-up in the same conversation | ✅ | ✅ |
| 12 | Composer draft kept per conversation (T15) | ✅ | ✅ |
| 13 | Rename conversation (T14) | ✅ | ✅ |
| 14 | 101-character title refused with a message (T14) | ✅ | ✅ |
| 15 | Reload: renamed conversation and both exchanges restored | ✅ | ✅ |
| 16 | 2001-character question: counter shown, Send disabled (T20 / PCA-10) | ✅ | ✅ |
| 17 | Stop a streaming answer: "Response stopped… saved", Ask again (T12/T19) | ✅ | ✅ |
| 18 | Reload: stopped question persists, shown as stopped, not answered (T19) | ✅ | ✅ |
| 19 | Ask again answers the **same** stored question; no duplicate question, no leftover "Incomplete" (T19) | ✅ | ✅ |
| 20 | Signed-in student at `/login` goes to the dashboard (T20 / PCA-17) | ✅ | ✅ |
| 21 | 35 conversations: "Load older" pagination finds the renamed one (T16) | ✅ | ✅ |
| 22 | Delete a conversation | ✅ | ✅ |
| 23 | Delete a material | ✅ | ✅ |
| 24 | Expired session (cookies cleared): protected route goes to `/login?callbackUrl=…` (T17) | ✅ | ✅ |
| 25 | Sign in again: returns to the original workspace (T17) | ✅ | ✅ |
| 26 | Log out; API then answers 401 | ✅ | ✅* |
| 27 | Sign up student B | ✅ | ✅ |
| 28 | B cannot open A's workspace page (not found) | ✅ | ✅ |
| 29 | B's API calls on A's workspace (GET, list conversations, list files, create, DELETE) | ✅ all 404 | ✅ all 404 |
| 30 | Delete workspace (cascade); it disappears and the API then returns 404 | ✅ | ✅* |
| | **Total** | **30 / 30** | **29 / 30 (every Team 4C step passed)** |

\* At 390×844 the user menu is inside the navigation drawer. The workflow spec clicked the desktop control, so steps 26 and 30 first failed in the spec (step 30 only because 26 left the student signed in). They passed when rerun through the drawer (`artifacts/t21-mobile-logout.spec.ts`): log out, API 401, sign in, delete the workspace from the dashboard UI, API 404.

Browser console during the passing desktop run: 3 × `401 (Unauthorized)`, expected from steps 24–26 after the session was cleared. No page errors. On mobile: 0 console errors.

**Harness history (stated honestly).**
1. The first workflow attempts failed because of my scratch spec (a 30-second wait on the synchronous YouTube dialog, a bubble selector that also counted citation rows) and an environment mismatch I introduced (§6.3).
2. One attempt ran 3.7 hours of wall-clock time against a 45-minute timeout, consistent with the machine suspending, so it was discarded.
3. One mobile attempt hung on a hidden control because no `actionTimeout` was set.

All four causes were fixed in the scratch spec or config, never in the product. The tables above come from the final clean runs.

### 4.2 Repository Playwright suite (`team4c/tests/e2e`, unmodified, run with a scratch config pointing at the isolated stack)

| Spec | 1440×900, 1st run | 1440×900, rerun | 390×844 | Classification |
|---|---|---|---|---|
| accessibility (axe, 5 pages) | ✅ 5/5 | — | ✅ 5/5 | No WCAG 2A/2AA violations detected |
| smoke | ✅ | — | ✅ | |
| workspace-isolation (2) | ✅ 2/2 | — | ✅ 2/2 | |
| source-isolation (PDF vs YouTube, scope) | ✅ | — | ✅ | |
| auth-workspace (2) | ❌❌ | ✅✅ | ❌❌ | 1st run: loopback `127.0.0.1` vs `localhost` origin (§6.3). Mobile: the spec clicks the desktop "Open user menu", which is in the drawer on mobile. **Test is desktop-only.** The drawer path was verified separately (§4.1). |
| core-rag | ❌ | ❌ | ✅ | Fails on `expect(secondAnswerText).not.toBe(firstAnswerText)`. **Team 4AB** returns the identical text for the follow-up, reproduced against the backend directly (§7.3, AQ-1). |
| youtube-rag | ❌ | ✅ | ❌ | 1st run: sign-up rate limit (§7.4). Mobile: Team 4AB decline, so no citation (AQ-2). |
| history-restoration | ❌ | ❌ | ❌ | **Outdated selector.** It counts sidebar buttons excluding "Delete…", but Task 14 added a "Rename…" button per row, so it finds 3 instead of 1. A scratch copy that changes **only** that selector (`:not([aria-label^="Rename"])`) **passed** at 1440×900 (all restoration-window assertions). Mobile: the spec never opens the Materials tab. **Test is desktop-only.** |

---

## 5. Security and workspace isolation (Phase 6)

| Check | Result |
|---|---|
| Backend in production mode: `/docs`, `/redoc`, `/openapi.json` | 404 (disabled) |
| Legacy workbench routes (`/api/v1/foundation`, `/api/v1/chat`, `/api/v1/documents/storage`, `/api/v1/youtube/ingest`) | 404 (blocked by the allow-list) |
| `/api/v1/query`, `/v1/ingest` without a token or with a forged token | 401, `{"error":{"code":"unauthorized",…}}`, no detail |
| Path traversal `/v1/ingest/../../api/v1/chat` (sent as-is) | 404 |
| Frontend unauthenticated API (`/api/workspaces`, `/api/conversations/:id/messages`, `/api/chat`) | 401 `{"error":"Unauthorized."}` (T17 contract) |
| Protected pages unauthenticated | 307 to `/login?callbackUrl=<path>` |
| Uploaded-file route `/api/local-storage/...`, including `%2e%2e` and `..%2f` traversal | 401 / 404, no file served |
| Callback allow-list (`afterLoginPath`) on hostile values: `https://evil…`, `//evil…`, `/\evil…`, `/%2e%2e/evil`, `/workspace/%2e%2e/api/…`, `/dashboard/../api/…`, `/login`, `javascript:` | All go to `/dashboard`. A valid `/workspace/<id>?tab=1` is kept. |
| Security headers | CSP `frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'`, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`. No `X-Powered-By`. HSTS correctly absent on http. |
| Cross-account isolation (browser + API) | B cannot see, open, list, create in or delete A's workspace (404 everywhere). Workspace-isolation and source-isolation specs pass at both viewports. |
| Rate limiting | The production sign-up limit (10 per IP per hour) actively blocked automated sign-ups (§7.4). Working as designed. |
| Secrets | No secret printed in logs or this report. The launcher (which holds real values) was read with secret-bearing lines filtered out. |

---

## 6. Deployment readiness

### 6.1 MongoDB indexes (Phase 7)

`npm run db:indexes:check` (verify-only mode, prints `mode: verify only (no changes)`) was run against the **isolated** database only:

- all 12 required indexes are present, including `workspace_content_sha256_unique`, `workspace_youtube_video_id_unique` and `conversation_client_message_unique` with their partial filters, plus the `revokedsessions` TTL index;
- result: `all required indexes present`.

**The live/production database was not checked** (it was not accessed, as the rules require). No index was created, dropped or rebuilt, and `syncIndexes()` was not used. Before go-live, run the same `--check` command against the real database and get approval for any `npm run db:indexes`.

### 6.2 Configuration and launcher (Phase 8)

Read-only review of `D:\Accion-Project\.work\demo\start-demo-prod.ps1` (outside the repository) and the `.env.example` files:

| ID | Finding | Severity |
|---|---|---|
| D-1 | The launcher starts the backend **without `ENVIRONMENT=production`** (line ~170), so the backend runs in development mode: docs and legacy workbench routes are enabled, and the production fail-safes are skipped. It is bound to 127.0.0.1, so there is no LAN exposure. | Deployment blocker for R4; condition for R3 |
| D-2 | The launcher waits on `$BackendUrl/api/v1/foundation` (line 172). **That route returns 404 in production mode**, so with D-1 fixed the launcher would wait its full 180 s and report a failed health check. Wait on `/healthz` instead (verified 200 in production mode). | Must change together with D-1 |
| D-3 | `AUTH_URL` and the backend's `INGEST_ALLOWED_ORIGINS` must be **the same origin**. With a mismatch, every ingest is refused (`POST /v1/ingest` 422) and uploads never reach Ready (reproduced in §6.3). The launcher sets both from `$FrontendUrl` (correct). | Documentation / handover |
| D-4 | Uploads use local disk (`.local-uploads`). The frontend warns at startup to run exactly one instance and back that folder up. The embedded Qdrant is single-process (the lock collision seen in §3.2). Both are fine for a single-machine demo, but not for horizontal scaling. | R4 prerequisite |
| D-5 | The launcher uses `next build --webpack` and the repo script uses Turbopack. Both verified working (§3.4). | Informational |
| D-6 | No `MAX_QUERY_LENGTH` override in the launcher; backend default 2000 = frontend `MAX_QUESTION_CHARS` (see PCA-10). | OK |

### 6.3 Loopback origin behaviour (found during E2E)

With `AUTH_URL=http://127.0.0.1:3100`, Auth.js sign-out returned `{"url":"http://localhost:3100"}`. The cause is Next.js `NextURL` (`next/dist/server/web/next-url.js`, `REGEX_LOCALHOST_HOSTNAME`), which rewrites any `127.x.x.x` / `[::1]` host to `localhost`. A user who opened the app at `127.0.0.1` is sent to `localhost` after logout (already signed out, so this is harmless). **It only affects loopback hosts.** The demo launcher already uses `http://localhost:3000`, which avoids it. A public `https://` `AUTH_URL` is unaffected. Classification: **environment/deployment note, not a defect.**

### 6.4 Performance and reliability (Phase 10)

| Measure | Observed (CPU-only local LLM) |
|---|---|
| PDF upload to Ready (synthetic 2.5 KB) | 1–4 s |
| YouTube to Ready (transcript fetch + index) | 40–43 s. The dialog stays on "Adding…" during the synchronous hand-off. |
| First answer (streamed) | 13–24 s in the browser; direct backend `/api/v1/query` about 5.5 s per question |
| Follow-up / Ask again | 6–9 s |
| Sidebar with 35 conversations + "Load older" | Under 1 s |
| Backend restart mid-run (isolated) | Mongo data kept (files, conversations, messages unchanged); healthy again in 2 s; later runs unaffected |
| Server logs during all E2E runs | Frontend: no errors. Backend: no tracebacks; the only non-200 was `GET /` 404 (probe). |
| Non-blocking log noise | 14 × Mongoose deprecation (`new: true` in `findOneAndUpdate`) from `team4c/lib/ragSession.ts:59`. Backend logs `ERROR: [youtube] … Requested format is not available` (yt-dlp); not fatal, the video still reached Ready through transcripts. |

No load or concurrency testing beyond the existing unit and race suites was performed.

---

## 7. Blockers and findings by category

### 7.1 Team 4C code defects
**None found.** No new regression and no change proposed.

### 7.2 Test maintenance (Team 4C test code, non-blocking; not changed in this task)

| ID | Item | Proposed follow-up (not applied) |
|---|---|---|
| TM-1 | `tests/e2e/history-restoration.spec.ts:213`: the sidebar selector predates Task 14's Rename buttons | Add `:not([aria-label^="Rename"])`. Verified sufficient by the scratch copy (passed). |
| TM-2 | Repository E2E specs are desktop-only (`playwright.config.ts` defines only Desktop Chrome): the mobile user menu is in the drawer, and the Materials tab must be opened | Optional mobile project with drawer/tab helpers |
| TM-3 | `core-rag.spec.ts:171` asserts that the follow-up answer text differs, which depends on Team 4AB generation | Assert a second stored exchange instead of text inequality, or keep as a Team 4AB quality signal |
| TM-4 | Pre-existing ESLint errors in two unit-test files (`no-explicit-any`) | Type the mocks |
| TM-5 | Repo `playwright.config.ts` hard-codes `localhost:3000` and runs `npm run build && npm run start` (would reuse the user's demo if one is running) | Use an env-driven `baseURL`/port for isolated runs |

### 7.3 Team 4AB (external team; cannot be changed here)

| ID | Finding | Evidence |
|---|---|---|
| AQ-1 | **Elliptical or summary follow-ups return the identical previous answer.** In one session, "What is this document about?", "Can you say more about that?" and "Summarize the key point." all returned exactly the same text. | Direct backend probe without Team 4C (`artifacts/t21-followup-probe.ts`); reproduced in the browser and in the stored DB messages (separate questions, separate answers, identical text) |
| AQ-2 | **Non-deterministic declines.** "The available documents do not provide enough context to answer this question." (78 chars) came back for questions answered with citations in other runs (PDF + video workspace, and a video-only workspace). | Mobile workflow step 10; mobile youtube-rag screenshot. The UI shows the decline correctly with no false citation. |
| AQ-3 | Known xfails MD-1 / MD-2 (Indic extraction and tokenisation) | §3.2 |
| AQ-4 | yt-dlp "Requested format is not available" errors are logged on every YouTube ingest (non-fatal) | Backend log |

### 7.4 Environment / harness (not product defects)
- Embedded Qdrant lock held by the running demo, hence the 71 pytest errors (§3.2).
- The production sign-up rate limit blocked the E2E suite; test-only limits were raised.
- Loopback origin normalisation (§6.3).
- The `AUTH_URL` / `INGEST_ALLOWED_ORIGINS` mismatch I introduced, which caused the 422 ingest failures (§6.2, D-3).
- Suspected machine suspend during one run.
- Junction-based build copy (§3.4).
- Missing `actionTimeout` in my scratch config.

### 7.5 Deployment / infrastructure (R4 prerequisites, unverified)
- D-1, D-2 (launcher backend mode and health URL);
- D-4 (single-instance storage);
- TLS/reverse proxy and HSTS;
- managed secret storage and rotation (the service JWT key, `AUTH_SECRET`);
- a managed MongoDB with backups, plus the live index check (§6.1);
- monitoring and log retention.

None of these were tested. **Public deployment is not claimed ready.**

---

## 8. Carry-forward observations (Phase 11)

| Observation | Classification | Basis |
|---|---|---|
| PCA-13: deletion during in-flight work | **Resolved, verified** | Task 18/19 race suites pass (1635/1635). Browser: deleting a material, conversation and workspace after active answering left no errors. Cascade deleted backend documents and sessions (backend log: `DELETE /v1/documents/…` 200, `DELETE /api/v1/sessions/…` 200). |
| PCA-19: only the last user message is sent (browser check) | **Functionally verified in the browser; payload size not captured** | Follow-ups, Ask again and history-restored conversations all worked end to end with the T20 transport. Request bodies were not captured in the browser; the payload shape is covered by unit tests (`messagesForChatRequest`). |
| PCA-10: `MAX_QUERY_LENGTH` coordination | **Aligned; coordination note stays** | Backend Pydantic `MAX_QUERY_CHARS = 2000` and `max_query_length` default 2000 count code points; frontend `questionLength()` counts code points; the launcher doesn't override it. Browser: 2001 characters shows the counter and blocks Send. If Team 4AB lowers either value, `team4c/lib/validation.ts` must follow (the comment there says so). |
| PCA-14: workspace delete ends RAG sessions | **Resolved, verified live** | Workspace delete returned 200 and the backend log shows the session DELETEs; unit tests cover the best-effort path. |
| PCA-17: `%2e%2e` callback test | **Resolved, verified** | §5: hostile and encoded-traversal callbacks all go to `/dashboard`; HTTP traversal probes return 401/404. |
| PCA-09: stale "conversation couldn't start" banner | **Verified by unit tests only; non-blocking** | Not reproducible in the browser without forcing a create failure. No stale banner appeared in any of the 60+ conversation starts during E2E. |
| 4AB/Mongo history divergence (cancel edge, I-6) | **Deferred, shared with Team 4AB; not a Team 4C blocker** | Stop/Ask again behaved correctly in the browser (T19 steps 17–19). The residual backend-session divergence stays a handover item for Task 22. |

---

## 9. Task compatibility (Tasks 12–20)

| Task | Unit suites | Browser (this task) | Compatible |
|---|---|---|---|
| T12 Stop | ✅ | ✅ steps 17–19 | ✅ |
| T13 YouTube / PDF dedup | ✅ | ✅ steps 6, 8 | ✅ |
| T14 Rename | ✅ | ✅ steps 13–15 (made one repo E2E selector outdated, TM-1) | ✅ |
| T15 Drafts | ✅ | ✅ step 12 | ✅ |
| T16 Pagination / a11y | ✅ | ✅ step 21; axe 5/5 at both viewports | ✅ |
| T17 Session expiry | ✅ | ✅ steps 24–25; 401 contract | ✅ |
| T18 Processing recovery | ✅ | Indirect (all ingests reached Ready; no stuck processing) | ✅ |
| T19 Question persistence | ✅ | ✅ steps 17–19 | ✅ |
| T20 P3 fixes | ✅ | ✅ steps 16, 20, 30; PCA-17 probes | ✅ |

---

## 10. Exact completion status

| Phase | Status |
|---|---|
| 1 Read-only project/deployment review | Done |
| 2 Frontend verification | Done (§3.1) |
| 3 Backend verification | Done (§3.2) |
| 4 Cross-task regression | Done (§3.3, §9) |
| 5 Real-browser E2E at 1440×900 and 390×844, 30-step workflow | Done (§4) |
| 6 Security and isolation | Done (§5) |
| 7 Index verification | Done on the isolated DB only; **live DB not checked** (§6.1) |
| 8 Config/launcher | Done, read-only (§6.2) |
| 9 Production build + smoke | Done, both build modes (§3.4) |
| 10 Performance/reliability | Done, basic measurements only; no load testing (§6.4) |
| 11 Carry-forward classification | Done (§8) |
| 12 Report | This document |

**Not performed:**
- live/production DB access;
- public deployment;
- load testing;
- TLS/proxy verification;
- running the user's launcher;
- any fix (none needed in Team 4C code; test-maintenance items are only proposed).

---

## 11. Safety and integrity

1. **Backup:** untouched.
2. **Git:** no stage, commit, push, stash, reset, clean or branch switch. Tracked-file status is unchanged from session start (the same 10 modified files and 47 untracked entries). The stash list is empty.
3. **No uncommitted or untracked work overwritten.** The only repo-area writes were:
   - this report and its `artifacts/` folder;
   - the git-ignored build output `team4c/.next`;
   - synthetic uploads in the git-ignored `team4c/.local-uploads` (below).
4. **No Team 4AB / Team 4A code modified.** The backend was only run, against scratchpad data.
5. **No `.env`, credential or secret changed or printed.** Ephemeral test keys were generated in the scratchpad.
6. **No real database touched.** Everything ran on the isolated `mongod` at :27999, now shut down.
7. **No installs or upgrades.**
8. **No public deployment and no external infrastructure changes.** All services were loopback-only.
9. **Every result above was actually executed;** failures are reported as failures.
10. **Task 22 not started.**
11. **No final handover documentation written.**
12. **Deployment not marked ready:** R4 is NOT READY because of unverified prerequisites.

**Test-data clean-up:**
- The E2E runs created 14 synthetic upload folders in `team4c/.local-uploads`, all timestamped between 16:53 and 21:37 on 2026-11-20 and matched to isolated-DB workspace ids or deleted test workspaces. Exactly those 14 were removed.
- That folder now matches its pre-test snapshot (99 entries, none changed).
- The isolated database, Qdrant and ingest folders were in the session scratchpad.
- The user's demo processes (3000/8001) were never stopped and were alive at the end.
