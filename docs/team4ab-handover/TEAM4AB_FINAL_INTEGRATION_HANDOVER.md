# Team 4AB Handover — Final Integration Findings (Tasks 1–21)

| Item | Value |
|---|---|
| Date | 2026-11-20 (Task 22) |
| From | Team 4C (integration and frontend) |
| To | Team 4AB (joint Team 4A ingestion + Team 4B RAG backend) |
| Status of every item | **Open.** Nothing in this document was changed in Team 4AB code by Team 4C. Team 4AB decides whether and how to address each item |
| Constraint respected | No Team 4AB model, prompt, embedding, retrieval or ingestion code was modified for this handover |

## How this document relates to the existing handover

The **AI answer-quality defect register** (22 items, from the benchmark run `baseline-run1`) remains the authoritative list of answer-quality defects. It is not repeated here:

- [TEAM4AB_TECHNICAL_DEFECT_AND_IMPROVEMENT_HANDOVER.md](TEAM4AB_TECHNICAL_DEFECT_AND_IMPROVEMENT_HANDOVER.md) — detail, ownership method, acceptance requirements
- [TEAM4AB_DEFECT_REGISTER.md](TEAM4AB_DEFECT_REGISTER.md) — the 22 items: 3 P0, 11 P1, 7 P2, 1 P3. Primary owner: Team 4AB 8, shared integration 9, joint investigation 4, Team 4C 1
- [TEAM4AB_BENCHMARK_CASE_MAPPING.md](TEAM4AB_BENCHMARK_CASE_MAPPING.md), [TEAM4AB_EVIDENCE_INDEX.md](TEAM4AB_EVIDENCE_INDEX.md)
- [../evidence/answer-quality/TEAM4AB_AI_RAG_QUALITY_HANDOVER.md](../evidence/answer-quality/TEAM4AB_AI_RAG_QUALITY_HANDOVER.md) — operating-system lecture case (RET-01, RET-02, GEN-02, VAL-04)

This document adds what the **later integration tasks (12–21)** found or re-confirmed, and maps each finding to an existing register ID where one exists.

**Ownership terms:**
- **Team 4AB** = backend core (`app/services/*`, models, prompt).
- **Shared** = integration code inside the backend written to Team 4C's contract (`app/api/canonical_query.py`, `app/api/ingest_v1.py`, `app/core/*`, `app/services/source_fetch.py`, `ingest_store.py`, `local_qdrant.py`), or a contract both sides depend on.

**Evidence durability:** paths are repository-relative. Task 21 browser logs and screenshots were kept only in a temporary session folder. Its durable evidence is the report and the `artifacts/` folder next to it.

---

## Summary

| ID | Finding | Owner | Severity for students | Existing register ID |
|---|---|---|---|---|
| **T4AB-01** | Different questions in the same session return exactly the same answer | Team 4AB (generation); shared (follow-up detection) | High | Re-confirms **GEN-04**; related FU-01, GEN-05 |
| **T4AB-02** | Occasional "not enough context" declines for questions that other runs answer with citations | Team 4AB (retrieval/generation); shared (support check) | High | Related **RET-01, RET-02, GEN-02, VAL-04** |
| **T4AB-03** | Backend session history and MongoDB history can diverge | Shared (Team 4AB + Team 4C) | Low–medium | New (Task 11 I-6, Task 20 deferral) |
| **T4AB-04** | Backend tests collide with a running backend on the embedded Qdrant lock | Shared (test harness and backend default path) | Developer impact only | New |
| **T4AB-05** | yt-dlp "Requested format is not available" error on every YouTube ingest | Team 4AB / shared (ingestion) | Low (non-fatal) | New |
| **T4AB-06** | Indic-script PDF extraction and BM25 tokenisation defects (pytest xfail) | Shared / Team 4AB | High for Indic material | **ING-01, RET-01** (benchmark MD-1, MD-2) |
| **T4AB-07** | Backend diagnostics are not written to the backend log | Shared / infrastructure | Operations impact | New (from the insufficient-context investigation) |
| **T4AB-08** | Legacy workbench routes are unauthenticated in development mode, which the demo launcher uses | Team 4AB (original design); launcher owner | Medium on shared machines | Tasks 5/9 open risk |
| **T4AB-09** | Question-length limit is duplicated across the boundary | Shared contract | Low | New (Task 20, PCA-10) |
| **T4AB-10** | `File.currentIngestionGeneration` is written by the Team 4A authority client | Shared contract | None today | New (Task 20, PCA-16) |

