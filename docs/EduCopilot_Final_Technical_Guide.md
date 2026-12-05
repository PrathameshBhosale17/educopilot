# EduCopilot — Final Integrated Technical Guide

| Item | Value |
|---|---|
| Date | 2026-11-20 (Task 22, final documentation) |
| Codebase | Integration repository `D:\Accion-Project\integration`, branch `integration/4c-contract` (working tree with uncommitted integration changes) |
| Audience | A developer who has never worked on this project |
| Status labels | **Verified** = executed and passed in a recorded task (report linked). **Implemented** = in the code and covered by unit tests, without a separate live check. **Not verified** = not tested. **Open** = known defect or limitation. |

This guide explains how the system works and links to the detailed reports instead of repeating them. Related final documents:

- Deployment and operations: [EduCopilot_Final_Deployment_and_Operations_Handover.md](EduCopilot_Final_Deployment_and_Operations_Handover.md)
- Team 4AB findings: [team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md](team4ab-handover/TEAM4AB_FINAL_INTEGRATION_HANDOVER.md)
- Task status and limitations: [EduCopilot_Task_Completion_and_Known_Limitations.md](EduCopilot_Task_Completion_and_Known_Limitations.md)
- Index of all reports and evidence: [EduCopilot_Documentation_Index.md](EduCopilot_Documentation_Index.md)

---

## 1. Purpose and major features

EduCopilot is a study assistant. A student uploads their own course material (PDFs, MP4 lecture videos and YouTube lectures) into a **workspace** and asks questions. The tutor answers **only from that material** and shows **citations**: a page number for a PDF, a timestamp for a video. Clicking a citation opens the PDF page or seeks the video.

| Feature | Status |
|---|---|
| Sign up, log in, log out, session revocation | Verified (Tasks 2, 8, 9, 17, 21) |
| Workspaces, isolated per student | Verified (Tasks 5, 21) |
| PDF upload (50 MB limit), with duplicate-content reuse | Verified (Tasks 1, 7, 8, 13, 21) |
| MP4 video upload (500 MB, 1 hour), transcribed locally with faster-whisper, timestamp citations | Verified 2026-12-04 (backend tests, browser upload and citation seek) |
| YouTube link ingestion with timestamp citations, duplicate-video reuse | Verified (Tasks 4, 13, 21) |
| Streamed answers with page/timestamp citations | Verified (Tasks 4, 6, 7, 21) |
| Conversations: history restore, rename, delete, paginated sidebar | Verified (History-restoration report, Tasks 14, 16, 21) |
| Per-conversation unsent drafts | Verified (Tasks 15, 21) |
| Stop generation; stored failed/stopped questions with Retry / Ask again | Verified (Tasks 12, 19, 21) |
| Expired-session handling with return to the original page | Verified (Tasks 17, 21) |
| Recovery of files stuck in processing after a restart | Implemented (Task 18, unit and race tests; no live crash test) |
| Source scope ("all workspace materials" or selected documents) | Verified (Task 7, `source-isolation` E2E in Task 21) |
| Answer quality (grounding, follow-ups, multilingual) | **Open**: Team 4AB findings, see the Team 4AB handover |

Not supported (intentional or not built): video formats other than MP4, scanned PDFs/OCR (ING-02), account deletion, workspace rename, conversation search, multi-line input, multi-instance deployment.

---

## 2. Architecture and team responsibilities

### 2.1 Components

```
Browser ──HTTPS──► Next.js 16 app "team4c" (Team 4C)
                    ├─ pages + /api/* route handlers, Auth.js session (JWT cookie)
                    ├─► MongoDB: users, workspaces, conversations, messages, files, revokedsessions
                    ├─► local disk team4c/.local-uploads (PDF bytes)
                    └─ ES256 service JWT ─► FastAPI backend "app/" (Team 4AB core + shared integration code)
                                             ├─ embedded Qdrant (data/qdrant), ingest registry (data/ingest)
                                             ├─ RAG session store (FakeRedis in local mode)
                                             ├─ Ollama: llama3 (answers), all-minilm (embeddings)
                                             └─ fetches uploaded PDFs back from Next.js; YouTube captions
```

