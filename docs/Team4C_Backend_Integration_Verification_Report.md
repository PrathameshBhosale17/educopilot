# Team 4C — Task 6: Backend Integration and Full Backend Test Suite Verification

| Item | Detail |
|---|---|
| Date | 19 November 2026 (06:59–07:18 UTC) |
| Branch | `integration/4c-contract` (unchanged; nothing staged, committed, pushed, stashed, reset or cleaned) |
| Full backend suite | **624 tests: 620 passed, 4 skipped, 0 failed, 0 errors, 0 xfail; exit 0** (47.7 s). The 4 skipped interop tests **passed 4/4** in a supplementary run with their inputs supplied |
| Contracts (live, Team 4C's real clients) | **24/24 passed** (run 2: 23/23, plus run 1's session-drop check) |
| Live end-to-end smoke | **14/14 passed** (13 UI/API steps + orphan check) |
| Reliability (isolated instances) | **11 valid checks passed**. Invalid or environmental attempts are recorded separately |
| Defects | **Team 4C: none, no code changed.** **Shared integration backend: 1** (decline detection, §12), plus 2 low-severity notes |
| Evidence | `docs/evidence/backend-integration/` (SHA-256 list in `meta/SHA256SUMS.txt`) |

The test levels are reported separately below:
- **Unit / in-process integration:** pytest with mocked or in-memory services.
- **Live integration:** Team 4C's real clients against the running backend.
- **Live end-to-end:** the real browser UI → Next.js → backend → Qdrant / Ollama / MongoDB.

## 1. Architecture and ownership

The ownership boundaries come from the integration handover (§3.1, §8.4) and the original `D:\Accion-Project\team4ab`, as in Tasks 3–5.

| Concern | Implementation | Owner |
|---|---|---|
| App start / stop | `app/main.py` `create_app` + lifespan: settings, vector store (local / demo / external), conversation store (Redis / FakeRedis), Ollama supervisor (reuses a running server; only stops a child it started), `build_service_jwt_verifier`, routers | Team 4AB base, extended by integration |
| Configuration | `app/core/config.py` (pydantic-settings, `.env` optional; none present in the repository root) | Team 4AB + integration fields (JWT, ingest) |
| Service-to-service auth | Team 4C `lib/serviceJwt.ts` mints ES256 JWTs (`sub`, `workspace_id`, `scope`, `aud`, `iat`, `exp`, `jti`, `kid`, 300 s). Backend `app/core/auth.py`: JWKS, issuer, audience/scope (`team4a-ingestion`/ingest, `team4b-query`/query), max TTL, **single-use jti** | Team 4C client / integration |
| Workspaces, conversations, persistence | Team 4C Next.js routes + MongoDB (`team4c/models`). The backend never sees users; it gets the workspace from the token and a session ID per conversation | Team 4C |
| Ingestion | `POST /v1/ingest` (`app/api/ingest_v1.py`, synchronous), ingest store with generations (`app/services/ingest_store.py`), source fetch from allow-listed origins with a capability (`app/services/source_fetch.py`) | Integration |
| PDF / YouTube extraction | `extract_pdf_pages` (pypdf); `fetch_youtube_transcript` (youtube-transcript-api) + `youtube_chunks` | Integration (+ Team 4AB `youtube_processor`) |
| Vector storage | `app/services/vector_store.py` (tenant collections, typed filters, legacy routes refused), `local_qdrant.py` (thread-safe embedded client) | Team 4AB + integration |
| Dense + BM25 + RRF | `app/services/hybrid_retriever.py` (`retrieve_scoped`), `bm25_index.py`, embeddings via Ollama (`app/api/ingestion.py` `embed`) | Team 4AB (scoping: integration) |
| Generation and streaming | `app/services/llm_generator.py` (llama3, deadline, circuit breaker), `app/api/canonical_query.py` NDJSON stream | Team 4AB / integration |
| Citations | `canonical_query._attribution` (only from stored metadata), decline guard `_declines`; Team 4C `app/api/chat/route.ts` adapts and filters to the workspace's files | Integration / Team 4C |
| Delete / retry | `DELETE /v1/documents/{id}` (workspace from the token, idempotent); Team 4C file/workspace delete and retry routes | Integration / Team 4C |
| Errors | `app/core/errors.py`: `{"error":{"code","message"[,"fields"]}}`, fixed messages; Team 4C maps statuses to fixed user text | Integration / Team 4C |

