# Team 4C — Task 7: Browser End-to-End Testing and Product Stabilisation

| Item | Detail |
|---|---|
| Date | 19 November 2026 |
| Branch | `integration/4c-contract` (unchanged; nothing staged, committed, pushed, stashed, reset or cleaned) |
| Method | Real Chromium (Playwright 1.62.1) against the running stack: Team 4C Next.js dev server :3000, integrated FastAPI backend :8001, local MongoDB, embedded Qdrant, Ollama (`llama3`, `all-minilm`), YouTube. Synthetic accounts and fictional documents only |
| Overall | **All 10 workflow groups pass on the final build**, with documented limitations. **8 defects found and fixed** (1 security, 3 misleading-citation, 1 sign-up usability, 3 accessibility/UX), each with regression tests. Remaining issues are model/generation behaviour (Team 4AB) and product decisions |
| Evidence | `docs/evidence/browser-e2e-stabilisation/` (SHA-256 list in `meta/SHA256SUMS.txt`; no cookies, tokens, traces or env files) |

## 1. Baseline

- Git: `meta/git-status-before.txt` (43 entries) and `meta/git-status-before-all.txt` (459 paths with untracked files expanded). All earlier uncommitted work was preserved, and the verified backup `D:\Accion-Project\backups\integration-backup-20261119-005218` was not touched.
- I reviewed the Task 3–6 reports and the existing E2E specs (`team4c/tests/e2e`: accessibility, auth-workspace, core-rag, history-restoration, smoke, source-isolation, workspace-isolation, youtube-rag), the Playwright config and the launcher.
- At the start no app was listening on 3000/8001. Ollama and MongoDB were running.
- All accounts created were synthetic (`e2e-t7-…@example.test` plus the project specs' own `e2e-…@example.test`).
- Environment, viewports, stack starts and commands: `meta/COMMANDS_AND_NOTES.md`.

## 2. Results by workflow (final build)

The **final student run** (`student-workflows/final-run/`) recorded 61 checks: 55 Passed, 1 Failed (B6, a timing artefact, re-checked and Passed below), 3 Observations and 2 Not supported. Focused checks ran separately (`focused-checks/`).

| Workflow | Result | Checks (final run unless noted) |
|---|---|---|
| **A. Authentication** | **Passed** | A1 protected pages redirect to /login; A2/A3 required-field, email, password-length and mismatch errors shown **without sending a request** (fix 3); A4 sign-up → dashboard; A5 session persists on reload; A6 logout ends the session; A7 invalid credentials → friendly error; A8 duplicate email → "An account with this email already exists."; A9 login rate limit → "Too many sign-in attempts…"; A10 normal login unaffected; A11 sign-up rate limit → friendly message. Logout under a race condition: **Passed after fix 1** (`focused-checks/logout-race-after-fix`) |
| **B. Workspace** | **Passed** | B1 empty dashboard state; B2 create two workspaces (persist after reload); B3 empty workspace state; B4 switcher changes workspace; B5 reload persistence; B6 unknown workspace → "Page not found" + API 404. B6 failed once in the final run because the text was read before rendering; the screenshot was correct, it passed in 4 earlier runs, and it passed on re-check together with fix 8 (`focused-checks/b6-switcher`) |
| **C. PDF ingestion** | **Passed** (duplicate policy open) | C1 two PDFs show progress → Ready; C3 `.txt` refused before upload; C4 51 MB PDF refused before upload; C5 MP4 refused ("not currently supported"); C6 fake `.pdf` → Failed card + "processing failed" toast, never Ready; C7 retry stays Failed; C8 connection reset during upload → Retry → Ready, no duplicate; C9 list and statuses persist after reload; C10 delete a copy via the card. **C2 (Observation):** uploading the same file again creates a second, separately processed copy (see §5, open item 1) |
| **D. YouTube ingestion** | **Passed** | D1 `watch?v=bSrm9RXwBaI` → Ready; D2 non-YouTube, D3 Shorts and D4 `http://` refused in the dialog; D5 unavailable video → Failed with a YouTube-specific reason and **no success toast**; D6 retry stays Failed. Timestamp data verified in F2 and Task 4 |
| **E. Chat and AI responses** | **Passed** with model limitations | E1 PDF answer correct ("…repeats every nineteen days … charted by … Idris Calloway") citing Velmora pages; E2 multi-material answer covers both topics and cites **both** PDFs; E3 Hindi question on the lecture: clean refusal in the final run. A probe showed that with the lecture selected the model gives a cited, caption-based answer that none of the new rules withhold (`probes/e3-probe.json`). E5 "capital of Peru", E6 "poem about cats" and E7 Hindi "भारत की राजधानी क्या है?" are refused with **no citations** (fix 2). **E4 (Observation):** English question on the Hindi lecture gave a correct English answer with 4 timestamp citations (13:47–14:35, the copy-constructor section) |
| **F. Citations** | **Passed** | F1 PDF chip opens the cited PDF at `#page=N` (served as `%PDF-`); F2 YouTube chip plays `embed/bSrm9RXwBaI` at the cited time (17:15 → 0:17:15; run 3 and Task 4; not exercised in the final run because E3 refused); F3 refusals show no chips; F4 chips match the streamed citations; citations restored after reload (H3) |
| **G. Streaming** | **Passed** (no stop button) | G1 "Thinking…" then the verified answer (drafts off: verified text arrives at the end, by design); **G1b drafts on**: draft text grew through 39 distinct lengths, then was replaced by the cited, verified answer and the draft was removed; G2 no duplicated or missing messages (stored = asked, alternating roles); G3 a 502 shows "The query service is temporarily unavailable." with **Retry**, input usable, and Retry recovers (one user message); G4 leaving mid-stream leaves a consistent conversation (by design an aborted request saves nothing, so no orphan question and no duplicate). **G5 cancel/stop: Not supported** (no control in the UI) |
| **H. Conversation history** | **Passed** (no rename) | H1 New chat → separate conversation; H2 sidebar lists both; H3 reload + reopen restores messages and citations; H4 switching shows the right messages; H6 deleted conversation disappears and stays gone after reload (API 404). **H5 rename: Not supported** |
| **I. Deletion** | **Passed** | I1a deleted file leaves the list; I1b its content is no longer retrieved or cited ("not enough context"); I2 = H6; I3 deleted workspace disappears and its URL is 404. Backend deletion propagation was verified in Task 6 |
| **UI / accessibility** | **Passed** | U1 desktop 1440×900: no horizontal overflow; all visible buttons and inputs named. U2 mobile 390×844: no overflow, navigation menu opens, panel tabs (Video / AI Tutor / Materials) reach the chat. U3 keyboard-only login (Tab, Enter). Project axe suite **5/5** after fixes 5–6 (2 serious violations before). Screenshots `U-desktop-*.png`, `U-mobile-*.png` |

**Workflow totals: 10 passed, 0 failed, 0 blocked.** Not tested or not supported within those workflows: stop/cancel and rename (features absent); a MongoDB outage (would require stopping the user's service); the production build (`next start`).

**Project E2E suite** (`project-e2e/`), final build: **13 of 14 passed**. The failure is `core-rag.spec.ts`: the follow-up "Can you say more about that?" gets a word-for-word identical answer. The backend reproduces this 3 of 3 times without the UI (`probes/followup-probe.json`), so it is a generation issue (§6). `youtube-rag.spec.ts` passed in the final suite but is flaky: in an earlier run the model's relevant but uncited answer was withheld. The decline rules were proven not to be the cause (`probes/youtube-rag-draft-probe.json`: the raw text is "not a decline" under both the old and new rules).

**Console and network** (final run, `student-results.json`): 11 console errors and 53 failed or ≥400 requests. All are expected:
- **deliberate tests:** 400 refused URLs, 409 duplicate email, 404 unknown workspace, connection reset (C8), 502 (G3);
- **navigation aborts:** aborted `/api/network-check` probes and YouTube embed/thumbnail requests during navigation;
- **monitor throttling:** 4 × 429 from the connection monitor's documented bandwidth-sample limit (12/min per client; all my browser contexts shared one localhost bucket). The client treats this as "no measurement".

No unhandled exceptions or React errors were seen.

## 3. Defects found and corrected

Each fix was reproduced first, root-caused, and given regression tests. For fixes 2, 3 and 8 the tests were shown to **fail without the fix**; fix 1 is proven by the live before/after reproduction (`focused-checks/logout-race-before-fix` vs `-after-fix`), with unit tests covering its new module. The full diffs are in `diffs/`.

| # | Defect (how found) | Root cause | Owner | Correction | Regression tests |
|---|---|---|---|---|---|
| 1 | **Logout did not reliably end the session** (project `auth-workspace` spec; then reproduced deterministically: a `/api/auth/session` response in flight during logout re-set the cookie → API 200 and the workspace page opened while "logged out") | Stateless Auth.js JWT cookies: any session-refreshing response (`/api/auth/session`, pages through the proxy) re-issues the cookie, and one that started before sign-out lands after it | Team 4C | Each sign-in gets a random `sid` in its JWT; `events.signOut` stores it in a new `revokedsessions` collection (opaque ID + TTL expiry); the `jwt` callback returns `null` for a revoked `sid`, so Auth.js clears the cookie. Tokens issued before the change keep working (no forced logout). If MongoDB is down, the revocation check fails open, because cookie deletion still works. Files: `lib/auth.ts`, new `lib/authCallbacks.ts`, `lib/sessionRevocation.ts`, `models/RevokedSession.ts`. Live: workspace → **307 to login, cookie cleared**, API 401 | `tests/unit/auth-session-revocation.test.ts` (9) |
| 2 | **Refusals kept misleading citations** (Task 6 + live E3/E7): "…के बारे में कोई जानकारी नहीं मिली" (7 citations), bare "नहीं" (7), "नहीं बताया गया है" (8), the question echoed back as the answer (7, some to unrelated parts of the lecture), "No information was found about X" | `_declines()` needed an evidence word ("context", "संदर्भ"…), had English-only bare patterns, and nothing caught an echoed question. Common words occur in the evidence, so the support check passed | Shared integration (`app/api/canonical_query.py`) | Minimal additions: English "no information/details … was found/available"; Hindi "के बारे में कोई जानकारी नहीं", "कोई जानकारी नहीं मिली/उपलब्ध नहीं"; a whole-answer **Hindi non-content rule** (contains "नहीं" and every word is a non-content word); `_echoes_question()` in `_build_response` (both streaming and non-streaming). Models and retrieval unchanged. **0 of 11,948** real Hindi caption lines are flagged; grounded answers keep citations | `tests/test_decline_no_evidence_word.py` (53, incl. end-to-end non-stream + stream); the existing `tests/test_generation_retrieval.py` fixture was an exact echo of its query and was changed to "Zebra facts are here [C1]." (same content words, so the support results are identical) |
| 3 | **Invalid sign-up forms were sent and consumed rate-limit slots** (A2: errors appeared only after a POST) | The page had no client validation; the API takes a rate-limit token before validating (5/email, 10/IP per hour), so a student fixing typos could be locked out | Team 4C | `app/(auth)/signup/page.tsx` runs the same pure `validateSignupInput` first; the API still validates and rate-limits unchanged | `tests/component/auth-pages-rate-limit.test.tsx` (+3) |
| 4 | **Identical "Delete" buttons on every material card** (tests could not target a file; screen readers hear "Delete" ×N) | No accessible name, unlike the workspace and conversation delete buttons | Team 4C | `aria-label="Delete {file name}"` (visible word first) in `components/shared/MaterialCard.tsx`; one test assertion updated to the new name | `tests/component/MaterialCard-a11y.test.tsx` (3) |
| 5 | **axe `aria-prohibited-attr`** on the conversation-history container (project accessibility spec failed) | `aria-label` on a plain `div` | Team 4C | `role="region"` in `ConversationSidebar.tsx` (existing `[aria-label=…]` selectors unchanged) | `ConversationSidebar.test.tsx` (+1) |
| 6 | **axe `scrollable-region-focusable`**: keyboard users could not scroll the chat area | Scroll container with no focusable content | Team 4C | `tabIndex={0}`, `role="region"`, `aria-label="Message list"`, focus ring (`ChatPanel.tsx`). My first label, "Chat messages", collided with the "Chat message" input in label queries and broke 4 project specs; renamed and covered by a test | `ChatPanel.test.tsx` (+1, asserts exactly one "chat message" label) |
| 7 | (Same group as 2) bare Hindi "नहीं" and "नहीं बताया गया है" variants | see 2 | Shared integration | see 2 | see 2 |
| 8 | **Workspace switcher stuck on "Loading…"** on a not-found or foreign workspace (B6 screenshots) | Label showed "Loading…" whenever the URL ID was not in the user's list | Team 4C | Shows "Loading…" only while loading, otherwise "Workspaces" (`WorkspaceSwitcher.tsx`); verified live | `tests/component/WorkspaceSwitcher.test.tsx` (4) |

One edit script wrote two files back with CRLF line endings (`ConversationSidebar.tsx`, `workspace-material-selection.test.tsx`). I restored their original LF endings; only line endings changed and the tests were re-run.

## 4. Files changed

Shared integration layer (allowed minimal fix): `app/api/canonical_query.py` (+43 −3), `tests/test_generation_retrieval.py` (fixture, +4 −1), new `tests/test_decline_no_evidence_word.py`.

Team 4C (`team4c/`, untracked folder): `app/(auth)/signup/page.tsx`, `components/shared/MaterialCard.tsx`, `components/shared/ConversationSidebar.tsx`, `components/shared/WorkspaceSwitcher.tsx`, `components/chat/ChatPanel.tsx`, `lib/auth.ts`; new `lib/authCallbacks.ts`, `lib/sessionRevocation.ts`, `models/RevokedSession.ts`; tests `tests/component/{auth-pages-rate-limit,ChatPanel,ConversationSidebar,workspace-material-selection}.test.tsx` (edited), new `tests/component/{MaterialCard-a11y,WorkspaceSwitcher}.test.tsx`, `tests/unit/auth-session-revocation.test.ts`.

Not changed: Team 4AB original code, models, the retrieval and generation architecture, `.env`/`.env.local`/`AUTH_SECRET`, `.work` launchers, the backup, dependencies.

## 5. Regression results (`regression/`)

| Suite | Result |
|---|---|
| Backend pytest (full) | **673 passed, 4 skipped, 0 failed** (620 at Task 6 + 53 new; skips are the interop tests needing generated inputs) |
| Frontend Vitest (full) | **85 files, 1,078 passed, 0 failed** (1,057 at Task 6 + 21 new) |
| `tsc --noEmit` | clean |
| ESLint (16 changed files) | 0 errors; 1 existing React Compiler warning in `ChatPanel.tsx` (`useVirtualizer`), not introduced here |
| Student workflow suite (live) | final run 55 Passed / 1 Failed (timing, re-checked Passed) / 3 Observation / 2 Not supported |
| Focused live checks | G3 Passed, G1b Passed, logout race Passed (Failed before fix), B6 + switcher Passed |
| Project E2E suite (live) | 13/14 (core-rag: Team 4AB generation, §6) |

## 6. Open issues and ownership

1. **Duplicate uploads (Team 4C, product decision).** The same PDF uploaded twice becomes two documents. Identical chunks fill retrieval slots, chips appear twice, and in one run the second topic of a multi-material answer went uncited. **Recommendation:** refuse or confirm an upload whose name and size (or content hash) matches a ready file in the same workspace.
2. **Follow-ups repeat the previous answer (Team 4AB, `app/services/llm_generator.py` prompt).** "Can you say more about that?" → identical text, 3 of 3. DF-01 widens only retrieval; the model gets the real follow-up plus history. **Proposed minimal patch (for coordination, not applied):** add to the system prompt "If the user asks for more detail on the previous answer, add information from the evidence that the previous answer did not include; never repeat a previous answer verbatim."
3. **Answer quality on Hindi auto-captions (Team 4AB / joint).** Answers are often verbatim caption fragments, or uncited and therefore withheld (youtube-rag flakiness). Citations are now never attached to non-answers.
4. **Legacy unauthenticated workbench routes (Team 4AB)**, from Task 5 (localhost only, no tenant access).
5. **YouTube network errors classified as "no captions"** (shared, `ingest_v1.fetch_youtube_transcript`), from Task 4.

## 7. Remaining product limitations

- No stop/cancel control while an answer streams; an abandoned question is not saved (by design).
- No conversation rename.
- First credentials login or sign-up after a **cold** dev-server start fails with Auth.js `MissingCSRF` (the account is created; logging in again works). Seen in every restart; dev-server only, not investigated in production mode.
- Session revocation covers sessions created after this change. Tokens issued before it remain valid until they expire (30 days by default).
- Draft streaming (progressive text) only when `TEAM_B_STREAM_DRAFTS=true`; otherwise the verified answer appears at once after "Thinking…".
- The connection monitor's bandwidth samples are rate-limited per client IP (one shared bucket without proxy headers).
- Not tested: a MongoDB outage, the production build, real external Qdrant/Redis, concurrent multi-user load.

## 8. Test data and cleanup

The 7 synthetic accounts created by my suites (including one accidental partial run caused by a config error of mine) had their **9 workspaces deleted through the app** after confirming ownership via each account's own session (`focused-checks/cleanup/`). There is no account-deletion feature, so the accounts remain. Accounts and workspaces created by the project's own specs, plus `revokedsessions` records (opaque IDs, auto-expiring), remain in the local database. No existing or non-synthetic data was read or modified.

## 9. Final git status

`meta/git-status-after.txt`. Compared with the baseline, the only new entries are `?? tests/test_decline_no_evidence_word.py` and this report. The other changes are in already-modified or already-untracked paths (`app/api/canonical_query.py`, `tests/test_generation_retrieval.py`, `team4c/…`, `docs/evidence/…`). Same branch, no stash. Ports 3000 and 8001 are free.

## 10. Readiness

The product is in a materially better state: the logout security hole is closed, refusals no longer carry misleading citations, sign-up no longer locks out students correcting typos, and the accessibility checks pass. **Recommended before the next verification stage:** review and sign-off of fixes 1 (auth) and 2 (shared layer), a product decision on duplicate uploads, and Team 4AB follow-up on items 2–3 in §6. With those acknowledged, EduCopilot is ready for the next verification stage.