- **The browser never calls the backend.** Only the Next.js server does, with a short-lived (max 300 s), single-use ES256 token. The token carries `sub` (user), `workspace_id`, `scope` and `aud` (`team4a-ingestion` or `team4b-query`). The backend holds only the public JWKS.
- A full diagram with file references is in [Team4C_Complete_Integrated_Project_Audit.md §2](Team4C_Complete_Integrated_Project_Audit.md). Note that its "Persistence" row describes the state **before** Task 19 (see §9 below).

### 2.2 Who owns what

| Team | Owns | Where |
|---|---|---|
| **Team 4A** (ingestion) | PDF/video/YouTube processing and embeddings, delivered jointly with 4B | Backend `app/` (joint Team 4AB repository, commit `2ae4ae2`; per-file 4A/4B attribution is not recorded in git) |
| **Team 4B** (RAG) | Retrieval (BM25 + vectors, RRF), generation prompt (`SYSTEM`), conversation turns | Backend `app/services/*` (`hybrid_retriever.py`, `llm_generator.py`, `conversation.py`, `bm25_index.py`) |
| **Team 4AB** | The two teams together; this documentation uses "Team 4AB" for the joint backend | — |
| **Shared integration** | Code written on the integration side to Team 4C's contract, in Team 4AB's backend: canonical query and sessions, v1 ingestion, auth, production allow-list | `app/api/canonical_query.py`, `app/api/ingest_v1.py`, `app/core/auth.py`, `app/core/production.py`, `app/core/errors.py`, `app/services/ingest_store.py`, `app/services/source_fetch.py`, `app/services/local_qdrant.py`, `app/models/canonical.py` |
| **Team 4C** (this frontend) | Everything the student sees, authentication, MongoDB data, uploads, chat UI, citations display, persistence | `team4c/` |

The ownership rules used across the project are explained in [team4ab-handover/TEAM4AB_TECHNICAL_DEFECT_AND_IMPROVEMENT_HANDOVER.md §C](team4ab-handover/TEAM4AB_TECHNICAL_DEFECT_AND_IMPROVEMENT_HANDOVER.md).

---

## 3. Code structure

### 3.1 Frontend (`team4c/`)

| Folder | Contents |
|---|---|
| `app/(auth)`, `app/(dashboard)` | Login/signup pages; dashboard and `workspace/[id]` |
| `app/api/` | Route handlers (list below) |
| `components/chat`, `components/shared` | `ChatPanel`, `ConversationSidebar`, `workspace-files`, `MaterialCard`, navigation |
| `hooks/` | `useChatStream` (AI SDK `useChat`), `useActiveConversation`, `useConversationMessages`, `useComposerDraft` |
| `lib/` | Auth (`auth.ts`, `authCallbacks.ts`, `sessionRevocation.ts`, `authRateLimit.ts`), ownership checks, validation, `serviceJwt.ts`, `productionEnv.ts`, `requiredIndexes.ts`, `questionPersistence.ts`, `processingRecovery.ts`, `composerDrafts.ts`, `callbackUrl.ts`, `sessionExpiry.ts` |
| `models/` | Mongoose schemas: User, Workspace, Conversation, Message, File, RevokedSession |
| `services/teamA`, `services/teamB` | Real clients (`client.ts`) and development mocks (`mock.ts`), chosen by `USE_MOCK_TEAM_A/B` |
| `store/appStore.ts` | Zustand store (active conversation, uploads, init-failure flag) |
| `proxy.ts` | Next.js 16 request proxy (replaces middleware): page guards and signed-in redirects |
| `scripts/ensure-indexes.ts` | Index check/creation (`npm run db:indexes[:check]`) |
| `tests/unit`, `tests/component`, `tests/e2e` | Vitest + React Testing Library; Playwright |

Next.js 16 differs from older versions (for example `proxy.ts`). Read `team4c/node_modules/next/dist/docs/` before changing framework code (see `team4c/AGENTS.md`).

**Frontend API routes** (from the production build):

