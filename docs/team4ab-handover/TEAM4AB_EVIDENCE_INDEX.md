# Team 4AB Handover — Evidence Index

Where to find the evidence behind each finding.

**Paths:**

- Paths are relative to `D:\Accion-Project\integration` unless stated.
- The benchmark run is in `docs/evidence/ai-quality-benchmark/baseline-run1/`; file names below without a folder are in that folder.
- In `traces.jsonl`, each line has `trace = <case>:r<rep>:<turn>`; the final answer of repetition 1 is `<case>:r1:final`.

Source line numbers are for the working tree at `23f955e` with the current uncommitted integration changes.

## 1. Evidence files

| File | Contents |
|---|---|
| `docs/ai-quality/AI_Quality_Benchmark_Report.md` | Full benchmark report (method, rubric, results, root causes) |
| `docs/ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md` | Language compatibility matrix and probes |
| `environment.json` | Git HEAD, SHA-256 of 11 pipeline files, model digests (`llama3:latest` 365c0bd3…, `all-minilm` 1b226e28…), settings |
| `sources.json` | PDF fixtures (hash, pages), YouTube track chosen by the production fetcher (language, segments, SHA-256) |
| `ground_truth_validation.json` | 63 ground-truth items, all found in their source; `lost_in_extraction` per PDF fact |
| `probes.json` | `extraction_fidelity`, `bm25_tokenisation`, `embedding_rank`, `guard` (10 citation-guard cases) |
| `results.json` | 186 case runs: answer, citations, metrics, verdict, automatic root cause, ingestion results, streaming checks |
| `summary.json` | Category and rubric aggregates, determinism, streaming summary |
| `traces.jsonl` | 1,128 observe-only trace events: searched query, retrieved chunks, evidence labels, raw model output, decline/echo/support decisions |
| `human_review.json` | Manual verdict, stage, owners, note and flags for the 47 non-passing cases (agent review, pending human confirmation) |
| `case_table.md` | Per-case table (all runs) |
| `console.txt`, `backend.log` | Run log; backend warnings (incl. `ingest job failed: no_text`) |
| `results.prev-scoring.json`, `summary.prev-scoring.json` | First scoring pass, before three scorer fixes (raw answers identical) |
| `tests/ai_quality/` | Dataset, scoring, runner, evaluation server, offline tests, README |
| `D:\Accion-Project\.work\testdata\youtube\aiq-cache\` | Recorded captions replayed in the run (outside the repository) |
| `docs/Team4C_Final_Integration_Regression_Report.md` §6, `docs/Team4C_Security_Reliability_Stabilisation_Report.md` §5, `docs/Team4C_Browser_End_to_End_Stabilisation_Report.md` §6 | Earlier observations of follow-up repetition, Hindi caption copying, refusal citations |

## 2. Evidence per finding

| ID | Title | Benchmark cases | Evidence (files and fields) | Source location |
|---|---|---|---|---|
| GEN-02 | False or unsupported statements returned with citations | D06, D11, M04, M10, M14, M15, M22 | `results.json` + `traces.jsonl` (`<case>:r1:final`: kinds `retrieval`, `finalize`, `build_response`); `human_review.json` flag `hallucination_with_citations` | `app/services/llm_generator.py` (`SYSTEM`, Team 4AB text); `app/api/canonical_query.py` `_support` (integration) |
| VAL-02 | Refusal text returned with citations | F02 | `traces.jsonl` `F02:r1:final` (`build_response.declines=false`, `support=0.5`, `attributions=8`); `results.json` F02 | `app/api/canonical_query.py` `_DECLINE_RES` (rule at line 202-204: at most 3 words between 'no' and 'is ... found') |
| VAL-03 | Support check skipped for Bengali/Tamil/Gujarati script and number-only answers | M10, M14 | `traces.jsonl` `M10:r1:final`, `M14:r1:final` (`support=null`); `human_review.json` flag `support_check_bypassed` | `app/api/canonical_query.py` `_WORD` (line 316: Latin + Devanagari only), `_support` returns None when no words (line 386) |
| GEN-01 | Hindi lecture answers copy caption fragments instead of explaining | D07, D08, D09, D10, D11, C12 | `results.json` metric `verbatim_share_vs_captions` (D09, D11 = 1.0); recorded captions `.work/testdata/youtube/aiq-cache/bSrm9RXwBaI.json`; `ground_truth_validation.json` (time windows) | `app/services/llm_generator.py` `SYSTEM` (text identical to Team 4AB original); model `llama3:latest` |
| GEN-03 | Answer language follows the evidence, not the student's question | D12, D14, M19, M22, M23, M25 | `results.json` metrics `answer_language`, `language_ok`; `human_review.json` flag `language` | `app/services/llm_generator.py` `SYSTEM` has no answer-language rule (Team 4AB text) |
| GEN-04 | Follow-ups repeat the previous answer word for word | C01, C02, C03, C04, C11, C14 | `results.json` metrics `similarity_to_previous`, `identical_to_previous`, field `prior`; `traces.jsonl` kind `retrieval_query` (`searched`, `is_followup`) | `app/services/llm_generator.py` `_prepare` / `SYSTEM` (history passed, no instruction to add new information); `canonical_query._retrieval_query` |
| RET-01 | BM25 tokeniser splits Indic words into single letters | D06, D07, D10, C12 | `probes.json` → `bm25_tokenisation`; `tests/ai_quality/test_offline.py::test_bm25_keeps_indic_words_whole` (xfail) | `app/services/bm25_index.py` `tokenize` line 8-9, `re.findall(r'\w+')` (byte-identical to the Team 4AB repository) |
| RET-02 | Weak cross-language and long-source semantic retrieval with the default embedding model | D07, D10, M21 | `probes.json` → `embedding_rank`; `traces.jsonl` kind `retrieval` (D07, D10, M21); `environment.json` (`EMBEDDING_MODEL=all-minilm`, digest) | Embedding `all-minilm` = Team 4AB default (`app/core/config.py` line 96; Team 4AB repo line 57) and the documented launcher's choice (`.work/demo/start-demo.ps1` line 84). The optional Qwen3 remote API is not configured |
| ING-01 | Indic-script PDF text is corrupted at extraction | D01, D03, D04, M01, M02, M03, M08, M26, C11, M20 | `probes.json` → `extraction_fidelity`; `ground_truth_validation.json` field `lost_in_extraction`; `tests/ai_quality/test_offline.py::test_indic_pdfs_extract_faithfully` (xfail); fixtures `tests/ai_quality/fixtures/sources.json` + `fixtures/pdf/*.pdf` | `app/api/ingest_v1.py` `extract_pdf_pages` line 149 (integration code; not in the Team 4AB repository) |
| ING-03 | YouTube caption track with noise accepted as Ready | M15 | `sources.json` → `youtube.yt_ta_photo` (`chosen_track: hi`); `results.json` field `ingest.yt_ta_photo` (Ready, 14 chunks); `.work/testdata/youtube/aiq-cache/1Ii5fAysWuY.json` | `app/api/ingest_v1.py` `fetch_youtube_transcript` line 212 (no language/quality check) |
| FU-01 | Follow-up detection misses common follow-ups | C02, C04, C12, C14 | `traces.jsonl` kind `retrieval_query` (`is_followup=false` for C02, C04, C12, C14); `results.json` field `root_cause.treated_as_followup` | `app/api/canonical_query.py` `_TOPIC_WORD` line 68 (range includes the danda '।'), `_NOT_TOPIC` line 71, `_NOT_TOPIC_HI` line 87, `_is_followup` line 488 |
| VAL-01 | Correct answer that rejects a false premise is withheld as a refusal | A10 | `traces.jsonl` `A10:r1:final` (`build_response.declines=true`, `support=0.875`, `generated` text) | `app/api/canonical_query.py` `_DECLINE_RES` rule at line 182-186 ('There is no ... evidence'), `_declines` line 293 |
| VAL-04 | Lexical support check cannot detect false synthesis or verbatim off-topic copies | D06, D11, M04 | `traces.jsonl` `build_response.support` for D06 (0.75), D11 (1.0), M04 (1.0); `results.json` `citation_checks` (topicality) | `app/api/canonical_query.py` `_support` line 375, `MIN_SUPPORT` 0.25 line 323 |
| VAL-05 | Correct cross-language answers are withheld | C13, M11, M20 | `traces.jsonl` `build_response.support` for C13 (0.167), M11 (0.0), M20 (0.2) and the `generated` (pre-validation) text | `app/api/canonical_query.py` `_support` / `_skeleton` (Devanagari-only consonant mapping, line 329-345) |
| GEN-05 | Format and task instructions in follow-ups are ignored | C03, C05 | `results.json` metric `bullet_count` (C05 = 0); C03 `similarity_to_previous` 1.0 | `app/services/llm_generator.py` `SYSTEM` ('Be concise and structured'; no rule to follow formatting requests) |
| GEN-06 | Answers a question that was not asked | A09, C08 | `results.json` A09, C08; `human_review.json` notes | `app/services/llm_generator.py` `SYSTEM`; `app/api/canonical_query.py` `_retrieval_query` |
| GEN-07 | Incomplete answers (missing parts, conflict not reported, bare 'No') | A05, A11, B02, E03, E07, M06 | `results.json` metric `fact_hits` per case | `app/services/llm_generator.py` `SYSTEM` |
| GEN-08 | Degenerate output on a cross-language question | M07 | `traces.jsonl` `M07:r1:final` (`finalize.raw`) | Model `llama3:latest` (8B, Q4_0) behaviour; `SYSTEM` |
| RET-03 | Off-topic chunks dominate retrieval on long non-English sources | D06 | `results.json` `citation_checks` (D06: 1 of 7 topical); `traces.jsonl` `retrieval.hits` for D06 | `app/services/hybrid_retriever.py` `_rank` line 111 / RRF line 133 (Team 4AB, scoping added by integration); `LAYA_ENABLED='false'` in `.work/demo/start-demo.ps1` line 143 |
| ING-02 | Scanned PDFs cannot be ingested and the student message is misleading | F05, M27 | `results.json` fields `ingest.orvane_scan`, `ingest.himgiri_scan` (`job_code: no_text`); `tests/ai_quality/test_offline.py::test_scanned_pdfs_have_no_text_layer` | `app/api/ingest_v1.py` `extract_pdf_pages` (no OCR), `_FAILURE_STATUS` line 78 (`no_text` -> 422 `invalid_request`) |
| ING-04 | YouTube track preference always picks an English track, including machine translations | M23 | `sources.json` → `youtube.yt_xlat_deadlock` (`chosen_track: en-US`) | `app/api/ingest_v1.py` `PREFERRED_TRANSCRIPT_LANGUAGES` line 193, `rank` line 241 |
| 4C-01 | UI language attributes for non-Latin and RTL text | — | Source inspection only | `team4c/app/layout.tsx` line 15 (Inter Latin subset), line 34 (`<html lang="en">`, no `dir="auto"`) |

## 3. Ownership boundaries (verified by comparing with the Team 4AB repository `D:\Accion-Project\team4ab`)

| File | Status | Owner |
|---|---|---|
| `app/services/bm25_index.py` | Byte-identical to Team 4AB | Team 4AB |
| `app/services/chunking.py` | Byte-identical to Team 4AB | Team 4AB |
| `app/processors/youtube_processor.py` | Byte-identical to Team 4AB | Team 4AB |
| `app/services/llm_generator.py` | `SYSTEM` prompt text and citation allow-list rules identical to Team 4AB; restructured by integration (`_prepare`/`_finalize` split, streaming) | Team 4AB (prompt, rules); integration (streaming) |
| `app/services/hybrid_retriever.py` | Team 4AB ranking and RRF; integration added `retrieve_scoped` (workspace scope) | Team 4AB (ranking); integration (scoping) |
| `app/core/config.py` | Default `embedding_model = "all-minilm"`, `vector_size = 384`: same default as the Team 4AB repository | Team 4AB default |
| `app/services/media.py` (Team 4AB) | pypdf text layer; notes "image-PDF OCR is a later phase" (line 89) | Team 4AB (legacy path) |
| `app/api/canonical_query.py` | Not in the Team 4AB repository (Team 4C-facing query route: follow-up detection, decline/echo/support checks) | Shared integration |
| `app/api/ingest_v1.py` | Not in the Team 4AB repository (Team 4C-facing ingestion: PDF extraction, YouTube track choice) | Shared integration |
| `team4c/lib/ingestion.ts`, `team4c/app/layout.tsx` | Team 4C frontend | Team 4C |
| `.work/demo/start-demo.ps1` | Documented launcher: `all-minilm` (line 84), `LAYA_ENABLED='false'` (line 143) | Infrastructure / deployment |
