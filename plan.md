# Execution Plan — Advanced RAG & Semantic Search (Team 4b)

Source: `4b-advanced-rag-semantic-search.docx.pdf` (Requirements + Design + Implementation Plan, 19 correctness properties, 12 top-level tasks).

Goal: ship a FastAPI RAG service (Hybrid BM25+Qdrant retrieval, Ollama generation, Redis conversation state, RAGAS evaluation, health/metrics) that satisfies all 9 requirement groups and all 19 correctness properties, built the way an industrial team would — parallelizable waves, an explicit agent per workstream, security gates before each phase exits.

## How this plan is executed (agentic workflow)

Each phase below is run as a **build agent** with a narrow mandate (own directory, own requirements slice, own tests) plus one standing **security-review agent** that gates the phase before it's marked done. Agents work off the task dependency graph in the source doc (waves 0–8), collapsed into 4 phases so independent work runs in parallel and dependent work is serialized correctly.

Standing rules for every agent:
- Every module traces back to a Requirement ID and a Property ID — no code without a citation in its docstring/commit.
- No agent merges its own work; the security-review agent (or a human) checks it against the OWASP-style checklist in "Security Controls" before phase sign-off.
- Secrets (Qdrant/Redis/Ollama URLs, API keys if added later) come from environment variables only, never hardcoded — enforced by a grep gate in CI.
- Every external-facing input (query text, retrieval_config, session_id) is validated with Pydantic before touching any service.

---

## Phase 1 — Foundation: Data Models, Storage, Conversation State

**Agents:** `agent-core-models`, `agent-vector-store`, `agent-conversation-manager` (run in parallel after `agent-core-models` publishes schemas — waves 0→1 from source doc).

| Task | Requirements | Properties |
|---|---|---|
| Project scaffold (`app/{models,services,api,core}`), `config.py` (env-driven settings, sane defaults for top_k/score_threshold/window_size/TTL) | 7.1, 7.2 | — |
| Pydantic models: `SearchMode`, `RetrievalConfig`, `QueryRequest`, `QueryResponse`, `SourceAttribution`; `RetrievalResult` dataclass | 4.1, 4.7, 6.1, 7.1 | 15, 16 |
| `VectorStoreManager` (Qdrant): `upsert_chunk`, `upsert_batch` (≤1000/10s), `delete_by_document`, `search_similar`, collection partitioning, 3× exponential-backoff retry → `VectorStoreUnavailable` | 1.1–1.6 | 1, 2, 3 |
| `ConversationManager` (Redis): `get_history`, `append_turn` (TTL reset), `resolve_followup`, `summarize_if_needed`; graceful degrade to "no session context" if Redis is down instead of failing the request | 4.2,4.3,4.5,4.6,5.1–5.4 | 13, 14 |

**Security controls for this phase:**
- Qdrant payload fields are typed/validated on write — reject chunks with oversized text (DoS via payload bloat) or malformed metadata before persistence.
- Redis keys are namespaced (`session:{uuid}`) and `session_id` is server-generated (uuid4), never trusted from a client-supplied arbitrary string used directly as a key — prevents key-injection/collision and cross-session data leakage.
- Session TTL enforced server-side (30 min default) so abandoned sessions don't accumulate as an unbounded memory/PII exposure surface in Redis.
- No raw user text is used to build Qdrant filter expressions without going through the `qdrant-client` typed `Filter`/`FieldCondition` objects (avoids query-injection-style payload tampering).
- Batch insert size hard-capped at 1000 server-side regardless of client claims, to bound worst-case latency/memory.

**Exit gate:** property tests 1–3, 13–14 green; `agent-security-review` confirms no hardcoded creds, no unbounded batch paths, session isolation holds.

---

## Phase 2 — Retrieval & Generation Core

**Agents:** `agent-hybrid-retriever`, `agent-llm-generator` (parallel — waves 2→4).

| Task | Requirements | Properties |
|---|---|---|
| `bm25_index.py` (in-memory `rank-bm25`) + `embedder.py` (`sentence-transformers`) | 2.1 | — |
| `HybridRetriever.retrieve()` — mode routing (hybrid/semantic/keyword), parallel BM25+vector calls, RRF merge (`Σ 1/(k+rank_i)`, normalized [0,1]), threshold filter, top-k cap, `collection_filter` scoping | 2.1–2.7, 1.4, 7.4 | 4, 5, 6, 7, 3 |
| `LLMGenerator.generate()` (Ollama via `httpx`) — prompt template (system + context + history + query), citation parsing by `chunk_id`, "insufficient context" fallback when no chunk clears threshold, 15s budget for ≤10 chunks, `LLMUnavailable` on Ollama down | 3.1–3.6 | 8 |