| Route | Purpose |
|---|---|
| `/api/auth/[...nextauth]`, `/api/auth/signup` | Auth.js; sign-up |
| `/api/workspaces`, `/api/workspaces/[id]` | List/create; get/delete (cascade) |
| `/api/workspaces/[id]/conversations` | List (paginated) / create |
| `/api/conversations/[id]`, `/[id]/messages`, `/[id]/scope` | Rename/delete; history; source scope |
| `/api/workspaces/[id]/files`, `/files/[fileId]`, `/files/[fileId]/retry` | Upload/list; delete; retry processing |
| `/api/chat` | Ask a question (streamed answer) |
| `/api/local-storage/[...path]` | Capability-URL file serving for the backend's PDF fetch |
| `/api/health` (`?ready=1`), `/api/network-check` | Liveness/readiness; connection indicator |

### 3.2 Backend (repository root)

| Path | Contents |
|---|---|
| `app/main.py` | `create_app`: storage, Qdrant, session store, routers, production guard |
| `app/api/canonical_query.py` | `POST /api/v1/query[/stream]`, session seed/history/delete; decline, support and citation checks |
| `app/api/ingest_v1.py` | `POST /v1/ingest`, job status, `DELETE /v1/documents/{id}`; PDF pages and YouTube transcripts |
| `app/core/config.py` | Settings (environment variables) |
| `app/core/production.py` | Production route allow-list and startup validation |
| `app/services/` | Team 4AB retrieval, generation, embeddings, vector store |
| `tests/` | pytest suite (Team 4AB originals plus integration tests) |

With `ENVIRONMENT=production` the backend serves only an allow-list of routes; everything else is 404. The full list is in [Team4C_Production_Deployment_Hardening.md §7](Team4C_Production_Deployment_Hardening.md).

### 3.3 Contracts actually in use

`team4c/docs/api-contracts.md` is the **original proposal** and is marked superseded. The implemented contracts are:

| Call (Next.js → backend) | Token audience | Body / result |
|---|---|---|
| `POST /v1/ingest` | `team4a-ingestion` | `{document_id, file_type, file_url}` (PDF: capability URL back to Next.js) or YouTube URL. Synchronous: 200 only when citable |
| `GET /v1/ingest/jobs/{id}`, `DELETE /v1/documents/{id}` | `team4a-ingestion` | Job status; remove a document from retrieval |
| `POST /api/v1/query/stream` | `team4b-query` | `{query, session_id, retrieval_config}` → NDJSON events `delta`, `draft` (only with `?draft=1`), `done`, `error` |
| `POST /api/v1/sessions/{id}/seed`, `DELETE /api/v1/sessions/{id}`, `GET …/history` (with token) | `team4b-query` | Restore, end or read a RAG session |

Limits shared across the boundary: question length is **2000 characters** (backend `MAX_QUERY_CHARS` and `MAX_QUERY_LENGTH`, frontend `MAX_QUESTION_CHARS`, all counting code points). If Team 4AB changes the backend value, `team4c/lib/validation.ts` must change too.

---

## 4. Authentication and sessions

- **Accounts:** Auth.js v5 Credentials provider, bcrypt password hashes, one account per email (unique index).
- **Session:** JWT session cookie (`__Secure-` prefixed and `Secure` when `AUTH_URL` is https). Each sign-in gets a random `sid`.
- **Logout and revocation:** logout records the `sid` in MongoDB `revokedsessions` (TTL = token expiry + 1 h). Every request rejects revoked or `sid`-less tokens. If MongoDB is down during logout, the revocation is queued and written later (Tasks 8–10). Edge cases are listed in [Team4C_Production_Deployment_Hardening.md §8](Team4C_Production_Deployment_Hardening.md).
- **Rate limits** (per process, in memory; Task 2): login 30 per IP per 15 min, sign-up 10 per IP per hour, plus per-email and global limits. Configurable with `AUTH_*_LIMIT`. Chat has its own per-minute limit.
- **Page guards:** `proxy.ts` sends signed-out visitors from `/dashboard…` and `/workspace…` to `/login?callbackUrl=<path>`. Signed-in visitors to `/login` or `/signup` go to the safe callback or `/dashboard` (Task 20).
- **Callback safety:** only root-relative `/dashboard…` and `/workspace/<id>…` paths are accepted (`lib/callbackUrl.ts`). Hostile and encoded values fall back to `/dashboard` (verified in Task 21).
- **Expired session (Task 17):** every data API answers `401 {"error":"Unauthorized."}`. The client detects it once, signs out locally, clears cached data and sends the student to login with the current page as the callback, then back to the same workspace after sign-in.

