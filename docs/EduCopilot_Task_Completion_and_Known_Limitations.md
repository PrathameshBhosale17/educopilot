# EduCopilot — Task Completion and Known Limitations (Tasks 1–21)

| Item | Value |
|---|---|
| Date | 2026-11-20 (Task 22) |
| Purpose | One place for the final status of every task, the final test numbers and every known limitation |
| Rule | Test suites are reported **separately**, with their exact counts and exceptions. They are not combined into one pass rate |

---

## 1. Final status of Tasks 1–21

"Report" paths are relative to `docs/`. "Accepted" means the task passed its own acceptance or review step as recorded in its report.

| Task | Title | Final status | Report / where the outcome is recorded |
|---|---|---|---|
| 1 | MP4 upload handling (PDF-only uploads, clear rejection message) | Complete. Re-verified in Tasks 7, 8 and 21. **Superseded on 2026-12-04: MP4 upload is now supported (section 4)** | **No standalone report in the repository.** Outcome recorded as prior evidence in [Team4C_Complete_Integrated_Project_Audit.md](Team4C_Complete_Integrated_Project_Audit.md) §4.3 and §14; regression checks C3–C7 in [Team4C_Security_Reliability_Stabilisation_Report.md](Team4C_Security_Reliability_Stabilisation_Report.md) |
| 2 | Authentication rate limiting and approved hardening | Complete. The sign-up limit was observed working live in Task 21 | **No standalone report in the repository.** Implementation `team4c/lib/authRateLimit.ts`; described in the Task 11 audit §2.2 |
| 3 | Sensitive test evidence sanitisation | Complete | [evidence/PUBLICATION_SANITISATION.md](evidence/PUBLICATION_SANITISATION.md); [evidence/history-restoration/MANIFEST.md](evidence/history-restoration/MANIFEST.md) ("Sanitization", Task 3) |
| 4 | YouTube ingestion and timestamp citation verification | Complete: happy path passed in 3 live runs; 3 Team 4C defects fixed | [Team4C_YouTube_Timestamp_Citation_Verification_Report.md](Team4C_YouTube_Timestamp_Citation_Verification_Report.md) |
| 5 | Workspace isolation and cross-user access verification | Complete: 118/118 live checks, no isolation defect | [Team4C_Workspace_Isolation_Verification_Report.md](Team4C_Workspace_Isolation_Verification_Report.md) |
| 6 | Backend integration and full backend test suite | Complete: 620 passed, 4 skipped (then 4/4 in a supplementary run); contracts 24/24; smoke 14/14 | [Team4C_Backend_Integration_Verification_Report.md](Team4C_Backend_Integration_Verification_Report.md) |
| 7 | Browser end-to-end testing and product stabilisation | Complete: 10/10 workflow groups; 8 defects fixed | [Team4C_Browser_End_to_End_Stabilisation_Report.md](Team4C_Browser_End_to_End_Stabilisation_Report.md) |
| 8 | Security, reliability and final product stabilisation | Complete: 7 defects fixed (6 Team 4C, 1 shared) | [Team4C_Security_Reliability_Stabilisation_Report.md](Team4C_Security_Reliability_Stabilisation_Report.md) |
| 9 | Final integration regression and production readiness | Complete: 1 new security defect (revocation after a MongoDB outage) fixed and verified | [Team4C_Final_Integration_Regression_Report.md](Team4C_Final_Integration_Regression_Report.md) |
| 10 | Production deployment hardening | Complete for a controlled single host; not for unrestricted public production | [Team4C_Production_Deployment_Hardening_Report.md](Team4C_Production_Deployment_Hardening_Report.md); guide [Team4C_Production_Deployment_Hardening.md](Team4C_Production_Deployment_Hardening.md) |
| 11 | Complete integrated project audit | Complete: defect register and roadmap that drove Tasks 12–20 | [Team4C_Complete_Integrated_Project_Audit.md](Team4C_Complete_Integrated_Project_Audit.md) |
| 12 | Stop generation | Complete; unit/component tested. Browser-verified in Task 21 | [evidence/stop-generation/Task12_Stop_Generation_Report.md](evidence/stop-generation/Task12_Stop_Generation_Report.md) |
| 13 | YouTube duplicate prevention | Complete | [evidence/youtube-dedup/Task13_YouTube_Duplicate_Prevention_Report.md](evidence/youtube-dedup/Task13_YouTube_Duplicate_Prevention_Report.md) |
| 14 | Rename conversations | Accepted after a final acceptance review (2 small defects fixed) | [evidence/conversation-rename/Task14_Conversation_Rename_Report.md](evidence/conversation-rename/Task14_Conversation_Rename_Report.md), [Task14_Final_Acceptance_Report.md](evidence/conversation-rename/Task14_Final_Acceptance_Report.md) |
| 15 | Per-conversation draft persistence | Complete | [evidence/conversation-drafts/Task15_Conversation_Drafts_Report.md](evidence/conversation-drafts/Task15_Conversation_Drafts_Report.md) |
| 16 | Sidebar history pagination and accessibility | Complete | [evidence/sidebar-pagination/Task16_Sidebar_Pagination_Accessibility_Report.md](evidence/sidebar-pagination/Task16_Sidebar_Pagination_Accessibility_Report.md) |
| 17 | Expired-session handling and authentication recovery | Complete, including a final source-verification round | [evidence/session-expiry/Task17_Expired_Session_Handling_Report.md](evidence/session-expiry/Task17_Expired_Session_Handling_Report.md) |
| 18 | Recovery of files stuck in processing | Accepted after blocker rounds (creation lease, late result, retry-vs-late-completion fencing) | [evidence/processing-recovery/Task18_Processing_Recovery_Report.md](evidence/processing-recovery/Task18_Processing_Recovery_Report.md) |
| 19 | Failed and stopped question persistence | Accepted after the acceptance fix (blank question → 400 before the backend) | [evidence/message-persistence/Task19_Failed_Stopped_Question_Persistence_Report.md](evidence/message-persistence/Task19_Failed_Stopped_Question_Persistence_Report.md) |
| 20 | Remaining P3 improvements (7 fixes) | Accepted. The independent review found non-blocking observations only | [evidence/task20-p3/Task20_Remaining_P3_Improvements_Report.md](evidence/task20-p3/Task20_Remaining_P3_Improvements_Report.md) |
| 21 | Final integrated regression and deployment verification | Complete. No new Team 4C regression | [evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md](evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md) |