**Security controls for this phase:**
- **Prompt-injection containment:** retrieved chunk text is treated as untrusted data, not instructions — system prompt explicitly constrains the LLM to answer only from provided context and to ignore instructions embedded inside chunk text; chunk content is wrapped in clearly delimited blocks so injected "ignore previous instructions" text in a source document can't hijack the assistant.
- LLM output is not executed, eval'd, or rendered as HTML/markdown-with-scripts downstream — treat as plain text to the API consumer (defends the eventual frontend against stored-XSS via a poisoned document).
- Ollama endpoint called with a request timeout and circuit-breaker-style short-circuit (no hang past 15s budget) so a stalled LLM can't exhaust API workers (basic DoS resilience).
- `collection_filter` values are validated against an allow-list of existing collection names before being passed to Qdrant, closing off enumeration/probing of arbitrary internal collections.
- No secrets or internal stack traces are included in the "insufficient context" or error messages returned to the client.

**Exit gate:** property tests 4–8 green; `agent-security-review` runs a prompt-injection test corpus (chunks containing "ignore instructions", "reveal system prompt", etc.) and confirms the generator doesn't comply.

---

## Phase 3 — Orchestration, API Surface & Evaluation

**Agents:** `agent-rag-orchestrator`, `agent-api-routes`, `agent-evaluation-pipeline` (parallel where independent — waves 5→6).

| Task | Requirements | Properties |
|---|---|---|
| `RAGService`: validate config → resolve session → follow-up resolution → retrieve → generate → assemble `SourceAttribution` list (dedupe by doc+page/timestamp, sort by score desc, type-specific fields for video vs. document) → append turn → respond | 4.7, 6.1–6.5, 7.2 | 9, 10, 11, 12, 15, 16, 17 |
| FastAPI routes: `POST /api/v1/query`, `GET /api/v1/sessions/{id}/history`, `POST /api/v1/evaluate`; DI wiring for all clients; `ValidationError` on out-of-range `RetrievalConfig` | 4.1, 4.4, 7.3, 8.3 | 16 |
| `EvaluationPipeline` (RAGAS): faithfulness/answer_relevancy/context_precision/context_recall, batch ≤50 pairs in 60s, faithfulness<0.5 → hallucination flag, timestamped result storage, partial-result handling on metric failure | 8.1–8.6 | 18 |

**Security controls for this phase:**
- **Authorization boundary on session history:** `GET /api/v1/sessions/{id}/history` must not allow one caller to enumerate/read another session's history by guessing IDs — session IDs are unguessable UUIDv4 and (flag for platform team) this endpoint should sit behind the same auth/session-ownership check as the rest of the platform before going to production; document this as a known gap if platform-level auth isn't in scope for 4b.
- Input validation at the API boundary: `query` length-capped (prevents oversized-prompt DoS and embedding-cost abuse), `retrieval_config` range-checked server-side even though Pydantic already enforces bounds (defense in depth against a future client bypassing the model).
- `/api/v1/evaluate` batch size is capped at 50 server-side (matches spec) to bound RAGAS compute cost per request — prevents cost-based DoS.
- Error responses are structured and never leak stack traces, internal hostnames, or Qdrant/Redis connection strings — only the documented status codes (`VectorStoreUnavailable`, `LLMUnavailable`, `ValidationError`).
- Rate limiting hook point identified at the FastAPI middleware layer (even if the actual limiter is a platform-level concern) so `/api/v1/query` and `/api/v1/evaluate` aren't left open to unbounded request floods.

**Exit gate:** property tests 9–12, 15–18 green; `agent-security-review` checks session-history access pattern, confirms no info leakage in error paths, confirms rate-limit hook exists.

---

## Phase 4 — Observability, Deployment & Hardening

**Agents:** `agent-observability`, `agent-deployment`, `agent-security-review` (final full-system pass).