---

## T4AB-01 — Identical follow-up answers

| Field | Detail |
|---|---|
| **Observed behaviour** | In one RAG session, three different questions about the same synthetic PDF returned the **identical** answer, character for character |
| **Reproduction evidence** | Direct backend call with **no Team 4C involvement** (`POST /api/v1/query`, one `session_id`, valid `team4b-query` token), Task 21: <br>1. "What is this document about?" → "This document appears to be about computer science or computer engineering, specifically discussing general course topics, operating systems, and deadlocks. [1] [2] [3]" <br>2. "Can you say more about that?" → identical <br>3. "Summarize the key point." → identical <br>Also reproduced through the UI: the repository spec `core-rag.spec.ts` fails on `expect(secondAnswerText).not.toBe(firstAnswerText)` in both desktop runs (its follow-up is "Can you say more about that?"). MongoDB showed two distinct user messages, each with its own stored answer, and identical answer text |
| **Expected** | A follow-up adds information ("say more"), or follows the instruction ("summarise"), using the conversation context |
| **Actual** | The previous answer is returned unchanged |
| **Owner** | **Team 4AB** (generation: `app/services/llm_generator.py` `SYSTEM` / `_prepare`). **Shared** for follow-up detection and query rewriting (`app/api/canonical_query.py` `_is_followup`, `_retrieval_query`; FU-01). Team 4C was ruled out: it sends each question once with its own text |
| **Suggested investigation** | (a) Log the rewritten retrieval query and the final prompt for turns 2 and 3: are they the same as turn 1? (b) Check whether identical evidence at temperature 0 plus history that contains the previous answer makes the model copy it. (c) Check the decline/support step (`_build_response`): is a new answer replaced by an earlier one? (d) Compare with history disabled. Acceptance tests already defined for GEN-04 in the register apply |
| **Evidence paths** | `docs/evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md` §4.2, §7.3 (AQ-1); `docs/evidence/final-regression/artifacts/t21-followup-probe.ts` (probe script); register **GEN-04** in `docs/team4ab-handover/TEAM4AB_DEFECT_REGISTER.md` |

## T4AB-02 — Intermittent insufficient-context declines

| Field | Detail |
|---|---|
| **Observed behaviour** | The fixed decline "The available documents do not provide enough context to answer this question." (78 characters, no citations) was returned for questions that other runs answered with citations |
| **Reproduction evidence** | Task 21, same synthetic PDF, same question "What is this document about?": <br>- desktop workflow run → 264-character answer with 13 citation controls; <br>- mobile workflow run → the 78-character decline (both workspaces also held one unrelated YouTube video). <br>The mobile `youtube-rag` spec got the same decline for "What is this video about?" on a video-only workspace, while the desktop rerun of that spec passed. <br>Earlier, live: an operating-system lecture (Hindi captions) declined "types of os?" and then answered it later in the same conversation |
| **Expected** | A consistent, grounded answer when the material covers the question |
| **Actual** | The answer varies between a grounded answer and a decline for the same material and question. The UI displays the decline correctly and shows no false citation (Team 4C behaviour verified) |
| **Owner** | **Team 4AB** (retrieval: embedding model and BM25 tokeniser; generation answering from general knowledge). **Shared:** lexical support check (VAL-04) |
| **Root cause status** | **Confirmed for the Hindi lecture case:** the information is lost at retrieval. Keyword search returns 0 hits for English questions on a Devanagari transcript, `all-minilm` can't match the languages, and the model's general-knowledge answer is then correctly withheld by the support check. **Not established for the Task 21 English-PDF variation.** Hypothesis: differences in retrieved chunks (another document in the workspace) or session history change the wording enough to fall below the support threshold. The runs were not instrumented, so this is unproven |
| **Suggested investigation** | Repeat the Task 21 question 10× on a fresh session with retrieval scores and the support score logged (see T4AB-07); compare with and without the second document; review the RET-02 embedding-model decision and the VAL-04 support-check design |
| **Evidence paths** | `docs/evidence/final-regression/artifacts/workflow-mobile-390x844.json` (step 9: "answer 78 chars", step 10 failed), `artifacts/workflow-desktop-1440x900.json` (steps 9–10 passed); Task 21 report §4.1, §7.3 (AQ-2); `docs/evidence/answer-quality/False_Insufficient_Context_Investigation.md`; register RET-01, RET-02, GEN-02, VAL-04 |