Related reports outside the Task 1–21 numbering (earlier phases or separate investigations) are listed in the [documentation index](EduCopilot_Documentation_Index.md) §3. Among them: the streaming UX reports, the history-restoration fix, P6 authentication interoperability, the AI quality benchmark (titled "Phase 1, Task 1" — a separate numbering from Team 4C Task 1) and the insufficient-context investigation.

---

## 2. Final test status (Task 21)

| Suite | Result | Exceptions |
|---|---|---|
| Frontend unit/component (Vitest) | **1,635 / 1,635 passed** (119 files) | — |
| TypeScript (`tsc --noEmit --incremental false`) | **Clean** (exit 0) | — |
| ESLint (project-wide) | **12 problems: 9 errors, 3 warnings, all pre-existing** | `no-explicit-any` in `team4c/tests/unit/m5-conversations-route.test.ts` and `team4c/tests/unit/m5-ragSession.test.ts`; unused-variable warnings in `team4c/services/teamA/client.ts:99` and `team4c/tests/unit/useSourceScope.test.tsx:49`; ChatPanel `useVirtualizer` compiler warning |
| Backend pytest, isolated run | **798 passed, 5 skipped, 8 expected failures (xfail), 0 failed** | Skipped: 4 interop tests need the P6 script inputs; 1 conditional skip. xfail: Indic extraction (4) and tokenisation (4), Team 4AB known defects |
| Backend pytest from the repository root next to the running demo | 727 passed, 1 failed, 71 errors, 4 skipped, 8 xfailed | **Environment:** Qdrant lock held by the demo backend (Team 4AB handover T4AB-04). Not a product failure |
| Browser, 30-step workflow, desktop 1440×900 | **30 / 30** | — |
| Browser, 30-step workflow, mobile 390×844 | **29 / 30** | Step 10 failed: backend decline, no citation (T4AB-02). Steps 26 and 30 failed in the original spec (desktop-only user-menu selector) and passed in a re-check through the navigation drawer |
| Repository Playwright specs, desktop | accessibility 5/5, smoke, workspace-isolation 2/2, source-isolation, auth-workspace 2/2 and youtube-rag passed (some on rerun after environment fixes) | `history-restoration`: outdated selector after Task 14's Rename buttons; a copy with only that selector changed passed. `core-rag`: identical follow-up answer from the backend (T4AB-01) |
| Repository Playwright specs, mobile | 10 / 14 | The specs are desktop-only (user menu in the drawer, Materials tab not opened): `auth-workspace` ×2, `history-restoration`. `youtube-rag`: backend decline |
| Production builds | `npm run build` and `npx next build --webpack`: both exit 0 | — |
| Database index verification | 12/12 present | **Isolated test database only. The live database was not checked in Task 21** (Task 10 checked it read-only at 10/10, before 2 indexes were added) |

---

## 3. Known limitations

### 3.1 Product scope (not built)

| Item | Status | Source |
|---|---|---|
| Video formats other than MP4 (MOV, MKV, WebM) | Not accepted by the upload form; MP4 upload was added on 2026-12-04 (section 4) | Task 1, section 4 |
| Scanned PDFs (OCR) | Not supported; the message is misleading (ING-02) | Team 4AB register |
| Account deletion and sessions tied to user existence (PCA-11/PCA-12) | Product decision pending | Task 11 §5.5, Task 20 |
| Workspace rename (PCA-18), conversation search, multi-line input | Product decisions pending | Task 20 |
| Remember the last open conversation after reload | Product choice, deferred | Task 20 |
| UI language attributes for non-Latin/RTL text (4C-01) | Optional enhancement | Team 4AB register |