---

## 5. Workspace and conversation isolation

- **Ownership chain in MongoDB:** `Workspace.userId` → `Conversation.workspaceId` → `Message.conversationId`; `File.workspaceId`. Every route loads the parent and checks the owner. A foreign id returns **404**, the same as a missing one, so ids cannot be probed.
- **Backend partitioning:** vectors and ingest records carry the token's `workspace_id`. Queries are filtered by workspace and optionally by selected document ids.
- **Uploaded files** are served only through short-lived capability URLs.
- **Evidence:** Task 5 (118/118 live checks), Task 21 (a second account got 404 on every read, list, create and delete of the first account's workspace; workspace- and source-isolation specs passed at both viewports).

---

## 6. Ingestion workflows

### 6.1 PDF

1. The browser posts the file to `POST /api/workspaces/[id]/files`. It is validated by type and content: a real PDF of at most 50 MB, or an MP4 of at most 500 MB (fake files are rejected).
2. Duplicate check: the SHA-256 of the content is unique per workspace. An identical file reuses the existing material ("Already in this workspace") instead of creating a second one (Tasks 8/13).
3. The bytes are written to `team4c/.local-uploads/<workspaceId>/`, and a `File` record is created with status `uploading`/`processing`.
4. Next.js mints a 10-minute capability URL and calls `POST /v1/ingest`. The backend fetches the PDF (only from `INGEST_ALLOWED_ORIGINS`), extracts pages, chunks, embeds and activates a new generation. It returns only when the document is citable.
5. The File becomes `ready` or `failed` (with a student-readable message and a Retry action). The UI polls while anything is not final.

### 6.2 YouTube

Same route with a YouTube URL. The video id is normalised, so `watch?v=`, `youtu.be/` and extra parameters count as the same video. A second add of the same video reuses the existing material (Task 13, unique index `workspace_youtube_video_id_unique`). The backend downloads the caption track and stores timestamped chunks. The add dialog stays on "Adding…" during this synchronous step (about 40 s in Task 21).

### 6.2a MP4 video (added 2026-12-04)

Same upload route as a PDF. The backend fetches the file from the capability URL, transcribes it on the CPU with faster-whisper (`base`, int8, roughly 0.2x real time, so a 45-minute lecture takes about 10 minutes), and stores timestamped chunks exactly like a YouTube video. Citations seek the uploaded video to the cited second; `/api/local-storage` answers HTTP Range requests for this. A video ingestion gets a 30-minute deadline and lease instead of the PDF's 5/6 minutes. Limits: `VIDEO_MAX_UPLOAD_MB` (500), `VIDEO_MAX_DURATION_SECONDS` (3600).

### 6.2b Lectures in Indian languages (added 2026-12-04)

Some YouTube lectures carry captions in Devanagari script even when YouTube labels the track English, and the English terms are transliterated (एब्स्ट्रैक्शन = abstraction). The embedding model (`all-minilm`) is English-only, so for such text the keyword channel does the work: `app/services/bm25_index.py` maps English and Devanagari spellings to a shared consonant key and ignores question words, and `app/services/hybrid_retriever.py` ranks mostly non-Latin chunks by their keyword rank alone. Verified on a Hindi DBMS lecture: "instance" cites 33:37-34:17 and "abstraction" cites 11:02-11:45, where the lecturer explains them. llama3 answers from Hindi evidence more slowly (2-3 minutes on the demo laptop) and less consistently than from English.

### 6.3 Processing recovery (Task 18)

A file can be left in `processing` if the server stops mid-ingestion. Each ingestion attempt holds a **lease** (6 min) longer than the backend call deadline (5 min) and renews it with a heartbeat. When the lease expires, the file is recovered to `failed`, so the student can retry and a duplicate upload is no longer blocked. All writes are conditional on the current owner and status, so a late result from an old attempt cannot overwrite a newer retry, and a deleted file is never recreated. Details: [Task18_Processing_Recovery_Report.md](evidence/processing-recovery/Task18_Processing_Recovery_Report.md).

### 6.4 Deleting material

Delete removes the document from retrieval (`DELETE /v1/documents/{id}`) and then the File and its bytes. Workspace delete cascades to conversations, messages, files and stored bytes, and ends each conversation's backend RAG session (best effort, Task 20).

---

## 7. Chat and AI integration

1. `POST /api/chat`: authentication, rate limit, conversation ownership, question validation (blank → 400 "Please enter a question."; over 2000 characters → 400 with a clear message).
2. The question is **stored at this point** (Task 19, §9), then the backend RAG session is restored from MongoDB history if it expired.
3. `POST /api/v1/query/stream` with the conversation's source scope. The backend retrieves (BM25 + vectors), generates with `llama3`, then **checks the answer before streaming it**: declines, lexical support and citations. It streams the checked answer as `delta` events. Optional unverified preview text (`draft` events) is shown in a separate, clearly marked area.
4. Next.js converts the backend stream into an AI SDK UI message stream for `useChat`. Only the latest user message is sent from the browser (Task 20).
5. Backend errors are mapped to plain student messages, for example "The tutor is temporarily unavailable". Details are logged, never shown.

Answer quality (grounding, follow-ups, languages) is a Team 4AB responsibility. Known issues are listed in the Team 4AB handover.

---

## 8. Citations

- The backend returns `source_attributions`: document id plus page (PDF) or timestamp (video).
- `/api/chat` validates them before the student sees them:
  - drops citations when the answer is a decline or retrieval returned nothing;
  - drops any document outside the workspace;
  - maps each one to the real File name and URL.
- A PDF citation opens `fileUrl#page=N`; a video citation selects the video and seeks once the player has loaded.
- Verified: Task 4 (YouTube timestamps, segment-exact), Tasks 7–8 (no citations on refusals), Task 21 (citations present on grounded answers; none on declines).
- **Open (Team 4AB / shared):** the lexical support check cannot detect every unsupported statement (VAL-04, GEN-02). See the Team 4AB handover.

---

## 9. Conversation history, drafts and persistence

| Data | Where it lives | Notes |
|---|---|---|
| Questions and answers | MongoDB `messages` | The question is stored when accepted, with the browser's message id as an idempotency key (`conversation_client_message_unique`). The answer is stored when complete, linked by `replyTo` |
| Backend RAG session turns | Backend session store (in memory, with TTL) | Used for follow-up context. Re-seeded from MongoDB when missing |
| Unsent composer drafts | Browser `localStorage`, one key per user/workspace/conversation | Never sent to the server. Cleared on send, conversation delete and logout (Task 15) |
| Conversation titles | MongoDB | Auto-titled from the first question; renamable with validation (Task 14) |
| Sidebar | Paginated, 30 per page, "Load older conversations" (Task 16) |

**History restoration:** opening a conversation loads its messages from MongoDB. Sending is blocked until restoration finishes, so a question can't be sent into a half-loaded conversation ([Team4C_History_Restoration_Verification_Report.md](Team4C_History_Restoration_Verification_Report.md)).

**Known shared limitation:** MongoDB and the backend keep two separate histories. The backend saves a turn before Next.js finishes persisting, and restoration only re-seeds a **missing** backend session, so after a cancel or crash the two can differ until the backend session expires. Owner: shared; see the Team 4AB handover, finding T4AB-03.

---

## 10. Stop, retry and failure handling

| Situation | Behaviour | Task |
|---|---|---|
| Student presses **Stop** | Generation is aborted end to end. The UI says "Response stopped. Your question is saved…". The partial text is kept only as an **incomplete** answer, never as a completed one | 12, 19 |
| Answer fails (backend error, timeout) | The question stays, marked failed, with **Retry** | 19 |
| Tab closed, network lost or session expired mid-answer | The question is kept. A crashed attempt's 2-minute lease expires, and the question is shown as interrupted and can be retried | 19 |
| Retry / Ask again | Re-asks the **same stored question** (no duplicate message). An answered question is **replayed**, not generated twice. A second concurrent attempt gets 409 "already being answered" | 19 |
| Conversation fails to start | Visible alert with "Try again" instead of a silently disabled chat | 20 |
| Ingestion fails | File marked failed with a message and Retry | 7, 18 |
| Backend unavailable | Friendly message, no stack traces | 8 |

---

## 11. Security and reliability measures

- **Production fail-safes:** the frontend refuses to start with unsafe settings (mocks on, short secret, missing URLs or key) and prints variable names only. The backend in production mode refuses demo storage and a missing JWKS, disables API docs and serves only the allow-list.
- **Headers:** CSP `frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'`, `X-Frame-Options: DENY`, `nosniff`, strict referrer policy, permissions policy. HSTS is set at the TLS proxy (or optionally in the app).
- **Service tokens:** ES256, at most 300 s, single-use (replay cache), audience-scoped.
- **Input validation:** titles (length, control/bidi characters), question length, URL validation, upload type and size checks.
- **Logs:** ids and error classes, not content or secrets.
- **Idempotency and races:** unique partial indexes, conditional writes, leases with heartbeat and fencing (Tasks 13, 18, 19).
- **Evidence publication:** user-profile paths and secrets are removed before evidence is shared ([evidence/PUBLICATION_SANITISATION.md](evidence/PUBLICATION_SANITISATION.md)).

Security verification: Tasks 5, 8, 9, 10 and 21 (§5 of [the Task 21 report](evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md)).

---

## 12. Testing strategy and final results

| Layer | Tool | Command | Final result (Task 21) |
|---|---|---|---|
| Frontend unit/component | Vitest + RTL | `cd team4c && npx vitest run` | **1,635 / 1,635 passed** (119 files) |
| Frontend types | TypeScript | `npx tsc --noEmit --incremental false` | **Clean** |
| Frontend lint | ESLint | `npx eslint .` | **12 problems (9 errors, 3 warnings), all pre-existing**, in test files and unused-variable warnings |
| Backend | pytest | `.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider` | Isolated run: **798 passed, 5 skipped, 8 expected failures (xfail)**. Run from the repository root while the demo backend is running: 71 errors from the Qdrant lock (see the Team 4AB handover, T4AB-04) |
| Browser, 30-step student workflow | Playwright (scratch spec) | see Task 21 `artifacts/` | **Desktop 1440×900: 30/30. Mobile 390×844: 29/30**; the failed step (10) is a backend decline (no citation), not a UI fault. Mobile steps 26 and 30 failed in the original spec (desktop-only user-menu selector) and passed in a re-check through the navigation drawer |
| Browser, repository specs | Playwright | `team4c/tests/e2e` | Most pass; exceptions: the outdated `history-restoration` selector (Rename buttons) and `core-rag` (identical follow-up answer from the backend); the specs are desktop-only |
| Database indexes | `npm run db:indexes:check` | — | 12/12 on the **isolated** test database only; **live database not checked** in Task 21 |

These are separate suites. Their numbers must not be added up into one pass rate. Full detail: [Task21 report §3–§4](evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md).

---

## 13. Local setup (development)

**Prerequisites:** Node.js 20+, Python 3.11, MongoDB, Ollama with `llama3:latest` and `all-minilm`.

```bash
# backend (repository root)
python -m venv .venv && .venv/Scripts/pip install -r requirements.txt
.venv/Scripts/python -m uvicorn app.main:app --host 127.0.0.1 --port 8001

# frontend
cd team4c
npm ci
cp .env.example .env.local     # fill in values; never commit secrets
npm run dev                    # http://localhost:3000
```

- For development the frontend can use mock services (`USE_MOCK_TEAM_A/B=true`). Production refuses mocks.
- Install the database indexes once: `npm run db:indexes:check`, then `npm run db:indexes` if something is missing.
- Running the demo and operating it day to day are covered in the [deployment and operations handover](EduCopilot_Final_Deployment_and_Operations_Handover.md).

---

## 14. Environment configuration (names only)

**Frontend (`team4c/.env.example`):** `MONGODB_URI`, `AUTH_SECRET`, `AUTH_URL`, `AUTH_TRUST_HOST`, `HSTS_MAX_AGE`, `STORAGE_PROVIDER` (must be unset), `USE_MOCK_TEAM_A`, `TEAM_A_API_URL`, `USE_MOCK_TEAM_B`, `TEAM_B_API_URL`, `SERVICE_JWT_PRIVATE_KEY`, `SERVICE_JWT_KID`, `SERVICE_JWT_ISSUER`, `SERVICE_JWT_TTL_SECONDS`, `AUTH_LOGIN_*_LIMIT`, `AUTH_SIGNUP_*_LIMIT`, `AUTH_TRUSTED_PROXY_HOPS`.

**Backend (root `.env.example`):** `ENVIRONMENT`, `STORAGE_MODE`, `QDRANT_LOCAL_PATH`, `INGEST_DATA_DIR`, `INGEST_ALLOWED_ORIGINS`, `EMBEDDING_MODEL`, `VECTOR_SIZE`, `OLLAMA_URL`, `OLLAMA_MODEL`, `OLLAMA_*`, `MAX_QUERY_LENGTH`, `SCORE_THRESHOLD_DEFAULT`, `SERVICE_JWT_JWKS_FILE`, `SERVICE_JWT_ISSUER`, plus Team 4AB optional settings.

**Pairs that must match:**
- `SERVICE_JWT_KID` / `SERVICE_JWT_ISSUER` (frontend) with the backend JWKS `kid` and `SERVICE_JWT_ISSUER`;
- `AUTH_URL` (frontend) with `INGEST_ALLOWED_ORIGINS` (backend). With a mismatch every ingest fails with 422 (reproduced in Task 21).

Production rules for each variable: [Team4C_Production_Deployment_Hardening.md §2](Team4C_Production_Deployment_Hardening.md).

---

## 15. Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Uploads never reach Ready; backend log shows `POST /v1/ingest 422` | `AUTH_URL` and `INGEST_ALLOWED_ORIGINS` differ | Make them the same origin and restart both |
| Frontend exits at start with "refusing to start: unsafe production configuration" | A production rule failed; the listed variables are the problem | Fix the named variables (values are never printed) |
| Backend pytest shows many `Storage folder data/qdrant is already accessed by another instance` errors | The running demo backend holds the embedded Qdrant lock | Run pytest from an empty working directory, or stop the demo backend first (T4AB-04) |
| Launcher waits about 180 s for the backend, then reports failure | Backend runs with `ENVIRONMENT=production` but the launcher polls `/api/v1/foundation` (404 in production) | Poll `/healthz` instead (deployment handover D-2) |
| After logout the browser lands on `localhost` although it was opened at `127.0.0.1` | Next.js rewrites loopback hosts to `localhost` | Use `http://localhost:<port>` as `AUTH_URL` locally. Not an issue with a public https `AUTH_URL` |
| "Too many sign-up attempts" during automated tests | Production sign-up limit (10 per IP per hour) | Expected. Raise `AUTH_SIGNUP_IP_LIMIT` only in test environments |
| Answer says "The available documents do not provide enough context…" although the material covers it | Backend retrieval or support check (Team 4AB) | See the Team 4AB handover, T4AB-02 |
| A follow-up returns the previous answer word for word | Backend generation (Team 4AB) | See the Team 4AB handover, T4AB-01 |
| A file is stuck in "processing" after a restart | Interrupted ingestion | It is recovered to failed when its lease expires (≤ 6 min); then use Retry |
| Chat says the conversation couldn't start | Conversation creation failed | Use "Try again"; check MongoDB connectivity |
| `next build` fails in a copied folder with a symlinked `node_modules` | Turbopack/webpack refuse links outside the project | Build in the real `team4c` folder |
