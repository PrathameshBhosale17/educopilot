# Team 4C — Task 11: Complete Integrated Project Audit

| Item | Value |
|---|---|
| Date | 2026-11-20 |
| Branch | `integration/4c-contract` (local working tree; nothing staged, committed, pushed, stashed, reset or switched) |
| Scope | Whole integration repository: `app/` (FastAPI backend: Team 4AB pipeline plus integration code), `team4c/` (Next.js frontend and API routes), tests, docs |
| Mode | **Audit only.** No application source, configuration, database records or uploaded files were changed. This report is the only new file |
| Method | Source inspection with file/line evidence, review of the Task 1–10 reports and the AI-quality handover, and focused runs of existing test suites (§11). No browser session, no live model, no database connection |

**Evidence labels used in this report**

| Label | Meaning |
|---|---|
| **Confirmed (code)** | Established by reading the code path end to end; file and line given |
| **Confirmed (test)** | An existing test exercises the behaviour and passed in this audit |
| **Prior evidence** | Established by a Task 1–10 report or the AI-quality benchmark; not re-run |
| **Unverified** | Plausible from code, but not exercised in a browser or against live services in this audit |

---

## 1. Executive Summary

### 1.1 Overall status

EduCopilot is a **working, well-defended integrated application** for its core loop. A student can sign up, create a workspace, add PDFs and YouTube videos, ask questions, and get streamed answers. Those answers carry page and timestamp citations, scoped to the workspace and optionally to selected materials. Workspace isolation, service authentication, ingestion generations, refusal handling and production hardening are unusually thorough for a project of this size (Tasks 4–10).

The application is **not yet product-complete**. Every gap found is in **conversation-management and account features around the core loop**, not in the loop itself:

| Area | Assessment |
|---|---|
| Core RAG loop (ask, stream, cite, persist) | **Complete.** Answer *quality* has known Team 4AB and shared-integration defects (22 items, already handed over) |
| Workspace and material management | **Complete**, with one real gap: YouTube duplicates (§5.4) |
| Conversation management | **Partially complete:** create, list (first 30 only), switch, restore and delete exist; **rename, search and per-conversation drafts do not** |
| Generation control | **Incomplete:** the server and backend support cancellation end to end, but **there is no Stop control** |
| Account management | **Minimal:** signup, login and logout only. No settings, profile, password change or reset, or account deletion |

### 1.2 Major strengths

1. **Ownership and isolation everywhere.** Every Team 4C route runs `auth()` then `assertOwnership` / `assertConversationOwnership`, and returns an indistinguishable 404. The backend takes the workspace only from the ES256 service token.
2. **Cancellation chain already built:** browser → Next.js route (`request.signal`) → Team B client `fetch(signal)` → FastAPI `StreamingResponse` disconnect → generator `aclosing` → Ollama stream. Backend test `test_cancelling_during_drafts_closes_the_model_stream_and_saves_nothing` covers it.
3. **Request attribution.** Switching conversations mid-stream does not mis-file the answer. It is persisted to the conversation that asked it.
4. **Ingestion generations** (`app/services/ingest_store.py`). A failed re-ingest never replaces a good one, and a delete during an open job is tombstoned safely.
5. **Citation safety.** Workspace-foreign citations are filtered, refusals carry 0 citations, and citation validity in the benchmark is 100%.
6. **Test depth:** about 1,150 frontend and about 800 backend tests (Task 10 figures).

### 1.3 Major gaps (new in this audit)

| # | Gap | Priority | Owner |
|---|---|---|---|
| 1 | No Stop-generation control, although cancellation is wired end to end | P1 | Team 4C |
| 2 | Same YouTube video can be added repeatedly to one workspace (duplicate Files, duplicate ingestion, duplicate chunks) | P2 | Team 4C |
| 3 | No conversation rename (no API, no UI) | P2 | Team 4C |
| 4 | Unsent question is shared across conversations and lost on navigation | P2 | Team 4C |
| 5 | A question whose answer fails or is cancelled is never saved (vanishes after refresh) | P2 | Team 4C (product decision) |
| 6 | Sidebar shows only the newest 30 conversations; no "load more", no search | P2 | Team 4C |
| 7 | Conversation delete button invisible to keyboard and touch users | P2 | Team 4C |
| 8 | Expired session mid-use shows generic errors; no redirect to login | P2 | Team 4C |
| 9 | Files stuck in `uploading`/`processing` after a server restart cannot be retried | P2 | Team 4C |
| 10 | No account deletion, settings or password management | Product decision | Product owner, then Team 4C |

### 1.4 Important risks

- **Answer correctness** remains the largest product risk. Benchmark: 46/93 pass; 3 P0 items (false answers with citations, refusals with citations, support check bypassed for some scripts). These are already handed to Team 4AB / shared integration and are **not re-opened here**.
- **Single-host deployment only** (local-disk uploads, embedded Qdrant, in-memory session store and rate limiters). This was documented in Task 10.
- **Account deletion**, if required (privacy, institutional policy), spans both services and needs decisions first (§5.5).

### 1.5 Recommended next steps

1. Team 4C: Stop generation (R1), YouTube duplicate prevention (R2), conversation rename (R3) and per-conversation drafts (R4). All are frontend or Team 4C-route work with no contract change.
2. Product owner: decide on persisting failed or cancelled questions (R5), account deletion scope (R10) and settings scope.
3. Team 4AB: continue the existing 22-item handover. This audit adds **no new Team 4AB defects**.

---

## 2. Integrated System Architecture

### 2.1 Overview (grounded in code)

```mermaid
flowchart LR
  subgraph Browser
    UI["Next.js client\nChatPanel / useChatStream (AI SDK useChat)\nWorkspaceFiles / ConversationSidebar\nZustand appStore + React Query"]
  end
  subgraph NextJS["team4c — Next.js 16 server (Team 4C)"]
    PX["proxy.ts\n(guards /dashboard, /workspace)"]
    AUTH["Auth.js v5 credentials\nJWT cookie + sid revocation"]
    API["Route handlers /api/*\nauth() + assertOwnership"]
    CHAT["/api/chat\nstream adapter, citation filter,\npersistence, title"]
    FILES["/api/workspaces/[id]/files\nupload, dedup, hand-off"]
    LS["/api/local-storage\ncapability-token file serving"]
    SJ["lib/serviceJwt.ts\nES256 service tokens"]
  end
  subgraph Mongo["MongoDB (Team 4C)"]
    M[("users, workspaces,\nconversations, messages,\nfiles, revokedsessions")]
  end
  DISK[("team4c/.local-uploads\n(PDF bytes)")]
  subgraph Backend["FastAPI app/ (uvicorn, single process)"]
    ALLOW["production.py allowlist\ncore/auth.py JWKS verify"]
    ING["ingest_v1.py (shared integration)\n/v1/ingest, /v1/documents, jobs"]
    QRY["canonical_query.py (shared integration)\n/api/v1/query[/stream], sessions"]
    STORE["ingest_store.py\njobs + generations (data/ingest)"]
    RAG["Team 4AB core\nhybrid_retriever (BM25 + vector, RRF)\nllm_generator (SYSTEM prompt)\nconversation.py (session turns)"]
    Q[("Embedded Qdrant\ndata/qdrant")]
    R[("FakeRedis / Redis\nRAG session turns, TTL")]
  end
  OLL["Ollama :11434\nLLM llama3 + embeddings all-minilm"]
  YT["YouTube captions\n(youtube-transcript-api)"]

  UI -->|HTTPS + session cookie| PX --> API
  UI -->|POST /api/chat, NDJSON to UI stream| CHAT
  API --> AUTH
  API --> M
  CHAT --> M
  FILES --> DISK
  FILES -->|"team4a-ingestion token"| ING
  CHAT -->|"team4b-query token, signal"| QRY
  ING -->|fetch PDF via capability URL| LS --> DISK
  ING --> YT
  ING --> STORE
  ING --> Q
  QRY --> RAG --> Q
  RAG --> OLL
  ING --> OLL
  QRY --> R
  SJ -.signs.-> FILES
  SJ -.signs.-> CHAT
  ALLOW -.guards.-> ING
  ALLOW -.guards.-> QRY
```