## T4AB-03 — Backend/MongoDB history divergence

| Field | Detail |
|---|---|
| **Observed behaviour** | Two stores hold conversation history: the backend RAG session (used for follow-up context) and MongoDB `messages` (shown to the student, source of truth since Task 19) |
| **Reproduction evidence** | Code inspection, Task 11 audit I-6 and Task 20 §B: the backend saves its turn (`canonical_query._save`) **before** Next.js finishes persisting, also for fallback answers. Next.js re-seeds the backend session only when it is **missing** (`restoreSessionIfMissing`) |
| **Expected** | The context the backend uses matches what the student sees |
| **Actual** | After a Stop, a failure, or a crash between the two writes, the backend session can contain a turn that MongoDB records as stopped/failed (or without its answer). Follow-ups then use a context the student never saw, until the backend session expires. Not observed as a visible defect in Task 21's Stop/Ask-again steps |
| **Implications** | Follow-up answers may reference an unfinished or failed answer; retries add a second copy of the turn to the backend session |
| **Owner** | **Shared** (Team 4AB session behaviour; Team 4C persistence and restoration) |
| **Suggested investigation** | Agree a contract change: (a) the backend does not save a turn when the request is cancelled or fails, or (b) the backend exposes a session-replace operation, so Team 4C can re-seed from MongoDB after a stopped/failed attempt. Team 4C restoration already re-seeds from MongoDB, excluding unanswered states |
| **Evidence paths** | `docs/evidence/task20-p3/Task20_Remaining_P3_Improvements_Report.md` §B and §E; `docs/Team4C_Complete_Integrated_Project_Audit.md` (I-6); `docs/evidence/message-persistence/Task19_Failed_Stopped_Question_Persistence_Report.md` |

## T4AB-04 — Qdrant lock collision when running tests next to a running backend

| Field | Detail |
|---|---|
| **Observed behaviour** | Running the backend test suite from the repository root while the demo backend runs gives **71 errors and 1 failure**. All of them are `RuntimeError: Storage folder data/qdrant is already accessed by another instance of Qdrant client` |
| **Reproduction evidence** | Task 21 §3.2: first run 727 passed, 1 failed, 71 errors, 4 skipped, 8 xfailed. The same suite run from an empty working directory (relative `data/` paths resolve there): **798 passed, 5 skipped, 8 xfailed, 0 errors** |
| **Expected** | The test suite is isolated from any running instance |
| **Actual** | Code paths using `STORAGE_MODE=local` without `QDRANT_LOCAL_PATH` fall back to the relative `data/qdrant` (`app/main.py`: `settings.qdrant_local_path or ("data/qdrant" if settings.storage_mode == "local" else None)`), which is the live demo's folder |
| **Owner** | **Shared** (the test harness lives in the integration repository; the default path is backend behaviour) |
| **Risk** | Besides the false errors, a test that **can** acquire the lock (demo stopped) would write test vectors into the demo's real `data/qdrant` |
| **Suggested investigation** | Give every test an isolated temporary or in-memory Qdrant (for example a `conftest.py` fixture that sets `QDRANT_LOCAL_PATH` and `INGEST_DATA_DIR` to `tmp_path`), or make the default path absolute and configurable only explicitly. Until then: run pytest from an empty working directory with `PYTHONPATH` set to the repository, or stop the demo backend first |
| **Evidence paths** | Task 21 report §3.2, §7.4 |

## T4AB-05 — yt-dlp format error during YouTube ingestion

| Field | Detail |
|---|---|
| **Observed / actual** | Every YouTube ingest in Task 21 logged `ERROR: [youtube] wdaBwIv7Jso: Requested format is not available. Use --list-formats for a list of available formats`. The video still reached Ready through captions, and citations worked |
| **Expected** | No error for a successful ingest, or a clear, non-error log line for an expected fallback |
| **Owner** | Team 4AB / shared (ingestion path that calls yt-dlp) |
| **Suggested investigation** | Identify which step requests a media format (metadata vs download), and whether it can be skipped or its format selector relaxed; downgrade the log level if it is an expected fallback |
| **Evidence paths** | Task 21 report §6.4, §7.3 (AQ-4) |