### Contracts (as implemented and verified, §5)

| Call | Request | Response |
|---|---|---|
| `POST /v1/ingest` (ingest token) | `{document_id, file_type: "pdf"\|"youtube"\|"mp4", file_url, title?}` (closed model) | 200 `{job_id, document_id, generation, state:"ready", chunks_indexed, error:null}`; errors 401/403/409/413/422/429/502/503 envelope. Team 4C reads `document_id`, `generation` and the status code |
| `DELETE /v1/documents/{id}` (ingest) | — | 200 (idempotent) / 503 |
| `GET /v1/ingest/jobs/{id}` (ingest) | — | job status / 404 |
| `POST /api/v1/query` (query token) | `{query, session_id: UUIDv4\|null, retrieval_config: {top_k?, score_threshold?, search_mode?, document_ids?}\|null}`; `collection_filter` is refused | `{answer, session_id, source_attributions[], retrieval_metadata:{chunks_retrieved, grounded, model, search_mode}}` |
| `POST /api/v1/query/stream` | same | `application/x-ndjson`: `{"type":"delta","text"}`… then exactly one `{"type":"done", …query body}` or `{"type":"error","detail"}`; `?draft=1` adds `draft` events |
| Attribution (wire) | — | `document_id, document_title, chunk_id, relevance_score` + `page_number[, section_heading]` (PDF) **or** `start_timestamp[, end_timestamp]` (video). No extra keys |
| Sessions | `GET …/{id}/history` (200/404), `POST …/{id}/seed {turns:[{role,content,timestamp?}]}` → `{session_id, seeded, turn_count}`, `DELETE …/{id}` → `{deleted}` | workspace-scoped |

## 2. Test environment and service availability

Windows 11; Python 3.11.0 (`.venv`), pytest 8.3.4 (anyio, asyncio, hypothesis, mock); Node / Next.js dev server from `team4c`.
- **Available:** MongoDB (local service), Ollama (`llama3`, `all-minilm`), YouTube.
- **Embedded, not separate services:** Qdrant (embedded local `data/qdrant` for the live stack, in-memory for tests); Redis is FakeRedis.
- **Not available:** a real external Qdrant or Redis server (no Docker), so external-mode behaviour was tested only with deliberately unreachable URLs.

Details: `meta/COMMANDS_AND_NOTES.md`.

**Data safety.** Before running, I checked that every test builds `Settings(_env_file=None, …)` with demo / in-memory storage or `tmp_path`, that there is no `.env` in the repository root, and that no relevant environment variables were set. A fingerprint of `data/` (68 files: size and mtime) was **identical** before and after the suite.

## 3. Full backend pytest results (unit / in-process integration)

`pytest -p no:cacheprovider -ra --durations=15 --junitxml=…` → **exit 0, 624 collected, 620 passed, 4 skipped, 0 failed, 0 errors, 0 xfail/xpass, 0 collection errors**, 47.65 s. One warning: a third-party `DeprecationWarning` (`starlette/testclient.py`, anyio `BlockingPortal` alias), not from project code.

| File | Tests | File | Tests |
|---|---|---|---|
| test_api | 13 | test_ingestion | 6 |
| test_canonical_models | 19 | test_laya_decision | 5 |
| test_canonical_query | 77 | test_llm_stream | 28 |
| test_canonical_sessions | 8 | test_ollama | 8 |
| test_concurrent_vector_writes | 6 | test_phase1_properties | 18 |
| test_decline_citations | 87 | test_phase2 | 20 |
| test_document_delete | 12 | test_schemas | 20 |
| test_embed_context_split | 3 | test_service_auth | 50 |
| test_generation_retrieval | 44 | test_service_auth_interop | 4 (skipped) |
| test_ingest_store | 29 | test_source_fetch | 44 |
| test_ingest_v1 | 24 | test_stream_drafts | 20 |
| test_vector_store | 22 | test_workspace_isolation | 29 |
| test_videos | 3 | test_youtube_ingest_v1 | 25 |

Slowest: `test_concurrent_vector_writes` (10.5 s, 2.6 s, 2.0 s). Raw output, JUnit XML and summary: `pytest-full/`. (The suite grew from 600 at the 18 November run to 620.)

## 4. Failed, skipped and xfailed tests