### 3.2 Open technical items

| Item | Owner | Status |
|---|---|---|
| Answer quality: 22-item register and Task 21 findings (identical follow-ups, intermittent declines) | Team 4AB / shared | Open — [Team 4AB final handover](team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md) |
| Backend/MongoDB history divergence | Shared | Open (T4AB-03) |
| Qdrant lock in backend tests | Shared | Open (T4AB-04); workaround documented |
| Outdated E2E selector in `history-restoration.spec.ts` (TM-1); desktop-only specs (TM-2); `core-rag` text assertion (TM-3); hard-coded `localhost:3000` in `playwright.config.ts` (TM-5) | Team 4C test code | Open; proposals in Task 21 §7.2 |
| Pre-existing ESLint errors in two test files (TM-4) | Team 4C test code | Open |
| Mongoose deprecation warning (`new: true` in `findOneAndUpdate`) | Team 4C (`team4c/lib/ragSession.ts:59`) | Open, cosmetic (14 warnings during Task 21 runs) |
| `team4c/docs/api-contracts.md` was still a "PROPOSED" contract (PCA-16) | Team 4C | **Addressed in Task 22** by a superseded notice pointing to the implemented contracts in the technical guide §3.3. The field cleanup part stays with Team 4A (T4AB-10) |

### 3.3 Deployment

| Item | Status |
|---|---|
| Local demo | Usable with launcher conditions D-1 to D-4 |
| Public production | **Not ready**: prerequisites P-1 to P-8 not verified |
| Horizontal scaling | Not supported by the current design (local-disk uploads, in-memory limiters and sessions, embedded Qdrant) |

Details: [EduCopilot_Final_Deployment_and_Operations_Handover.md](EduCopilot_Final_Deployment_and_Operations_Handover.md).

---

## 4. Update of 2026-12-04 (after Task 22)

### 4.1 Changes

| Change | Where |
|---|---|
| MP4 video upload (up to 500 MB / 1 hour), transcribed locally with faster-whisper, timestamp citations that seek the uploaded video | `app/api/ingest_v1.py`, `team4c/lib/ingestion.ts`, `team4c/lib/validation.ts`, `team4c/components/shared/workspace-files.tsx`; HTTP Range support in `team4c/app/api/local-storage/[...path]/route.ts` |
| Correct retrieval for lectures whose captions are Hindi in Devanagari script (English terms transliterated): cross-script keyword keys, question words ignored, keyword-only ranking for non-Latin chunks | `app/services/bm25_index.py`, `app/services/hybrid_retriever.py` |
| "What is instance of DB" and other questions naming an acronym (DB, OS, SQL) or "instance" are no longer merged with the previous question | `app/api/canonical_query.py` |
| Dependency security update: Next.js 16.3.5 → 16.5.0, Mongoose → 9.13.2, undici → 7.30.5 (plus transitive zod, sharp, source-map-js). `npm audit --omit=dev`: 6 vulnerabilities (1 critical) → **0** | `team4c/package.json`, `team4c/package-lock.json` (the lockfile also now records `undici`, which `npm ci` needs) |

### 4.2 Test status on 2026-12-04

| Suite | Result |
|---|---|
| Backend pytest, backend stopped (no Qdrant lock) | **826 passed, 5 skipped, 4 xfailed, 4 xpassed, 0 failed** (the Indic tokenisation xfails now pass) |
| Frontend Vitest, upgraded dependencies | **1,649 / 1,649 passed** (120 files). `ConversationSidebar-pagination` and `workspace-files-youtube-duplicate` can time out when the machine is under heavy load; both pass when run alone |
| TypeScript (`tsc --noEmit`) | Clean |
| ESLint | **0 errors**, 3 warnings (the TM-4 errors listed in 3.2 are fixed) |
| Production build (`next build`, Turbopack and `--webpack`) | Exit 0 on 16.3.5 and on 16.5.0 |

### 4.3 Known limitations added

| Item | Status |
|---|---|
| Hindi/Devanagari lectures: llama3 answers in 2–3 minutes on the demo laptop (about 1 minute for English) and is less consistent; it can still decline | Model limit. A translated English transcript (Whisper `task=translate`) fixes this but takes about 50 minutes per lecture on this CPU |
| MP4 transcription runs on the CPU at about 0.2x real time (a 45-minute lecture takes about 10 minutes) | Hardware limit; a GPU removes it |
| Concurrent load on the demo laptop: 2 simultaneous users measured, about 50–60 s per answer | Measured in the local load test; no higher number is claimed |