### 2.2 How each flow works

| Flow | Actual implementation (evidence) |
|---|---|
| **Request entry** | The browser talks only to Next.js (`team4c/docs/decisions.md` §1; confirmed: no client code calls the backend). `proxy.ts` redirects unauthenticated page requests for `/dashboard/*` and `/workspace/*` to `/login`. API routes check `auth()` themselves |
| **Student authentication** | Auth.js v5 Credentials provider (`lib/auth.ts`), bcrypt hashes, JWT session cookie (default 30-day lifetime), random `sid` per sign-in, sign-out revokes the `sid` in `revokedsessions` plus an in-memory cache (`lib/authCallbacks.ts`, `lib/sessionRevocation.ts`). Login and signup are rate-limited (`lib/authRateLimit.ts`, Task 2) |
| **Next.js → backend** | Per-call ES256 service JWTs (`lib/serviceJwt.ts`) carrying `sub`, `workspace_id`, `scope`, `aud` (`team4a-ingestion` / `team4b-query`). The backend verifies them with JWKS only (`app/core/auth.py`). In production every unlisted route returns 404 (`app/core/production.py`) |
| **PDF ingestion** | `POST /api/workspaces/[id]/files` → SHA-256 dedup per workspace → bytes to local disk → `File` (`uploading`) → `handOffToTeamA` mints a 10-minute capability URL → `POST /v1/ingest {document_id, file_type, file_url}`. **The backend ingests synchronously** (fetch, pypdf page extraction, page chunks, embedding, upsert of a new generation, activate) and returns 200 only once citable. The File becomes `ready` or `failed`. The UI polls `GET …/files` while anything is non-terminal (`workspace-files.tsx` ~l.185–220) |
| **YouTube ingestion** | Same route, `type=youtube_url`. URL validated by `youtubeVideoIdFrom` (`lib/validation.ts` l.165). Backend `fetch_youtube_transcript` (`ingest_v1.py` l.212) lists tracks, prefers `en` (l.193), and chunks segments with timestamps (`youtube_chunks`, l.282) |
| **Retrieval** | `canonical_query._context` (l.553): workspace scope plus optional `document_ids` (from the conversation's persisted source scope), active-generation filter, follow-up query rewrite (DF-01). Then `hybrid_retriever.retrieve_scoped`: BM25 plus Qdrant vectors, merged with RRF (Team 4AB ranking) |
| **Generation** | `llm_generator.generate_stream` (Team 4AB `SYSTEM` prompt, `llama3`) via Ollama. Output held back until `_build_response` validates declines, support and citations, then streamed as word pieces (`canonical_query.py` l.661–697). Optional unverified `draft` events with `?draft=1` |
| **Citations** | Backend `source_attributions` (document id, page or timestamp) → `/api/chat` `finalizeAnswer` (l.223) drops citations when retrieval was confirmed zero or refused, filters files outside the workspace, maps to `{fileId, type, pageNumber/timestampSeconds}` with the File's real name and URL → UI `data-citations` part → `SourceAttribution` chip. A PDF opens `fileUrl#page=N` (l.262). A video selects the player and seeks once metadata is loaded (l.49–150) |
| **Streaming to the UI** | Backend NDJSON (`delta`, `draft`, `done`, `error`) → `services/teamB/client.ts` `queryStream` → `/api/chat` writes an AI SDK UI message stream → `useChat` in `hooks/useChatStream.ts` |
| **Persistence** | `/api/chat` `finalizeAnswer` writes the user `Message`, then auto-titles the conversation (first message only, atomic filter on the "New conversation" title), then writes the assistant `Message` with citations (l.363–405). **Only after a complete answer.** The backend separately appends the turn to its RAG session (`_save`, l.600) |
| **History restoration** | `GET /api/conversations/[id]/messages` seeds `useChat`. If the backend RAG session expired, `restoreSessionIfMissing` re-seeds it from Mongo messages (`POST /api/v1/sessions/{id}/seed`) |
| **Workspace isolation** | MongoDB ownership chain (Workspace.userId → Conversation.workspaceId → Message.conversationId; File.workspaceId). The backend partitions data by token `workspace_id` (vector payload and ingest registry). Verified in Task 5 |

### 2.3 Team ownership of components

Team 4A (ingestion) and Team 4B (RAG) delivered **one joint repository**, `D:\Accion-Project\team4ab`, commit `2ae4ae2` "4a and 4b Final Integrated Project". Per-file attribution between 4A and 4B is **not recorded in git**. Below, 4A/4B is **inferred from function** and marked as such. Integration-only files (absent from the Team 4AB repository, per the handover §C.1) are "Shared integration": built on the Team 4C side to Team 4C's contract.

---

## 3. Component Inventory

| Component | Actual Location | Responsibility | Owning Team | Status |
|---|---|---|---|---|
| Landing, auth pages | `team4c/app/page.tsx`, `app/(auth)/login`, `signup` | Marketing page, signup, login | 4C | Complete |
| Route guard | `team4c/proxy.ts` | Redirects unauthenticated page requests | 4C | Complete (no `callbackUrl`, §4.1) |
| Auth.js config and revocation | `team4c/lib/auth.ts`, `authCallbacks.ts`, `sessionRevocation.ts`, `credentialsAuthorize.ts`, `authRateLimit.ts` | Credentials auth, JWT, `sid` revocation, rate limits | 4C | Complete (per-`sid` only, §5.5) |
| Signup API | `team4c/app/api/auth/signup/route.ts` | Validation, 409 on duplicate email, rate limit | 4C | Complete |
| Dashboard | `app/(dashboard)/dashboard/page.tsx`, `components/shared/workspace-dashboard.tsx` | List, create, delete workspaces | 4C | Complete (no rename) |
| Workspace page and shell | `app/(dashboard)/workspace/[id]/page.tsx`, `workspace-dashboard-shell.tsx`, `TabNavigation.tsx`, `WorkspaceSwitcher.tsx` | Video, chat, files layout; mobile tabs; switcher | 4C | Complete |
| Workspace API | `app/api/workspaces/route.ts`, `[id]/route.ts` | CRUD (no update) and cascade delete | 4C | Complete (no rename) |
| Materials UI | `components/shared/workspace-files.tsx`, `UploadTracker.tsx`, `MaterialCard.tsx` | Upload with XHR progress, YouTube add, status polling, retry, delete | 4C | Complete |
| Files API | `app/api/workspaces/[id]/files/route.ts`, `[fileId]/route.ts`, `[fileId]/retry/route.ts` | Upload, PDF content dedup, hand-off, delete (retrieval first), retry failed | 4C | YouTube dedup missing (§5.4) |
| Ingestion hand-off | `team4c/lib/ingestion.ts`, `lib/documentDeletion.ts`, `services/teamA/client.ts` | Calls `/v1/ingest` and `/v1/documents`; maps failures to student text | 4C | Complete |
| Local storage | `team4c/services/storage.ts`, `app/api/local-storage/[...path]`, `lib/localStorageCapability.ts` | Disk storage, session or capability-token serving | 4C | Complete (single host) |
| Chat UI | `components/chat/ChatPanel.tsx`, `MarkdownContent.tsx`, `SourceAttribution.tsx`, `SourceScopePicker.tsx`, `OfflineQueue.ts` | Message list (virtualised), suggestions, drafts, errors, citations, scope picker, offline queue | 4C | **No Stop; shared input** (§5.1, §5.3) |
| Chat stream hook | `team4c/hooks/useChatStream.ts` | `useChat` wrapper: attribution, seeding, watchdog, offline replay, retry | 4C | `stop()` not exposed |
| Conversation hooks | `hooks/useActiveConversation.ts`, `useConversationMessages.ts`, `useSourceScope.ts` | Adopt or create a conversation, load history, scope | 4C | Complete |
| Conversation sidebar | `components/shared/ConversationSidebar.tsx` | List, switch, new, delete | 4C | **No rename, search or paging; a11y** (§5.2, §5.6) |
| Chat API | `team4c/app/api/chat/route.ts` | Auth, rate limit, scope, session restore, stream adapter, citation filter, persistence, title | 4C | Persists only complete answers (§5.3) |
| Conversation APIs | `app/api/workspaces/[id]/conversations`, `app/api/conversations/[id]` (DELETE), `[id]/messages`, `[id]/scope` (PATCH) | List (cursor), create, delete, history, scope | 4C | **No rename endpoint** |
| Team B client | `team4c/services/teamB/client.ts`, `streamEvents.ts`, `lib/restoreSession.ts`, `lib/ragSession.ts` | Query (stream and JSON), session seed, history, delete | 4C | Complete |
| Mocks | `team4c/services/teamA/mock.ts`, `teamB/mock.ts`, `services/transcript/mock.ts` | Development mocks (refused in production by Task 10) | 4C | Complete |
| Video player | `components/video/VideoPlayer.tsx` | video.js plus YouTube tech, seek subscription | 4C | Complete |
| Network intelligence | `lib/networkMonitor.ts`, `networkQuality.ts`, `components/network/*` | Offline and slow detection, notices | 4C | Complete |
| Health, env, indexes | `app/api/health`, `lib/productionEnv.ts`, `instrumentation.ts`, `lib/requiredIndexes.ts`, `scripts/ensure-indexes.ts` | Task 10 hardening | 4C | Complete |
| Mongo models | `team4c/models/*.ts` | User, Workspace, Conversation, Message, File, RevokedSession | 4C | `File.currentIngestionGeneration`, `extractedPages` unused by the current path (P3) |
| Canonical query API | `app/api/canonical_query.py` | Query/stream, decline and support checks, follow-up rewrite, sessions | Shared integration | Complete; quality items in handover |
| Canonical ingest API | `app/api/ingest_v1.py`, `app/services/ingest_store.py`, `app/services/source_fetch.py` | Jobs, generations, PDF and YouTube ingest, delete, recovery | Shared integration | Complete; ING-01..04 in handover |
| Service auth, errors, production | `app/core/auth.py`, `errors.py`, `production.py`, `app/models/canonical.py` | JWKS verify, safe error envelope, allowlist | Shared integration (Task 10 Team 4C) | Complete |
| Hybrid retriever | `app/services/hybrid_retriever.py`, `bm25_index.py`, `embedder.py`, `vector_store.py`, `local_qdrant.py` | BM25 plus vector retrieval with RRF; scoping added by integration | Team 4B (inferred); scoping shared | Complete; RET-01..03 in handover |
| Generator | `app/services/llm_generator.py`, `ollama.py` | Prompt, citation rules, streaming | Team 4B (inferred); streaming shared | Complete; GEN-01..08 in handover |
| Conversation memory | `app/services/conversation.py` | RAG session turns (FakeRedis/Redis) | Team 4B (inferred); tenant methods shared | Complete |
| LAYA re-ranker | `app/services/laya_decision.py` | Optional decision layer | Team 4B (inferred) | Disabled in the launcher |
| Legacy ingestion and processors | `app/api/ingestion.py`, `videos.py`, `youtube.py`, `okf.py`, `app/processors/*`, `app/services/media.py`, `video_transcriber.py`, `chunking.py` | Workbench ingestion (docx/txt/video/YouTube/OKF) | Team 4A (inferred) | **Not used by EduCopilot**; blocked in production (Task 10). `youtube_processor`/`chunking` reused by `ingest_v1` |
| Legacy workbench UI | `app/static/*` | Team 4AB developer workbench | Team 4AB | Not part of the product |

---

## 4. Complete Student Journey

### 4.1 Account and authentication

| Step | Implementation | Gaps |
|---|---|---|
| Signup | Client and server validation with max lengths (Task 2), 409 on duplicate email, rate limit, then automatic sign-in and `/dashboard` (`signup/page.tsx` l.73–82) | None |
| Login | Generic "Invalid email or password", neutral message on CSRF failure, rate limit | None |
| Logout | `logout-menu-item.tsx` → `signOut` → `sid` revoked (Task 8) | None |
| Session restoration | JWT cookie; 30-day default lifetime | — |
| Protected pages | `proxy.ts` redirects to `/login` | **No `callbackUrl`.** After login the student always lands on `/dashboard`, not the workspace they opened (P3, PCA-17) |
| Session expiry mid-use | Routes return 401 JSON | **Not handled in the client:** sidebar shows "Couldn't load history", chat shows an error with Retry, uploads fail. No redirect or "session expired" message (P2, PCA-08) |
| Signed-in user visits `/login` | No redirect | Minor (P3) |

### 4.2 Workspace management

Create (validated name), list, open, switch (`WorkspaceSwitcher`) and delete (confirm dialog; cascade: retrieval first, then bytes, Files, Messages, Conversations, Workspace) are implemented. Gaps: **no rename** (no `PATCH /api/workspaces/[id]`) (P3, PCA-18). Workspace delete does **not** delete backend RAG sessions; conversation delete does (P3, PCA-14; sessions expire by TTL).

### 4.3 Learning materials (PDF)

| Behaviour | Status |
|---|---|
| PDF-only upload, MP4 rejected with a clear message | Prior evidence (Task 1) |
| Validation (type, 50 MB) | Confirmed (code) `lib/validation.ts` |
| Upload progress | XHR byte progress (`UploadTracker`) |
| Duplicate content in the same workspace | Reused, not duplicated (Task 8; `resolveUploadedFile`, unique partial index) |
| Ingestion status | `uploading → processing → ready/failed`, polled |
| Failed ingestion and retry | `POST …/retry` only for `failed`. **A File left in `uploading`/`processing` by a server restart can never be retried or re-uploaded** (409 "already in progress"); only deletion clears it (P2, PCA-15). Concurrent retries are not atomic (P3) |
| Scanned PDF | Fails with a misleading message (ING-02, already handed over) |
| Delete | Retrieval removal first, then bytes and record (integration audit fix) |
| Viewing | Opens the stored PDF in a new tab (session-authenticated) |

### 4.4 YouTube materials

Validation and video-ID extraction (`youtubeVideoIdFrom`), caption ingestion, timestamped chunks, citation seek and playback are implemented (prior evidence: Task 4). Transport and no-caption errors are classified (Task 8). **Gaps:** duplicate submissions are not prevented (P2, PCA-02, §5.4). Track language policy and noise detection are already handed over (ING-03, ING-04). The ingested caption language is not shown to the student (ING-04 supporting).

### 4.5 Chat and question answering

| Behaviour | Status |
|---|---|
| New conversation | "New chat" clears the active id; the hook adopts the newest *empty* conversation or creates one |
| Ask, stream, answer | Implemented; answer text is released only after verification; optional draft area |
| Long waits | "Thinking…", then after 15 s "Still working…"; a 240 s watchdog abandons a stuck stream |
| Stop generation | **Not available** (P1, PCA-01) |
| Typing the next question while streaming | **Blocked:** the input is `disabled={!canSend}` (`ChatPanel.tsx` l.387) |
| Citations | Chips with name and page or timestamp; "Source unavailable" for deleted files |
| Follow-ups | Backend session history plus DF-01 follow-up rewrite. Quality issues GEN-04 and FU-01 already handed over |
| Errors | Inline error with Retry; network versus server distinguished. Over-length question (>2000 chars) yields "Invalid query request." and Retry repeats it (P3, PCA-10) |
| History restoration | Prior evidence (History Restoration report); RAG session re-seed |
| Rate limit | Per-user chat limit with a friendly 429 message |

### 4.6 Conversation management

| Capability | Status |
|---|---|
| Create, switch, restore | Implemented |
| List | **Newest 30 only.** The API returns `nextCursor` but the sidebar never requests more (`ConversationSidebar.tsx` l.103–113; API page size 30, `conversations/route.ts` l.65) (P2, PCA-06) |
| Auto title | First 60 characters of the first question, atomic (`chat/route.ts` l.381–395) |
| Rename | **Not implemented** (P2, PCA-04) |
| Delete | Implemented with confirmation. **The button is `opacity-0 group-hover:opacity-100` only** (l.280), so it is invisible on keyboard focus and on touch screens (P2, PCA-07) |
| Search | Not implemented (P3, part of PCA-06) |
| Drafts | Not preserved per conversation (P2, PCA-05) |
| Last-open conversation after reload | `activeConversationId` is not persisted (`appStore.ts` `partialize` l.376). A reload opens an empty or new conversation, not the last one (P3, product choice) |
| Cross-user access | Prevented (`assertConversationOwnership`; Task 5) |

### 4.7 Account and settings

There is **no settings, profile, password-change, forgot-password, session-list or account-deletion feature** (confirmed: no such routes under `team4c/app` or `team4c/app/api`). Logout is the only account control. See §5.5 and §5.6.

---

## 5. Product Completeness Assessment

### 5.1 Stop AI generation

| Aspect | Finding | Evidence |
|---|---|---|
| Visible Stop control | **None** | `ChatPanel.tsx` l.382–399: only Input and Send |
| Frontend streaming state | `useChat` provides `stop()`, but `useChatStream` does not destructure or return it | `useChatStream.ts` l.437, return l.774–784 |
| Request cancellation (Next.js) | **Implemented:** `request.signal` passed to Team B; abort produces no persistence and no error report | `chat/route.ts` l.602–625, l.684–724; test `chat-api.test.ts` ~l.2484–2525 |
| Backend cancellation | **Implemented:** `fetch(signal)` → Starlette 0.41.3 `listen_for_disconnect` cancels the generator → `aclosing(generate_stream)` → Ollama stream closed | `teamB/client.ts` l.150–157; `canonical_query.py` l.668; `tests/test_stream_drafts.py::test_cancelling_during_drafts_closes_the_model_stream_and_saves_nothing` |
| Partial response | Not persisted on abort; the client's `handleFinish` ignores `isAbort` | `useChatStream.ts` l.387–399 |
| Loading-state cleanup | AI SDK resets `status`; draft cleared on abort | l.249 |
| Subsequent message | Should work (status returns to `ready`) | Unverified in a browser |
| Navigation during generation | Not cancelled, by design: the answer is attributed to and persisted in the originating conversation | `useChatStream.ts` l.176–192, `useChatStream-requestAttribution.test.tsx` |
| Error vs cancellation | Distinguished (`isAbort` path, `499` response) | `chat/route.ts` l.170–173 |
| Effectiveness | Once a Stop button calls `stop()`, cancellation is **real end to end**, not cosmetic, by the chain above. Residual edge: if the abort lands after the backend's `_save` but before Next.js persists, the RAG session holds a turn Mongo lacks (window of milliseconds; P3) | `canonical_query.py` l.685–686 |

**Status:** Missing (UI only). **Owner:** Team 4C. **Contract change:** none. **4AB coordination:** none.
**Product decisions:** keep or discard partial text on Stop (recommended: discard, matching the "verified answers only" design; the user question handling follows PCA-03).

### 5.2 Rename conversations

| Aspect | Finding |
|---|---|
| Rename control or edit UI | None (`ConversationSidebar.tsx`) |
| API | None. `app/api/conversations/[id]/route.ts` has only `DELETE`; the only `PATCH` is `[id]/scope` |
| Persistence | `Conversation.title` exists (required, trimmed, **no max length**) |
| Interaction with auto-title | Auto-title only replaces the literal "New conversation" atomically, so a user-set title would be preserved (`chat/route.ts` l.386–389). **Edge:** renaming *to* "New conversation" would let the next question overwrite it (accept or forbid) |
| Validation | None today. `POST …/conversations` accepts any-length `title` (l.188) (P3) |

**Status:** Not implemented. **Owner:** Team 4C. Reuse `assertConversationOwnership` (same 404 semantics). No contract change; the backend never sees titles.

### 5.3 Preserve questions and drafts

| Scenario | Behaviour (code) | Verdict |
|---|---|---|
| Unsent text, switch conversation (same workspace) | `input` is one `useState` in `ChatPanel`, which is **not keyed by conversation** (`workspace-dashboard-shell.tsx` l.307), so the text **carries over into the other conversation** | Defect (P2, PCA-05); code inspection, unverified in a browser |
| Unsent text, switch workspace / route change / refresh | Component remounts; text lost | Gap (P2, PCA-05) |
| Streaming, then switch conversation | Request continues; answer saved to the original conversation; returning shows it after history reload | Correct (tests: requestAttribution, historyReadiness) |
| Request-to-conversation association | `ChatRequestRecord` per `chatId`; `conversationId` captured server-side | Correct |
| Duplicate messages | Seeding once per conversation; `seededForRef`; offline-replay de-duplication | Correct (tests) |
| **Question whose answer fails, is cancelled or is refused by an LLM outage** | The user `Message` is written **only** in `finalizeAnswer` after a complete answer (`chat/route.ts` l.363). On error or abort the question exists only in client memory and **disappears on refresh or conversation switch** | Gap (P2, PCA-03). Product decision: save the question with a "no answer" marker? |
| Typing while streaming | Input disabled | UX gap (folded into PCA-01) |

**Owner:** Team 4C. **Product decision:** draft persistence scope (memory only, or `sessionStorage` per conversation; recommended: per-conversation in memory plus `sessionStorage`, never `localStorage`, so drafts do not survive logout on shared computers).

### 5.4 YouTube duplicate handling

| Case | Behaviour | Evidence |
|---|---|---|
| Same video, same workspace | **New File and new ingestion every time.** The YouTube branch dedups only by `uploadIdempotencyKey`, and the client mints a fresh `crypto.randomUUID()` per submit | `files/route.ts` YouTube branch; `workspace-files.tsx` l.414 |
| URL variants (`youtu.be/ID`, `watch?v=ID&t=30`) | Stored as the raw trimmed URL (`originalName`, `storageUrl`); no canonical video ID stored | `files/route.ts`; `services/storage.ts` `referenceYoutubeUrl` |
| Same video, different workspaces | Separate Files (correct: isolation) | — |
| Concurrent submissions | No unique index on `(workspaceId, videoId)`, so both succeed | `models/File.ts`; `lib/requiredIndexes.ts` |
| Failed retry | `POST …/retry` re-uses the same File (correct) | retry route |
| Backend | Dedups jobs per `document_id` (= File id) only, so two Files mean two documents and duplicate chunks | `ingest_v1.py` l.421 |
| Student impact | Duplicate material cards; duplicate chunks crowd top-k retrieval; duplicate citation chips to the same moment | Unverified live (logic is direct) |

**Status:** Not handled. **Owner:** Team 4C (dedup belongs with the File record, mirroring Task 8's `contentSha256`). **Contract change:** none. **Index change:** a new partial unique index on `(workspaceId, youtubeVideoId)` would need the Task 10 index tooling extended plus a duplicate pre-check. That is an operational change requiring approval; existing duplicates must be reported, never auto-deleted.

### 5.5 Account deletion (inspected, not implemented)

**Data a full deletion must cover:**

| Data | Location | Existing deletion path | Notes |
|---|---|---|---|
| User | Mongo `users` | None | — |
| Sessions | JWT cookies; `revokedsessions` | Revocation is **per `sid` only**; the jwt callback does **not** check that the user still exists (`authCallbacks.ts` l.44–58) | A deleted user's other browsers stay signed in until token expiry (up to 30 days) and could create new workspaces under a dangling `userId`. **Prerequisite:** a user-level check (user exists, or a `sessionsValidAfter` timestamp) |
| Workspaces → files → bytes → backend chunks | Mongo, `.local-uploads/<workspaceId>`, Qdrant, ingest registry | `DELETE /api/workspaces/[id]` cascade (retrieval first) | Reusable per workspace |
| Conversations, messages | Mongo | Workspace cascade | — |
| RAG sessions | FakeRedis/Redis | Only per conversation; **not** on workspace delete | TTL 1800 s expiry |
| Backend ingest registry and job records | `data/ingest` (per workspace) | Tombstoned, not purged | Job records may hold titles and source origins. **Retention decision needed** |
| In-flight ingestion or chat | Request-scoped | — | Deletion during an upload or answer can leave orphaned messages or a File save error (PCA-13) |
| Rate-limit and revocation memory | Process memory | — | Expires naturally |
| Logs | Server logs | — | Contain ids, not content (Task 3 sanitisation) |

**Decisions required before implementation:** hard or soft delete, and the grace period; re-authentication (password) required; behaviour on partial failure (retry queue versus all-or-nothing); retention of backend job metadata and logs; confirmation UX and wording; whether a backend workspace-purge endpoint is wanted instead of per-document deletes (would be a contract addition with Team 4AB/shared integration).

### 5.6 Additional product features (only those with clear benefit)

| Feature | Current | Recommendation |
|---|---|---|
| Load more and search conversations | First 30 only | **Do** load more (small). Search: optional, title-only first |
| Session-expired handling | Generic errors | **Do:** detect 401 → toast and redirect to `/login?callbackUrl=` |
| Stuck File recovery | Delete only | **Do:** allow retry for stale `uploading`/`processing` (age threshold) |
| Keyboard and touch access to delete | Hidden | **Do:** `focus-visible:opacity-100`, always visible on touch |
| Question length guidance | None | **Do:** `maxLength=2000` plus counter, matching backend `max_query_length` |
| Workspace rename | None | Optional (P3) |
| Settings or profile, password change, forgot password | None | Product decision. Password reset needs email delivery (external dependency) |
| Answer feedback (thumbs) | None | Optional; useful for Team 4AB quality data, needs a storage decision |
| Show ingested caption language | None | Supports ING-04; small |
| Multi-line input | Single-line `Input` | Optional (P3) |

---

## 6. Frontend/Backend Integration

### 6.1 Actual contracts in use

| Contract | Request | Response | Auth |
|---|---|---|---|
| Next → `/v1/ingest` | `{document_id, file_type: pdf|youtube, file_url}` | `{job_id, document_id, generation, state:"ready", chunks_indexed}`; errors as a safe envelope with status codes | ES256, `aud=team4a-ingestion`, `scope=ingest` |
| Next → `DELETE /v1/documents/{id}` | — | `{document_id, state:"deleted"}` (idempotent) | same |
| Next → `/api/v1/query/stream[?draft=1]` | `{query, session_id, retrieval_config{document_ids?}}` | NDJSON `delta`/`draft`/`done{answer, source_attributions, grounded, chunks_retrieved…}`/`error{detail}` | ES256, `aud=team4b-query` |
| Next → `/api/v1/sessions/{id}/seed|history|DELETE` | `{turns:[{role,content}]}` | seed 409 if exists | same |
| Browser → `/api/chat` | AI SDK body: `messages[]` (full list), `workspaceId`, `conversationId`, `videoTimestamp` | AI SDK UI stream with `data-citations`, `data-draft` parts | session cookie |

### 6.2 Integration observations

| ID | Observation | Severity |
|---|---|---|
| I-1 | `team4c/docs/api-contracts.md` still says "PROPOSED — NOT YET CONFIRMED" and documents the Phase 1 mock shapes (`/ingest`, `/query`, `ingestionId` polling), not the live canonical contract | P3 (documentation drift) |
| I-2 | `teamA.checkStatus` is a stub returning `ready`; the backend is synchronous. `File.ingestionId` is a synthetic string; `File.currentIngestionGeneration` and `extractedPages` are not written by the current path | P3 (dead fields; keep until a cleanup is approved) |
| I-3 | Ingestion runs inside the upload HTTP request with **no timeout** on the Team A `fetch` (`teamA/client.ts`). A hung backend holds the request and leaves the File `processing` | P2 (part of PCA-15) |
| I-4 | The browser sends the **entire message list** on every chat request (AI SDK default); the route uses only the last user message | P3 (payload grows with conversation length) |
| I-5 | Error mapping exposes service-level wording to students ("Query service authentication failed.") | P3 |
| I-6 | Backend and Mongo histories are two stores: the backend `_save`s before Next.js persists, so a crash or abort between them diverges briefly. Restoration only seeds when the backend session is missing, so divergence is not repaired | P3 |
| I-7 | No duplicated responsibilities that cause defects were found: citation filtering exists in both layers deliberately (defence in depth) | — |

---

## 7. AI/RAG and Citation Integration

This audit did **not** re-run the benchmark. Findings below cite `docs/ai-quality/AI_Quality_Benchmark_Report.md` (run `baseline-run1`), the multilingual matrix and `docs/team4ab-handover/`.

| Topic | Integration status | Quality status (prior evidence) |
|---|---|---|
| Workspace and source scoping | Token workspace plus persisted `sourceScopeDocumentIds`; empty-but-set scope never widens (`Conversation.ts` l.52–78) | Citation scope 100% valid |
| Conversation history | Backend session plus DF-01 rewrite; re-seed on expiry | Follow-ups 4/14 pass (GEN-04, FU-01) |
| Streaming format | Verified-then-stream; drafts opt-in | — |
| PDF page citations | Page-exact chunks; `#page=N` open | 95% point at the supporting page |
| YouTube timestamp citations | Segment-exact; seek after metadata | Task 4 verified |
| Refusals / no-source | 0 citations on refusal; `grounded:false` / `chunks_retrieved:0` suppress chips | VAL-01/02/03 open |
| Cross-language | Passes through; no UI language handling | GEN-03, VAL-05, 4C-01 open |
| Service unavailable | 502/503 mapped to friendly text; stream `error` event | Task 8 verified |

**New AI/RAG defects found in this audit: none.** The 22 handed-over items stand. Ownership: Team 4AB 8, shared integration 9, joint 4, Team 4C 1.

---

## 8. Data and Storage Lifecycle

```mermaid
erDiagram
  USER ||--o{ WORKSPACE : owns
  WORKSPACE ||--o{ FILE : contains
  WORKSPACE ||--o{ CONVERSATION : contains
  CONVERSATION ||--o{ MESSAGE : has
  CONVERSATION |o--o| RAG_SESSION : "ragSessionId (backend)"
  FILE ||--o| BACKEND_DOCUMENT : "document_id = File._id"
  BACKEND_DOCUMENT ||--o{ CHUNK : "generation-tagged (Qdrant)"
  USER ||--o{ REVOKED_SESSION : "sid (no userId stored)"
```

| Lifecycle event | Behaviour | Gap |
|---|---|---|
| File delete | Retrieval first (stop on failure), then bytes, then record | Delete during an in-flight hand-off: `handOffToTeamA` later `save()`s a deleted document, so the upload request errors (P3, PCA-13). The backend tombstones correctly |
| Conversation delete | Messages, then conversation, then RAG session (best effort) | Delete during streaming: `finalizeAnswer` still creates Messages for the deleted conversation, leaving **orphans** (P3, PCA-13) |
| Workspace delete | Retrieval, bytes, Files, Messages, Conversations, Workspace | RAG sessions not deleted (TTL) (P3, PCA-14). Same mid-stream orphan risk |
| Partial failure | Children-first ordering keeps the parent reachable for retry | Acceptable |
| Duplicates | PDF: prevented. YouTube: **not** (PCA-02) | — |
| Stuck states | `uploading`/`processing` with no recovery but delete | PCA-15 |
| Revocations | TTL at `exp` + 1 h | Per `sid` only (§5.5) |
| Persistence after refresh | Conversations, messages, files, scope persist. Unsent drafts, failed questions and the active conversation do not | PCA-03, PCA-05 |

No database queries were run. Index status is per Task 10 (10/10 on `edu-copilot-team-c`, read-only).

---

## 9. Defect Register

New findings from this audit. AI/RAG items remain in `TEAM4AB_DEFECT_REGISTER.md` and are not duplicated.

| ID | Issue | Evidence | Severity | Owner | User Impact | Recommended Fix |
|---|---|---|---|---|---|---|
| PCA-01 | No Stop-generation control; input disabled while streaming | `ChatPanel.tsx` l.382–399, l.387; `useChatStream.ts` l.437 (no `stop`) | **P1** | Team 4C | Student trapped for 9–140+ s (up to the 240 s watchdog) on an unwanted or wrong question | Expose `stop()`; Stop button while `isStreaming`; clear draft; keep the backend chain as is |
| PCA-02 | Same YouTube video can be added repeatedly to one workspace | `files/route.ts` YouTube branch; `workspace-files.tsx` l.414 | P2 | Team 4C | Duplicate cards, double ingestion cost, duplicate chunks crowding retrieval and citations | Store canonical `youtubeVideoId`; look up `(workspaceId, videoId)` before create (reuse `resolveExistingAttempt`); optional partial unique index via the Task 10 tooling |
| PCA-03 | A question is not saved when its answer fails, is aborted or errors | `chat/route.ts` l.363 (user Message only in `finalizeAnswer`) | P2 | Team 4C (product decision) | Question vanishes after refresh; history looks incomplete | Persist the user Message before querying, with a status (`answered`/`failed`/`stopped`), or keep as is by decision |
| PCA-04 | No conversation rename | No `PATCH` in `app/api/conversations/[id]/route.ts`; no UI | P2 | Team 4C | Truncated auto-titles cannot be corrected | `PATCH /api/conversations/[id]` (ownership, 1–100 chars, trimmed) plus inline edit in the sidebar |
| PCA-05 | Unsent question shared across conversations, lost on navigation | `ChatPanel.tsx` l.89; not keyed (`workspace-dashboard-shell.tsx` l.307) | P2 | Team 4C | Text typed for one conversation appears (and can be sent) in another; drafts lost | Per-conversation draft map (store or `sessionStorage` keyed by user plus conversation), cleared on logout |
| PCA-06 | Sidebar shows only the newest 30 conversations; no search | `ConversationSidebar.tsx` l.103–113; route page size 30 | P2 | Team 4C | Older conversations unreachable from the UI | "Load more" via `nextCursor` (`useInfiniteQuery`); title search optional |
| PCA-07 | Conversation delete button invisible on keyboard focus and on touch | `ConversationSidebar.tsx` l.280 | P2 | Team 4C | Keyboard and mobile users cannot delete conversations | `focus-visible:opacity-100`, always visible at narrow widths and when `(hover: none)` |
| PCA-08 | Session expiry mid-use not handled in the client | No 401 handling in `components/`, `hooks/`, `lib/`; `proxy.ts` sets no `callbackUrl` | P2 | Team 4C | Confusing errors; Retry cannot succeed | Central 401 handler: toast, `signOut({redirect})`, `/login?callbackUrl=` |
| PCA-09 | Conversation creation failure leaves chat silently disabled | `useActiveConversation.ts` l.103–115 (console only) | P3 | Team 4C | Disabled chat with no explanation until reload | Expose an error state plus retry in `ChatPanel` |
| PCA-10 | Over-length question gives an unhelpful error | Backend `max_query_length=2000` (`config.py` l.157); route maps 422 to "Invalid query request." | P3 | Team 4C | Retry repeats the failure | `maxLength`, counter, specific message |
| PCA-11 | No account settings, password management or account deletion | No routes or pages | Product decision (deletion: P2 if required by policy) | Product owner → Team 4C (+ shared for backend purge) | No self-service account control | Decide scope (§5.5) before building |
| PCA-12 | Sessions not tied to user existence; revocation per `sid` only | `authCallbacks.ts` l.44–58; `RevokedSession` has no `userId` | P3 now (prerequisite for PCA-11) | Team 4C | A deleted account's other sessions would keep working | User-level validity check (`sessionsValidAfter` or existence check with caching) |
| PCA-13 | Deletion during in-flight answer or ingestion leaves orphans or errors | `finalizeAnswer` creates Messages without re-checking the conversation; `handOffToTeamA` `save()` after delete | P3 | Team 4C | Orphaned unreachable Messages; occasional failed upload response | Conditional writes (verify parent exists, or `updateOne` with filter); treat a missing doc as cancelled |
| PCA-14 | Workspace delete does not delete RAG sessions | `workspaces/[id]/route.ts` l.98–129 vs conversation route l.67–82 | P3 | Team 4C | None visible (TTL expiry); data-hygiene only | Best-effort `deleteSession` per conversation, as in conversation delete |
| PCA-15 | Files stuck in `uploading`/`processing` cannot be retried or re-uploaded; no ingest timeout; concurrent retry race | `retry/route.ts` (only `failed`); `resolveExistingAttempt` → 409; `teamA/client.ts` fetch without timeout | P2 | Team 4C | Material permanently "processing" after a restart or hang; only delete recovers | Stale-state threshold (e.g. older than 15 min counts as failed for retry), `AbortSignal.timeout` on submit, atomic `findOneAndUpdate` on retry |
| PCA-16 | Contract doc stale; dead model fields | `team4c/docs/api-contracts.md`; `File.currentIngestionGeneration`, `extractedPages`; `checkStatus` stub | P3 | Team 4C | Onboarding confusion only | Update docs; schedule field cleanup separately |
| PCA-17 | Login loses the intended destination; signed-in users can open `/login` | `proxy.ts`; `login/page.tsx` l.47 | P3 | Team 4C | Extra navigation | `callbackUrl` round-trip; redirect authenticated users |
| PCA-18 | No workspace rename | No `PATCH /api/workspaces/[id]` | P3 | Team 4C | Typos permanent | Optional `PATCH` with existing name validation |
| PCA-19 | Full message list sent on every chat request | AI SDK default; route uses the last user message only | P3 | Team 4C | Larger requests in long conversations | `prepareSendMessagesRequest` to send only the last message |
| PCA-20 | Service-level error wording shown to students | `chat/route.ts` l.176–205 | P3 | Team 4C | Confusing message on misconfiguration | Generic student text; keep detail in logs |

No P0 findings. One P1.

---

## 10. Team Ownership Matrix

| Group | Findings |
|---|---|
| **Team 4A** (ingestion, inferred) | None new. Related open items already handed over: ING-01 (shared, 4AB supporting), ING-02 (OCR deferred in `media.py`) |
| **Team 4B** (AI/RAG, inferred) | None new. Open: GEN-01..08, RET-01, RET-02/03 (joint) |
| **Team 4C** | PCA-01 to PCA-10 and PCA-12 to PCA-20. All implementable independently: **no API contract change, no Team 4AB code** |
| **Shared integration** | None new. Open: VAL-01..05, FU-01, ING-01..04 |
| **Product decisions** | PCA-03 (save failed or stopped questions?), PCA-05 (draft persistence scope), PCA-11 / §5.5 (account deletion, settings, password reset), partial text on Stop, YouTube duplicate UX (silently reuse versus inform), whether a backend workspace-purge endpoint is wanted |

**Handover to Team 4AB:** no new defects. If account deletion is approved with full backend purge, request one **contract addition**: a workspace-level purge (documents, ingest registry, sessions) on the ingestion and query services, or confirmation that per-document `DELETE /v1/documents/{id}` plus registry tombstones meet the retention policy.

---

## 11. Testing and Verification Results

### 11.1 Newly executed in this audit

| Command (working directory) | Result |
|---|---|
| `npx vitest run tests/component/ChatPanel.test.tsx tests/component/ConversationSidebar.test.tsx tests/unit/conversation-delete-route.test.ts tests/unit/conversation-messages-route.test.ts tests/unit/m5-conversations-route.test.ts tests/unit/upload-dedup.test.ts tests/unit/files-api.test.ts tests/unit/useChatStream-draft.test.tsx tests/unit/useChatStream-requestAttribution.test.tsx tests/unit/useActiveConversation.test.tsx tests/unit/chat-api.test.ts tests/unit/teamB-client-stream.test.ts tests/unit/workspaces-api.test.ts tests/component/workspace-files-youtube-status.test.tsx tests/component/SourceAttribution.test.tsx` (`team4c/`) | **15 files passed, 370/370 tests passed**, 13.07 s |
| `.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider tests/test_canonical_query.py tests/test_canonical_sessions.py tests/test_ingest_v1.py tests/test_youtube_ingest_v1.py tests/test_document_delete.py tests/test_workspace_isolation.py tests/test_llm_stream.py tests/test_production_hardening.py` (repository root) | **288 passed, 1 skipped**, 0 failed, 135.94 s (the skip is Task 10's intentional allowlisted-history skip; 1 anyio deprecation warning) |
| `.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider tests/test_stream_drafts.py` (repository root) | **20 passed**, 0 failed, 4.07 s. Includes `test_cancelling_during_drafts_closes_the_model_stream_and_saves_nothing` |

**Totals for this audit:** frontend 370 passed (15 files); backend 308 passed, 1 skipped (9 files); 0 failures.

These confirm that the **existing** behaviour the findings rely on is as described (cancellation plumbing, attribution, deletion order, upload dedup, isolation). Passing tests do not contradict the gaps: **no existing test covers** a Stop control, rename, per-conversation drafts, YouTube duplicates, sidebar paging, or stale-File retry. That absence is itself evidence.

Not run: full suites, browser E2E (Playwright), live model or benchmark, MongoDB (no destructive or index operations).

### 11.2 Previously completed evidence (not re-run)

| Source | Result |
|---|---|
| Task 10 | Frontend full suite 91 files, 1,147/1,147; backend 798 passed, 5 skipped, 8 xfailed |
| Task 9 | Integration regression, production build |
| Task 7 | Browser E2E desktop and mobile |
| AI benchmark `baseline-run1` | 46 pass / 17 partial / 30 fail of 93 |

### 11.3 Smallest test per new finding

| ID | Focused test |
|---|---|
| PCA-01 | Component: Stop visible only while streaming and calls `stop`; hook: `stop` returned; nothing persisted (existing route abort test covers the server) |
| PCA-02 | Route unit: second POST with the same video ID (and a `youtu.be` variant) returns 200 with the same File id and calls hand-off once; concurrent pair yields one File |
| PCA-03 | Route unit: Team B error leaves exactly one user Message with the failed status (if approved) |
| PCA-04 | Route unit: PATCH owner 200, foreign 404, empty/too long 400; component: edit, save, refetch |
| PCA-05 | Component: type in A, switch to B (empty), back to A (restored); logout clears |
| PCA-06 | Component: `nextCursor` triggers load-more; the 31st item renders |
| PCA-07 | Component/a11y: delete button visible on focus (class assertion) plus axe |
| PCA-08 | Hook/component: 401 response triggers a redirect with `callbackUrl` |
| PCA-15 | Route unit: stale `processing` File is retryable; fresh one is still 409 |

---

## 12. Recommended Implementation Roadmap

Ordered by user impact, then severity, low complexity, few dependencies and low regression risk. All Team 4C unless noted.

| # | Task | Objective / Scope | Likely files | Owner | Depends on | Acceptance criteria | Focused tests |
|---|---|---|---|---|---|---|---|
| R1 | **Stop generation** | Let students cancel a streaming answer | `hooks/useChatStream.ts`, `components/chat/ChatPanel.tsx` | 4C | Decision: discard partial (recommended) | Stop button replaces Send while streaming; upstream request aborted; no Message persisted; input re-enabled; next question works; Stop ≠ error UI | ChatPanel and hook tests; existing chat-api abort tests stay green |
| R2 | **YouTube duplicate prevention** | One File per video per workspace | `app/api/workspaces/[id]/files/route.ts`, `lib/validation.ts` (reuse `youtubeVideoIdFrom`), `models/File.ts` (`youtubeVideoId`), `lib/requiredIndexes.ts` (optional) | 4C | Decision on the UX message; index install needs approval | Same ID (any URL form) returns the existing File (`reusedExisting`); failed File re-hands off; concurrent → one File | `files-api`, `upload-dedup` extensions |
| R3 | **Conversation rename** | Edit titles | `app/api/conversations/[id]/route.ts` (PATCH), `ConversationSidebar.tsx`, `lib/validation.ts` | 4C | — | Owner-only; 1–100 chars; persists after refresh; keyboard accessible (Enter saves, Esc cancels); auto-title never overwrites | Route and component tests |
| R4 | **Per-conversation drafts** | No cross-conversation leakage; survive switching | `ChatPanel.tsx`, `store/appStore.ts` (non-persisted map or `sessionStorage`) | 4C | Decision on persistence scope | Draft restored per conversation; never shown in another; cleared on send and logout | Component test |
| R5 | **Sidebar paging and a11y** | Reach all conversations; accessible delete | `ConversationSidebar.tsx` | 4C | — | Load more until `nextCursor` is null; delete visible on focus and touch | Component plus axe |
| R6 | **Session-expiry handling** | Clear recovery from 401 | small fetch helper, `proxy.ts`, `login/page.tsx` | 4C | — | 401 → toast plus redirect to `/login?callbackUrl=` → back to the workspace | Unit/component |
| R7 | **Stale ingestion recovery** | No permanently stuck materials | `retry/route.ts`, `lib/ingestion.ts`, `services/teamA/client.ts` | 4C | Decide stale threshold | Stale `processing` retryable; submit timeout; atomic retry | Route tests |
| R8 | **Persist unanswered questions** | History completeness | `app/api/chat/route.ts`, `models/Message.ts`, `ChatPanel.tsx` | 4C | **Product decision** | Failed or stopped question visible after refresh with a status; never sent as context to the backend | Route tests |
| R9 | **Small fixes bundle** | PCA-09, 10, 13, 14, 17, 19, 20 | various 4C | 4C | — | Each per the register | Per item |
| R10 | **Account deletion** | Full lifecycle | new route plus UI, `authCallbacks.ts` (PCA-12), workspace cascade reuse; possibly backend purge | 4C + shared | **Product decisions (§5.5)**; possibly a Team 4AB contract addition | Per approved spec; partial-failure safe; all sessions invalidated | Dedicated plan |
| — | **AI/RAG quality** | Existing 22 items | per handover | 4AB / shared | Team 4AB schedule | per handover | `tests/ai_quality` |

---

## 13. Deployment Readiness

Task 10 delivered: production backend allowlist (fails closed), loopback binding (`start:prod`), production environment validation on both services, opt-in HSTS, a non-destructive index tool (real database 10/10, read-only), revocation TTL margin, health endpoints, and multi-process revocation verification (3 processes, one host).

**Remaining external requirements (not verified here or in Task 10):** TLS termination and certificate at a reverse proxy; real domain and `AUTH_URL=https://…`; a single host running Next.js, FastAPI, Ollama (with models) and MongoDB (or Atlas) access; process supervision and restarts; backups of MongoDB, `team4c/.local-uploads`, `data/qdrant` and `data/ingest`; log retention; firewalling of backend and Ollama ports. **Horizontal scaling is not supported** (local disk, embedded Qdrant, in-memory limiters and session store).

This audit adds one deployment-relevant note: a process restart during ingestion leaves Files stuck (PCA-15). Fixing R7 before a hosted pilot is advisable.

---

## 14. Known Limitations

- **No browser verification** in this audit. UI findings (PCA-05, PCA-07) are from code; PCA-07 follows directly from the CSS classes.
- **No live services:** backend cancellation is evidenced by a unit test plus framework code (Starlette 0.41.3 `listen_for_disconnect`), not a live Ollama run.
- **4A/4B split inferred** (joint repository, single commit).
- Answer quality is taken from the benchmark (AI-reviewed; flagged in that report as needing human confirmation).
- Database state (orphans, duplicates) **not queried**. Lifecycle findings describe what the code can produce, not counts in the real database.
- Intentional exclusions: MP4 ingestion (Task 1), OCR (ING-02), multi-instance deployment.

---

## 15. Final Recommendation

1. **Is the integrated application functionally complete?** For its core learning loop, **yes**: upload, ingest, ask, stream, cite, persist and restore all work with strong isolation. As a product, **not yet**: conversation management and account controls are incomplete, and answer correctness has known open P0/P1 items owned mainly by Team 4AB and shared integration.
2. **What genuinely remains?** Team 4C: Stop (P1); YouTube dedup, rename, per-conversation drafts, sidebar paging and a11y, session-expiry handling, stale-ingestion recovery (P2); a P3 bundle. Product decisions: unanswered-question persistence, account deletion and settings. Team 4AB and shared: the existing 22-item quality handover.
3. **Implement next:** R1 Stop, R2 YouTube dedup, R3 rename, R4 drafts, R5 sidebar, R6 401 handling, R7 stale ingestion.
4. **Hand to Team 4AB:** nothing new. Keep the existing handover; add a possible purge-endpoint request only if account deletion is approved.
5. **Product-owner decisions:** partial text on Stop; saving failed or stopped questions; draft persistence scope; YouTube duplicate UX; account deletion (hard or soft, re-auth, retention, backend purge); settings and password reset (email dependency).
6. **Do not change:** Team 4AB prompts, models, embeddings, retrieval and ranking; the canonical ingest and query contracts; the verified-then-stream design; request-attribution logic; the ownership and 404 pattern; Task 10 production configuration; existing MongoDB indexes (additions only via the approved tool).
7. **Before final handover:** implement and test the approved R-items; run full frontend and backend suites plus the targeted E2E specs; update `team4c/docs/api-contracts.md` to the live contract; get human confirmation of the AI benchmark review; record product decisions; complete the Task 10 hosting checklist on the real host.

---

*Audit only. No application source, configuration, `.env`, database record, uploaded file, index or Git state was modified. The only file created is this report.*