- **Failed:** none. **Xfailed:** none.
- **Skipped (4), not because a service was unavailable:** `tests/test_service_auth_interop.py` (3 × `INTEROP_TOKENS_FILE not set`, 1 × `TEAM4C_JWKS_FILE not set`). These cross-language tests need generated inputs.
- **Supplementary run: 4/4 passed.** Fresh tokens came from Team 4C's real `scripts/interop-generate-tokens.ts` (throwaway key, written to the scratchpad and not kept as evidence). The JWKS was the existing `.work/config/service-jwt/team4c-jwks.json`, read in place (no `.work` file written); the issuer was read in-process. Output: `pytest-interop-supplementary/`.

Taken together, all 624 tests were executed and passed.

## 5. Integration contract results (live integration)

The checks drove Team 4C's real `realTeamA` / `realTeamB` clients and its `classifyTeamBStreamEvent` against the live backend (`contracts/`).

| Area | Check | Result |
|---|---|---|
| Authenticated request | Client-minted JWT accepted; no token → 401; wrong audience → 403; **replayed token → 401** | **Passed** |
| Query | Response matches `TeamBQueryResponse`; top-level keys exactly as above; `retrieval_metadata` keys `chunks_retrieved, grounded, model, search_mode` | **Passed** |
| Citation metadata (PDF) | All attributions within `TeamBSourceAttribution` keys, `relevance_score` ∈ [0,1], `page_number` ≥ 1, no timestamps; `document_ids` subset honoured | **Passed** |
| Citation metadata (YouTube) | `start_timestamp` / `end_timestamp` (end ≥ start), no `page_number` (1035.47–1047.38 s etc.) | **Passed** |
| Streaming | `application/x-ndjson`; every line passes Team 4C's classifier; deltas, then exactly one terminal `done`; delta text == `done.answer`; `realTeamB.queryStream` yields `delta … done` | **Passed** |
| Stream interruption | Client abort after the first delta → `AbortError`; the next query is served normally | **Passed** |
| Sessions | `hasSession` false → `seedSession` `{session_id, seeded:true, turn_count:1}` → true; invisible from another workspace; `deleteSession` true → false | **Passed** |
| Errors | 401 / 403 / 422 (unknown field, non-UUIDv4 session, `collection_filter`, invalid seed role) / 422 `unsupported_type` (mp4) / 422 disallowed origin / 404 unknown job: all `{"error":{"code","message"[,"fields"]}}`, fixed text, no traces or hostnames | **Passed** (12) |
| Delete | `realTeamA.deleteDocument` idempotent for an unknown document | **Passed** |
| Workspace / file / conversation / status routes (Team 4C ↔ browser) | Exercised in §6 and in Task 5 | **Passed** |

Contract run 1 had 2 "failures" caused by my harness reusing one token. That proved the replay protection works; run 2 mints a fresh token per request, as Team 4C does. No contract mismatch was found, and no contract was changed.

## 6. Live end-to-end smoke results

One synthetic account `e2e-t6-…@example.test`, synthetic PDF `task6-integration-notes.pdf` (fictional "Halvern Opal method"), and the documented YouTube fixture. Detail: `smoke/smoke-results.json`.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Backend start and health | **Passed**: `/api/v1/foundation` 200, qdrant up, redis up, persistent local mode | `smoke/foundation.json` |
| 2 | Authenticated Team 4C session + service requests | **Passed** (the known Auth.js `MissingCSRF` on the first post-signup auto-login after a cold start; login-form fallback) | step 1 |
| 3 | Workspace created and persisted in MongoDB | **Passed** | step 2 |
| 4 | Workspace-scoped PDF ingestion | **Passed**: 201, `status:"ready"`; backend `POST /v1/ingest` 200 | step 3 |
| 5 | Workspace-scoped YouTube ingestion | **Passed**: `ready` | step 4 |
| 6 | Status transitions | **Passed**: unavailable video → `failed` with a YouTube-specific message; `retry` → 200, re-attempted, still `failed` (no false ready); duplicate submission with the same idempotency key → 201 then 200, same ID, one row | steps 5–6 |
| 7 | Hybrid retrieval | **Passed**: `search_mode: hybrid`, 5 chunks retrieved, grounded | step 7, contracts |
| 8 | Streamed answer | **Passed**: "…described by the fictional Cassaro Society and it requires five glass prisms…", 6 text deltas, ~21 s | step 7 |
| 9 | Citations | **Passed**: PDF page 1/2 chips; YouTube 1035.47 s (17:15) | steps 7–8 |
| 10 | Persistence and restoration | **Passed**: reload + reopen restores 4 messages and all chips. **After the backend session was deleted**, the next turn re-seeded it (`GET …/history` 404 → `POST …/seed` 200) and answered with context | steps 9, 9b |
| 11 | Workspace-scoped deletion | **Passed**: both PDFs deleted (backend `DELETE /v1/documents/{id}` 200 ×2), and the same question then got "not enough context", 0 citations; conversation delete → messages 404, backend session deleted; workspace delete → 404, backend documents deleted; **no orphaned vectors** (0 chunks for the deleted workspace) | steps 10, 10b, 10c, `orphan-check.json` |