| Task | Requirements | Properties |
|---|---|---|
| `GET /health` (Qdrant/Redis/Ollama up/down → overall healthy/degraded), `GET /metrics` (query count, avg latency, hit rate, error rate), request-timing middleware (retrieval/generation/total logged per query) | 9.1–9.4 | 19 |
| `Dockerfile` (Python 3.11 slim, non-root user, pinned deps) + `docker-compose.yml` (rag-service, qdrant, redis, ollama; `depends_on`, env-var config, no ports exposed beyond what's needed) | infra for 1.5 | — |
| Full regression: all 19 property tests + all 9 requirement groups traced and checked off | all | all 19 |

**Security controls for this phase (system-wide hardening pass):**
- `/health` and `/metrics` do not leak internal DSNs, credentials, or version strings that aid reconnaissance — component status only (`up`/`down`), no connection details in the payload.
- Docker: containers run as non-root; only `rag-service`'s port is published externally in a production compose override — Qdrant/Redis/Ollama ports stay internal-network-only (the sample compose in the source doc exposes them all, which is fine for local dev but is called out here as a prod-hardening deviation).
- Dependency pinning (`requirements.txt`/`pyproject.toml` with exact versions) plus a documented step to run `pip-audit` / `safety` before each release — supply-chain hygiene for `qdrant-client`, `sentence-transformers`, `ragas`, etc.
- Structured logging excludes raw query text/PII from long-term log storage by default (configurable), since student queries may contain personal study data — log query hashes/metadata for `/metrics` aggregation instead of full text where feasible.
- Final `agent-security-review` re-runs the Phase 2 prompt-injection corpus plus a basic fuzz pass on `/api/v1/query` and `/api/v1/evaluate` (malformed JSON, oversized payloads, boundary values on `top_k`/`score_threshold`) before sign-off.

**Exit gate:** property test 19 green; full 12-task checklist from the source doc complete; security-review agent produces a final findings report (must be zero HIGH/CRITICAL before calling Phase 4 done).

---

## Traceability

- Every requirement (1.x–9.x) is mapped to a phase above; every correctness property (1–19) is mapped to the phase that implements and tests it.
- Task IDs from the source Implementation Plan (1.1–12) map onto phases as: Phase 1 = tasks 1–5, Phase 2 = tasks 6 + retrieval half of 3, Phase 3 = tasks 7–9, Phase 4 = tasks 10–12.
- Property-test tasks marked optional (`[ ]*`) in the source doc are treated as **mandatory** here — an industrial build does not ship without its correctness properties verified.

## Open items to confirm with the platform team before Phase 3 ships

1. Auth/ownership model for session-history endpoint (noted as a gap above).
2. Production network topology for Qdrant/Redis/Ollama (internal-only vs. exposed).
3. Log retention policy for query text (PII handling).


## Phase 1 implementation update - 2026-09-23

- [x] Environment configuration and validated shared schemas.
- [x] Qdrant persistence, collection partitioning, typed filters, bounded batches, validated payloads and retries.
- [x] Redis session creation/history/append, TTL reset, bounded summaries, follow-up context and outage fallback.
- [x] Responsive foundation workbench with working vector/session demonstrations and explicit later-phase scope.
- [x] Randomized Phase 1 properties, local Qdrant persistence, Redis emulation, API integration and browser smoke verification.
- [x] Environment example, local dependency Compose file and setup documentation.
- [ ] Independent security reviewer/human release sign-off prescribed by this plan. In-session review is documented, not represented as independent sign-off.
- [ ] Deployment verification against external Qdrant/Redis and remote batch latency (Docker unavailable in this workspace).

Implementation details, security review and verification limits: [docs/phase1-review.md](docs/phase1-review.md). Startup and `.env` instructions: [README.md](README.md). Phase 2 implementation is recorded below; Phases 3-4 remain pending.


## Phase 2 implementation update ? 2026-09-24

- [x] Local Okapi BM25, mode routing, concurrent hybrid branches, normalized RRF, thresholds, top-k and collection allow-list.
- [x] Shared Ollama embedding adapter, preserving compatibility with existing ingested vectors. Deliberate deviation: reuse the installed local embedding model instead of adding a second sentence-transformers runtime.
- [x] Grounded generation, citation allow-list, insufficient-context fallback, 15-second deadline including queueing and brief failure circuit breaker.
- [x] Saved conversation context, neighboring chunks and one-hop OKF links sent within a reported context budget.
- [x] Free local OKF concept/ZIP import and export connected to existing workbench/chat.
- [x] Automated properties 4-8 and OKF safety/integration coverage.
- [ ] Independent security/human release sign-off. The implementation and in-session tests do not constitute independent sign-off or proof of universal prompt-injection resistance.

See [phase 2 review](docs/phase2-review.md). Phase 3's full `/query` orchestration contract, RAGAS evaluation and Phase 4 deployment/metrics remain separate work.