## T4AB-06 — Indic-script extraction and tokenisation (known)

| Field | Detail |
|---|---|
| **Observed / actual** | 8 backend tests are marked expected failures: Indic PDF text extraction drops conjuncts (4 cases) and the BM25 tokeniser splits Indic words into letters (4 cases) |
| **Expected** | Indic text extracted faithfully; words kept whole for keyword search |
| **Owner** | ING-01 shared (with Team 4AB `media.py`); RET-01 Team 4AB |
| **Suggested investigation** | As in the register (ING-01, RET-01). When fixed, remove the `xfail` markers so the tests guard the fix |
| **Evidence paths** | `tests/ai_quality/test_offline.py` (xfail MD-1, MD-2); Task 21 report §3.2; register ING-01, RET-01 |

## T4AB-07 — Backend diagnostics missing from logs

| Field | Detail |
|---|---|
| **Observed / actual** | The backend's `logger.info` diagnostics (retrieval scores, support decisions) are not written to the uvicorn backend log. Live retrieval scores therefore had to be reconstructed by a controlled reproduction |
| **Expected** | Diagnostic logging that can be enabled in operation, without content or secrets |
| **Owner** | Shared / infrastructure (logging configuration) |
| **Suggested investigation** | Configure the application logger (level and handler) at startup; consider structured logs with request ids and no answer content |
| **Evidence paths** | `docs/evidence/answer-quality/False_Insufficient_Context_Investigation.md` §2.1, §12 |

## T4AB-08 — Legacy routes in development mode

| Field | Detail |
|---|---|
| **Observed / actual** | Without `ENVIRONMENT=production`, the original workbench routes (storage, OKF, similarity, legacy sessions, `/api/v1/chat`, `/api/v1/foundation`) answer **without authentication**. They expose no tenant data (verified), but any local process can read and write the legacy collections and sessions. The demo launcher runs the backend in development mode (deployment handover D-1). In production mode all of these return 404 (verified in Task 21) |
| **Expected** | No unauthenticated data routes on a running demo |
| **Owner** | Team 4AB (original design); the launcher owner for D-1 |
| **Suggested investigation** | Run the demo backend in production mode (D-1/D-2), or disable the workbench by default |
| **Evidence paths** | `docs/Team4C_Workspace_Isolation_Verification_Report.md`; `docs/Team4C_Final_Integration_Regression_Report.md` (legacy routes); Task 21 report §5, §6.2 |

## T4AB-09 — Question-length limit duplicated across the boundary

| Field | Detail |
|---|---|
| **Observed** | The backend accepts at most 2000 characters (`app/models/canonical.py` `MAX_QUERY_CHARS = 2000`; `max_query_length` default 2000, env `MAX_QUERY_LENGTH`). Team 4C mirrors it as `MAX_QUESTION_CHARS = 2000` (`team4c/lib/validation.ts`), counted in code points like Python's `len` |
| **Expected / actual** | Aligned today (verified in Task 21: 2001 characters is blocked in the UI) |
| **Owner** | Shared contract |
| **Action** | If Team 4AB changes either backend value, tell Team 4C so the frontend constant changes too. A lower backend value than the frontend's would turn into a generic "question not processed" message |
| **Evidence paths** | `docs/evidence/task20-p3/Task20_Remaining_P3_Improvements_Report.md` §C2, §E; Task 21 report §8 |

## T4AB-10 — Shared field `File.currentIngestionGeneration`

| Field | Detail |
|---|---|
| **Observed** | The field looks unused from Team 4C's side but is written by Team 4A's authority client |
| **Action** | Any cleanup or rename needs Team 4A/4AB agreement |
| **Owner** | Shared contract |
| **Evidence paths** | Task 20 report §B (PCA-16); `team4c/models/File.ts` comment |

---

## What Team 4C verified as working on its side (so Team 4AB need not investigate it)

- Each question is sent once, with its own text; retries reuse the stored question (Task 19, Task 21 steps 17–19).
- Declines are shown without citations; out-of-workspace citations are dropped (Tasks 7, 8, 21).
- Service tokens, the production allow-list and workspace partitioning work as designed (Tasks 6, 9, 10, 21).