## 7. Database and vector-storage verification

- **MongoDB (Team 4C):** workspace, files, conversation and messages were persisted and restored, and the cascade on workspace delete was confirmed live. The only direct database access was one read-only lookup of a synthetic conversation's `ragSessionId`.
- **Qdrant:** ingestion produced chunks (`chunks_indexed`, retrieval). Deletes and the workspace cascade left nothing retrievable. Tenant scoping was checked live in Task 5 and by `test_workspace_isolation` (29). Concurrent writes and deletes are covered by unit tests only (6 tests, incl. disk-matches-memory) and were not load-tested live.
- **Dev data:** pytest did not touch `data/`. The live stack wrote only the synthetic documents and sessions of this task to `data/qdrant` / `data/ingest`, as in earlier tasks.

## 8. Retrieval and streaming verification

| Check | Level | Result |
|---|---|---|
| Dense + BM25 + RRF math, thresholds, top-k, mode routing | Unit (test_phase2, test_generation_retrieval, properties 4–8) | **Passed** |
| Hybrid retrieval scoped to the workspace / `document_ids` | Live integration | **Passed** |
| NDJSON protocol, single terminal event, delta == done | Live integration | **Passed** |
| Draft events (`?draft=1`) | Unit (test_stream_drafts, 20); live in Task 2/3 reports | **Passed (unit)**; not re-run live here |
| Mid-stream client abort | Live integration | **Passed** |
| Generation outage mid-pipeline | Live, isolated instance | **Passed** (§10) |

## 9. Citation and conversation persistence

Citations were built from stored metadata only: PDF pages and YouTube start/end times that match the chunks. Team 4C persisted them (`location`), and they were restored after reload with the correct chips. Conversation history was re-seeded into the backend when its session was missing. **Passed**, with one exception: the shared-backend decline defect in §12, which let a declining Hindi answer keep 7 citations in phase 1 (step 8 checked for the timestamp, so it passed, but the answer itself said "no information found").

## 10. Reliability and error handling

These ran on **temporary isolated backend instances on :8002**: in-memory demo storage, scratch ingest directory, Ollama auto-start and auto-pull off. A local fault-injection proxy on :8003 forwarded embeddings to the real Ollama and refused generation. Ollama and MongoDB were never stopped. Results: `reliability/`.

| Scenario | Result |
|---|---|
| Qdrant + Redis unreachable (external mode) | **Passed**: instance starts; foundation reports `qdrant: down, redis: down`; query → 503 `upstream_unavailable` (1.1 s, no connection details); document delete → 503 (not a false success) |
| Generation down, embeddings up | **Passed**: ingest still `ready` (2 chunks); query → 503 `llm_unavailable` in 0.1 s (circuit breaker); stream → single `{"type":"error","detail":…}` and no `done`; no fabricated answer |
| Embeddings down during ingestion | **Passed**: 502 `upstream_unavailable` (Team 4C shows "try again later"); the failed document has **0 retrievable chunks** (no partial ingestion) |
| Model status endpoint with Ollama unreachable (auto-start off) | Observation: `/api/v1/chat/status` reported `{"status":"starting","detail":"Preparing Ollama…"}` instead of an unavailable state; `/api/v1/foundation` lists only qdrant and redis. Health doesn't show a model outage (Team 4AB `ollama.py`; low severity). Queries still fail correctly with `llm_unavailable` |
| Ollama down with nothing indexed (first design) | Correct "not enough context" without calling the model. The check expected an error, so it was **Not a valid test** and was superseded by the row above |
| Model-outage attempt 1 | **Environmental:** the ingest store's temp path exceeded Windows' 260-character limit under the long scratchpad directory (bare 503, nothing logged). Re-run with a short directory → all passed. The real `data/ingest` path is short |
| MongoDB unavailable (Team 4C) | **Not tested** (would require stopping the user's MongoDB service). Code review: route errors surface as 5xx; no live evidence |
| Timeouts / retries | Unit (Qdrant retry and backoff, Ollama deadline, YouTube 120 s bound, fetch timeouts) **Passed**; YouTube unreachable classification live in Task 4 |
| Concurrent vector writes | Unit (6) **Passed**; not load-tested live (no destructive load) |
| Partial / duplicate ingestion | Live **Passed** (embed-down leaves nothing; idempotency-key reuse); unit tests for regeneration and replacement **Passed** |
| Orphans after deletion | Live **Passed** (§6.11) |
| Workspace isolation in retrieval | Live **Passed** (here and in Task 5) |
| Team 4C `hasSession` when the backend cannot be reached | Design note: it returns "exists", so no seeding is attempted; the following query fails and the user gets the fixed 502 message. Not a defect |

## 11. Team 4C files changed

**None.** No Team 4C defect was found. Added: this report and `docs/evidence/backend-integration/`.

## 12. Shared-backend / Team 4AB defects (not modified)

1. **Declining answers keep their citations when the decline names no "evidence" word** (integration layer, `app/api/canonical_query.py` `_declines` / `_DECLINE_RES`). Observed live: the Hindi answer "कॉपी कंस्ट्रक्टर के बारे में कोई जानकारी नहीं मिली" ("no information found about the copy constructor") arrived with **7 citations**. Reproduction (read-only): `_declines("कॉपी कंस्ट्रक्टर के बारे में कोई जानकारी नहीं मिली [1]") → False`, and `_declines("No information was found about the copy constructor [1]") → False`. With an evidence word (`दिए गए संदर्भ में…`, `…in the provided context`) → True. Impact: users see citations attached to a non-answer. **Suggested fix:** add patterns that don't need an evidence word, e.g. Hindi `कोई\s+(?:भी\s+)?जानकारी\s+नहीं` / `जानकारी\s+नहीं\s+(?:मिली|है|दी)`, and English `\bno\s+(?:information|mention|details?)\s+(?:was|is|were|could\s+be)\s+(?:found|available|provided)\b`, with regression cases in `tests/test_decline_citations.py`.
2. **Low — ingest store `OSError` gives a bare 503 with nothing logged** (`ingest_v1.ingest`, `except (StoreCorrupt, OSError)`). This made a Windows long-path failure hard to diagnose. Suggest `logger.exception` with no path or URL in the message.
3. **Carried over from Tasks 4–5 (unchanged):** proxy/SSL errors classified as `no_text` in `fetch_youtube_transcript`; legacy workbench routes without authentication (localhost only, no tenant access).

## 13. Remaining risks and limitations

- **Not fully verified:** a real external Qdrant / Redis deployment (unavailable); a MongoDB outage (not tested); concurrent-write behaviour under live load (unit tests only); draft streaming (unit only in this task).
- Live checks ran on one machine with the dev server (`next dev`). Production build behaviour was not re-tested.
- Answer quality on Hindi auto-captions remains inconsistent (Task 4), and defect 12.1 can attach citations to non-answers.
- The CDP / Playwright capture of the Team 4C chat stream (`text/event-stream`, no charset) shows mojibake for Hindi. The browser and MongoDB have correct UTF-8 (SSE is UTF-8 by definition), so this only affects my captured evidence.
- Capability values appear in the Next.js dev-server request log (Task 5 risk). They are redacted in this evidence.
- Synthetic data from this task is left in place, except the smoke workspace, which was deleted through the app.

## 14. Git status

Before: `meta/git-status-before.txt` (42 entries) and `meta/git-status-before-all.txt` (420 paths with untracked files expanded). After: `meta/git-status-after.txt`. The only differences are the new evidence folder (inside the already-untracked `docs/evidence/`) and this report (`?? docs/Team4C_Backend_Integration_Verification_Report.md`). Same branch, no stash. `.env`, `.env.local`, `AUTH_SECRET`, `.work` launchers and the verified backup were not modified, and no dependencies were installed or upgraded. Ports 3000, 8001 and 8002 are free; 8003 shows only a PID-0 kernel remnant, with nothing answering.
