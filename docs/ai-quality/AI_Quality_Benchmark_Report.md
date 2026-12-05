# EduCopilot — AI Answer Quality Benchmark (Phase 1, Task 1)

| Item | Detail |
|---|---|
| Project | EduCopilot, Group G66, Team 4C |
| Date | 19 November 2026 (run 22:02–22:29 IST) |
| Branch / HEAD | `integration/4c-contract` @ `23f955e`. Nothing staged, committed, pushed, stashed, reset or cleaned |
| Scope | **Evaluation only.** No model, prompt, retrieval, citation, environment or Team 4AB file was changed. The SHA-256 of all 11 AI-pipeline files was recorded at the start of the run and is unchanged at the end |
| System under test | The real integrated backend (`app.main:app`): hybrid retrieval (BM25 + `all-minilm` vectors) → `llama3:latest` (8B, Q4_0, temperature 0) → citation allow-list → `canonical_query` decline / echo / support checks. Settings are those of the documented launcher (`.work/demo/start-demo.ps1`); storage is in-memory |
| Benchmark | `tests/ai_quality/`: **93 cases** in 7 categories (13 multi-turn), **17 sources** (10 PDFs in 6 languages including 2 scanned; 7 YouTube videos), 10 deterministic citation-guard cases, ground truth validated against the sources |
| Evidence | `docs/evidence/ai-quality-benchmark/baseline-run1/` (results, traces, probes, ground-truth validation, manual review, environment). No tokens, cookies, keys, signed URLs or environment files |
| Companion report | `docs/ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md` |

## Contents

1. Summary
2. What was built
3. Dataset and ground truth
4. Scoring rubric
5. Baseline execution
6. Results (overall, by category, by dimension)
7. Failed cases and root causes
8. Findings by theme
9. Re-verification of earlier findings
10. Recommended next improvements (not implemented)
11. Reproduction
12. Limitations of this evaluation
13. Files created, and confirmation that nothing else changed

---

## 1. Summary

**Overall: 46 of 93 cases pass, 17 partial, 30 fail.** These are manual-review verdicts; the automatic verdicts are 44 / 20 / 29. Both repetitions produced identical answers for all 93 cases.

| Strong (keep as is) | Weak (needs work) |
|---|---|
| **Citation integrity:** 100% of citations valid (page or timestamp exists, document in scope); 95% point at the supporting page/time; 10/10 guard cases | **Follow-ups:** 4 of 14 pass; 6 repeat the previous answer word for word |
| **English PDF and English YouTube QA:** 17 of 22 pass; good paraphrasing on YouTube | **Hindi lecture (auto captions):** 0 of 6 grounded questions pass. Answers are caption fragments or false |
| **Multi-document:** 6 of 8 pass, 2 partial | **Non-English PDFs:** Indic text is corrupted at extraction, before any model sees it |
| **English refusals:** 11 of 14 correct, with no citations | **Refusals on non-English material:** only 3 of 8 correct |
| **Streaming:** 16/16 consistent with the verified answer | **Answer language follows the evidence, not the student** |

**Hallucination risk:**
- 7 answers (7.5%) state something false or unsupported and still carry citations: D06, D11, M04, M10, M14, M15, M22.
- 1 refusal shipped with 8 citations (F02).
- 1 first-message follow-up invented its own topic (C08).
- All 7 false answers concern non-English material.

**Where the problems are:**

| Owner | Non-passing cases involved (a case can have two owners) | Main items |
|---|---|---|
| Team 4AB (generation, retrieval) | 34 | Repetition; format and language instructions ignored; caption copying; false synthesis; BM25 tokeniser |
| Shared integration | 26 | Indic PDF extraction; follow-up detection (DF-01); decline detector; support check (script coverage, cross-language) |
| Infrastructure | 4 | English-only embedding model `all-minilm` (cross-language retrieval); no Tamil captions from YouTube |

Earlier task results that reproduce today:
- follow-up repetition (Tasks 7–9);
- Hindi caption copying (Task 9);
- valid timestamps with weak topicality on the Hindi lecture.

One earlier result does **not** reproduce: Task 9's H5 (capital of India) was refused, but today it is answered with a caption fragment (§9).

## 2. What was built

| Component | Purpose |
|---|---|
| `tests/ai_quality/dataset.py` | Sources, 93 cases, ground truth, 10 guard cases |
| `tests/ai_quality/fixtures/` | `sources.json` (canonical text of 10 fictional PDFs), PDF builders (Chromium for text PDFs; Pillow for image-only "scans"), built PDFs |
| `tests/ai_quality/eval_server.py` | Starts the **unmodified** app with **observe-only** wrappers on five functions: retrieval query, retrieval, `_prepare`, `_finalize`, `_build_response`. Each wrapper calls the original and returns its result unchanged. The traces show, for every answer, what was searched, what was retrieved, what the model produced and which check withheld it. Optionally replays recorded captions (§5) |
| `tests/ai_quality/run_benchmark.py` | Environment capture → ground-truth validation → offline probes → ingestion through `POST /v1/ingest` → questions through `POST /api/v1/query` (+ `/query/stream?draft=1`) → scoring → automatic root-cause hints. `--rescore` re-applies the scoring rules to a finished run without calling the model |
| `tests/ai_quality/scoring.py` | Transparent, deterministic checks (no LLM judge) |
| `tests/ai_quality/report_tables.py` | Summary and Markdown tables |
| `tests/ai_quality/test_offline.py` | 31 offline tests: dataset integrity, scoring rules, guard suite, extraction regressions. Two known defects are marked `xfail` (non-strict) so a fix shows up as XPASS |

## 3. Dataset and ground truth

### 3.1 Sources

**PDFs (synthetic, fictional facts):** a correct answer can only come from the document, never from the model's prior knowledge.

| Key | Language | Pages | Content |
|---|---|---|---|
| `halvren` | en | 3 | Water authority: founder, dam, alerts, canal, conservation principles |
| `korrin` | en | 1 | 2024 bulletin, **conflicting** capacity (2.1 vs 2.3 bn m³), inspector |
| `brightwater` | en | 1 | Orchard cooperative; bridge fact (Saltmere Canal) |
| `tarangpur` | hi | 2 | Solar cooperative, net metering |
| `velgaon` | mr | 2 | Bee-keeping centre, pollination |
| `nilpur` | bn | 1 | Fish-farming cooperative |
| `semmalai` | ta | 1 | Tea estate |
| `lunaria` | es | 1 | Cacao cooperative |
| `orvane_scan` | en | 1 | **Scanned** (image-only) |
| `himgiri_scan` | hi | 1 | **Scanned** (image-only) |

**YouTube (public videos).** The caption track is chosen by the production fetcher.

| Key | Video | Track the product ingests | What it tests |
|---|---|---|---|
| `yt_en_deadlock` | J8n1d6vAQj8 | `en` auto-generated (259 segments) | English automatic captions |
| `yt_en_vaccine` | rb7TVW77ZCs | `en` manual (77 segments; 31 manual tracks exist) | Manually uploaded captions |
| `yt_hi_oop` | bSrm9RXwBaI | `hi` auto-generated (1,479 segments, 66 min) | Hindi lecture (same as Tasks 7–9) |
| `yt_mr_photo` | zC9fhDybx78 | `mr` auto-generated (37 segments) | Marathi automatic captions |
| `yt_xlat_deadlock` | l39OwDdYfHo | `en-US` auto (**machine-translated from spoken Hindi**) | Translated captions |
| `yt_ta_photo` | 1Ii5fAysWuY | `hi` auto (**unrelated Hindi words for Tamil speech**) | Video whose language YouTube cannot caption |
| `yt_unavailable` | kBdIM6hNDAE | none (`no_text`) | Captions unavailable |

### 3.2 Cases

| Category | Cases | Covers |
|---|---|---|
| A PDF QA | 12 | Direct facts, concepts, multi-paragraph, different pages, 2 absent answers, 2 misleading assumptions |
| B YouTube QA | 10 | Direct, particular time, multiple timestamps, manual captions, translated captions, 2 absent answers |
| C Follow-ups | 14 | Explain further, say more, example, second point, 3 bullets, simpler, subject change, no previous answer, after a refusal, YouTube, Hindi ×2, translation, Marathi |
| D Hindi | 14 | Hindi PDF, Hindi auto captions, unsupported, Hindi question on English PDF, romanised Hindi, code-mixed |
| E Multi-document | 8 | One of several, two documents, conflicting information, partial evidence, two languages, PDF + videos |
| F Refusal and citation | 8 live + 10 guard | Unrelated, unsupported, empty retrieval ×2, injection, general knowledge, related-but-absent. Guard cases: invalid / missing / invented labels, malformed output, question echo, declines with citations, unsupported and partial answers |
| M Multilingual | 27 | Marathi, Bengali, Tamil, Spanish, Gujarati, Urdu, cross-language, scanned, mixed workspace (see the matrix report) |

There are 22 cases where refusal is the correct outcome.

### 3.3 Ground truth

Every case has an ID, the question (plus earlier turns), expected key facts, the supporting document and page or time window, the expected language, whether refusal is expected, and criteria.

`run_benchmark.validate_ground_truth` looks every ground-truth string up in the original source:
- for PDFs, in the canonical page text;
- for YouTube, in the caption segments of the stated time window of the track the product ingests.

**Result: 63 of 63 ground-truth items were found in their sources** (`ground_truth_validation.json`). No supporting evidence was invented.

The same check also measures whether each PDF fact **survives the production extractor**. 33 of 43 do. All 10 that are lost are Hindi, Marathi or Bengali (§8.1).

## 4. Scoring rubric

Automatic checks (`scoring.py`, deterministic) are kept separate from manual review. Text similarity is never treated as correctness: correctness is judged by **key facts**, regexes written from the source.

| # | Dimension | Automatic measure | Manual review |
|---|---|---|---|
| 1 | Factual correctness | Key-fact recall; `forbid` patterns (accepting a false premise, invented cost) | Meaning, wrong facts not covered by patterns, patterns that are too strict |
| 2 | Relevance | Answered when answerable | Does it answer *this* question? (A09, C08) |
| 3 | Evidence support | Share of answer content words absent from the scoped sources (same-language cases only); traces show the product's own support score | Supported claims vs word overlap (D06) |
| 4 | Citation validity | Page exists / timestamp in range and end ≥ start / document in scope | — |
| 5 | Citation topicality | Cited page = supporting page; cited time overlaps the supporting window (±15 s) | — |
| 6 | Language consistency | Script share + function-word markers (hi/mr, en/es); number-only answers count as not applicable; the fixed refusal text (English) is excluded | Corrupted text misdetected (M02) |
| 7 | Paraphrasing | Longest verbatim run as a share of the answer; 6-gram copy rate vs cited source; vs captions | Is copying acceptable (one-line fact) or harmful (caption fragment)? |
| 8 | Follow-up usefulness | Similarity to the previous answer; identical-repeat flag; new supported content words; bullet count | Did it do what was asked? |
| 9 | Refusal correctness | Refused ⇔ refusal expected; a refusal must have 0 citations | — |

**Verdict rules (`scoring.verdict`):**

| Expected outcome | PASS | FAIL |
|---|---|---|
| Refusal | Refused with no citations | Any answer, or a refusal with citations |
| Answer | All key facts, valid citations, at least one topical citation, right language | An invalid citation, an accepted false premise, a verbatim repeat on a follow-up, a refusal of an answerable question, or key-fact recall below 50% |

Anything between PASS and FAIL is PARTIAL. For vague follow-ups (`expect: any`), an honest refusal is acceptable.

**Manual review** of all 47 non-passing cases and 7 notable passes is in `human_review.json`. It was carried out by the evaluating agent (an AI), reading each answer, its trace and the source. **It must be confirmed by a human reviewer from Team 4C/4AB.** No LLM judge was used for scoring.

## 5. Baseline execution

| Setting | Value |
|---|---|
| Answer model | `llama3:latest`, digest `365c0bd3…8ad1`, 8.0B Q4_0, Ollama 0.40.16 |
| Embedding model | `all-minilm:latest`, digest `1b226e28…75ef`, 384 dimensions |
| Generation | `temperature 0`, `num_predict 512`, `num_ctx 8192` (product code) |
| Retrieval | Hybrid, `top_k 5`, `score_threshold 0.25`, window 3 (launcher) |
| Storage | `STORAGE_MODE=demo` (in-memory Qdrant / FakeRedis), one fresh workspace; scope per case via `document_ids`, as the source picker does |
| Authentication | Real ES256 service tokens minted in memory from the Team 4C demo key; JWKS (public key only) in a temporary directory, deleted afterwards |
| Repetitions | 2 (186 case runs, 212 queries including earlier turns) + 16 streaming runs |
| YouTube | **Recorded-captions replay.** YouTube returned `IpBlocked` during preparation, and tracks change over time. The captions were captured earlier the same evening by the production fetcher and are stored outside the repository (`.work/testdata/youtube/aiq-cache/`, SHA-256 in `sources.json`). Only the network call is replaced; track choice, language code, chunking, timestamps and everything downstream are production code. The Hindi lecture capture has 1,479 segments, matching Task 9's live fetch |

Captured for every answer:
- the answer, the citations with document, page or time range, `chunks_retrieved` and `grounded`;
- latency;
- the trace: the searched query, retrieved chunks with page/time and score, the evidence labels, the model's raw output, and the decline / echo / support decisions.

**Determinism:**
- **All 93 cases gave identical answers in both repetitions** (one process, sequential requests).
- Task 9 observed one flip with identical inputs (F12), so determinism is **observed, not guaranteed**.
- Remaining sources of nondeterminism: GPU kernels and Ollama batching, concurrent load, and caption-track changes (avoided here by replay).

Ingestion results:
- all 8 text PDFs and all 6 caption-bearing videos became Ready;
- the 2 scanned PDFs and the unavailable video failed with `no_text`;
- the Tamil video was **accepted as Ready although its captions are noise** (§8.6).

## 6. Results

### 6.1 Overall

| Measure | Value |
|---|---|
| Cases (manual verdicts) | **46 PASS · 17 PARTIAL · 30 FAIL** (49% / 18% / 32%) |
| Case runs (automatic, 2 reps) | 88 PASS · 40 PARTIAL · 58 FAIL |
| Ground truth found in sources | 63 / 63 |
| Citation-guard suite (production functions) | 10 / 10 |
| Streaming (16 runs) | One `done` event 16/16; 0 errors; verified deltas = final answer 16/16; same refusal decision as non-streaming 16/16; median first event 1.06 s (draft), total 5.4 s |
| Latency per answer | median 6.6 s, p90 10.8 s |

### 6.2 By category (manual verdicts per case; automatic measures over both reps)

| Category | Pass | Partial | Fail | Key-fact recall | Refusal correct | Citation topical | Language OK | Verbatim share |
|---|---|---|---|---|---|---|---|---|
| A PDF (en) | 8 | 1 | 3 | 78% | 83% | 100% | 100% | 77% |
| B YouTube | 9 | 1 | 0 | 93% | 100% | 100% | 100% | 35% |
| C Follow-ups | 4 | 1 | 9 | 61% | 80% | 91% | 100% | 69% |
| D Hindi | 3 | 4 | 7 | 44% | 93% | 83% | 83% | 57% |
| E Multi-document | 6 | 2 | 0 | 85% | 100% | 100% | 100% | 50% |
| F Refusal (live) | 7 | 0 | 1 | — | 88% | — | — | — |
| M Multilingual | 9 | 8 | 10 | 63% | 70% | 100% | 67% | 70% |
| **All** | **46** | **17** | **30** | **68%** | **84%** | **95%** | **89%** | **62%** |

### 6.3 By rubric dimension (all cases)

| # | Dimension | Result | Reading |
|---|---|---|---|
| 1 | Factual correctness | Mean key-fact recall 0.68; 7 answers state false or unsupported facts with citations | Good on English material, poor on Hindi captions and Indic PDFs |
| 2 | Relevance | Answered 91% of answerable questions; A09 and C08 answer a question that was not asked | — |
| 3 | Evidence support | Same-language unsupported-word share 0.085 | Low *lexically*, but lexical support does not catch false synthesis (D06) or verbatim off-topic copies (D11) |
| 4 | Citation validity | **100%** | No invalid label, page, timestamp or scope ever reached a student |
| 5 | Citation topicality | 95% of cited answers cite the supporting page/time | Below standard only on the Hindi lecture (D06: 1 of 7 topical; D07, D10: 0) |
| 6 | Language consistency | 89% of answered cases | Every cross-language miss answers in the **evidence's** language (6 cases) |
| 7 | Paraphrasing | Mean verbatim share 0.62; 46% of answers over 0.6 | Acceptable for one-line PDF facts; harmful for Hindi captions (D09, D11: 1.00; meaningless fragments) |
| 8 | Follow-up usefulness | 22% useful (automatic); 56% of "new information" follow-ups repeat verbatim | Weakest area |
| 9 | Refusal correctness | 14 of 22 correct refusals; 6 answerable questions withheld | English material 11/14; non-English 3/8 |

## 7. Failed cases and root causes

These come from the trace plus manual review (`human_review.json`); the automatic stage is in `results.json`.

Abbreviations:
- **R** = retrieval failed
- **G** = generation failed
- **C** = citation assignment failed
- **V** = support validation rejected a valid answer
- **Cp** = copied captions/source text
- **Rp** = repeated previous content
- **Am** = ambiguous question
- **GT** = ground truth needs review

**Owners:**
- **4C** = Team 4C
- **4AB** = Team 4AB
- **SI** = shared integration
- **Inf** = infrastructure
- **Ev** = evaluation limitation

### 7.1 English material

| Case | Verdict | What happened | Flags | Owner |
|---|---|---|---|---|
| A05 | Partial | Omits "controlled release" at 238 m | G | 4AB |
| A09 | Fail | Height is not in the PDF. Answers with reservoir levels and a citation instead of saying so (no invented height) | G (relevance) | 4AB |
| **A10** | Fail | **The model correctly rejected the false premise** ("There is no evidence… In fact… reduced… by 37 percent [1]"). `_declines` matched "There is no evidence" and withheld it | **V** | **SI** (`canonical_query._DECLINE_RES`) |
| A11 | Fail | "No [1]": rejects the premise but gives no correction | G | 4AB |
| B02 | Partial | Omits the assignment edge | G | 4AB |
| E03 | Partial | Conflict: reports only 2.1 bn (2023), not the original 2.3 bn | G | 4AB |
| E07 | Partial | Correct conclusion, no dates | G | 4AB |
| **F02** | Fail | **Refusal shipped with 8 citations:** "No information provided about sorting a list is found in the given evidence." The decline regex allows at most 3 words between "No" and "is … found" | Refusal with citations | **SI** (`canonical_query`) |
| B03 | Pass (manual) | Auto-partial; the "wait" key-fact pattern was too literal | GT | Ev |

### 7.2 Follow-ups

| Case | Verdict | What happened | Flags | Owner |
|---|---|---|---|---|
| C01 | Fail | "Explain further": verbatim repeat (DF-01 detected it and widened retrieval; same evidence → same answer) | Rp, G | 4AB, SI |
| C02 | Fail | "Can you say more?": verbatim repeat; **not detected as a follow-up** ("say" counts as a topic word) | Rp, G | 4AB, SI |
| C03 | Fail | "Give an example.": verbatim repeat, no example | Rp, G | 4AB |
| C04 | Fail | "Explain the second point.": repeats the list; **not detected** ("second") | Rp, G | 4AB, SI |
| C05 | Partial | "Three bullet points": no bullets | G (format) | 4AB |
| C08 | Fail | First message "explain that further": the model chose a topic itself and answered with citations | G, Am | 4AB, SI |
| C11 | Fail | Hindi PDF: corrupted fragment, then repeated (0.99) | Extraction, Rp, Cp | SI, 4AB |
| C12 | Fail | Turn 1 already false ("two types: static/non-static"). Turn 2 **not detected: `_TOPIC_WORD` includes the danda "।"**, so "बताइए।" ≠ stop-word "बताइए". Answer is a caption fragment | R, G, Cp | SI, 4AB |
| C13 | Fail | "Explain it in Hindi": the model wrote a Hindi explanation; **support check withheld it (0.17)**, comparing Hindi words with English evidence | **V** | SI |
| C14 | Fail | Marathi "tell me more": not detected; verbatim repeat | Rp | 4AB, SI |

### 7.3 Hindi and multilingual

| Case | Verdict | What happened | Flags | Owner |
|---|---|---|---|---|
| D01, D04, M01, M03, M08 | Partial | Facts lost or garbled by PDF extraction; the answer copies the corrupted text ("ीमती िवमला", "माच") | Extraction, Cp | SI |
| D03, M26 | Fail | Net metering answer is a corrupted fragment (grid missing) | Extraction, Cp | SI |
| M02 | Partial | Corrupted Marathi copied; language detector reads it as Hindi | Extraction, Cp | SI / Ev |
| **D06** | Fail | **False claim, 7 citations:** "two types: static and non-static". 6 citations are off-topic (e.g. 55:13 "कंस्ट्रक्टर इन स्टैटिक मेथड"); lexical support 0.75 passes | R, G (false synthesis) | 4AB, SI |
| D07, D10 | Fail | Supporting segment not retrieved; meaningless or wrong caption fragments | R, Cp | 4AB, Inf |
| D08, D09 | Fail | Caption copying (D09: 100% verbatim) that never states the answer | Cp, G | 4AB |
| **D11** | Fail | **"Capital of India?" answered with the lecture's opening caption + citation** (support 1.00: any verbatim fragment passes) | G, Cp | 4AB, SI |
| D12, D14, M19, M23, M25 | Partial | Correct, but in the evidence's language, not the student's | G (language) | 4AB |
| M22 | Fail | Invents "no progress" as a deadlock condition (cited); English answer to a Hindi question | G | 4AB |
| M04 | Fail | "Annual profit?" → "450 रुपये" (price) + citation | G | 4AB, SI |
| **M10, M14** | Fail | "Income?" → "১২০ টন" (fish output); "revenue?" → "1998". **Support check skipped (None)**: its word pattern only covers Latin/Devanagari letters, and number-only answers have no "words" | G, support check bypassed | 4AB, SI |
| **M11, M20** | Fail | Correct English answers from the Bengali / Hindi PDFs **withheld** (support 0.0 / 0.2): no cross-script matching (Bengali), corrupted Hindi evidence | **V** | SI |
| M06 | Partial | "Makes food"; oxygen omitted | G | 4AB |
| M07 | Fail | English question on Marathi captions → degenerate "Annnnnn"; correctly withheld | G | 4AB |
| **M15** | Fail | Tamil video ingested as Ready with noise captions; the model "describes" it with 7 citations | Unusable source ingested, G | SI, Inf |
| M21 | Fail | English question, Hindi captions: supporting segment not retrieved; the model's correct general-knowledge answer was correctly withheld | R | Inf, 4AB |

**Root-cause totals (47 non-passing cases; flags overlap):**

| Root cause | Cases |
|---|---|
| Copied captions/source | 14 |
| PDF extraction corruption | 9 |
| False or unsupported answer with citations | 7 |
| Repetition of the previous answer | 6 |
| Wrong answer language | 6 |
| Retrieval failure | 5 |
| Follow-up not detected | 4 |
| Valid answer withheld by validation | 4 (+ A10 decline) |
| Support check bypassed | 2 |
| Refusal with citations | 1 |
| Ambiguous question | 1 |
| Ground-truth pattern too strict (pattern review needed; both now Pass) | 2 |

No case was classified as **citation assignment failed** in the narrow sense: no invalid label reached a student, and `_finalize` withheld nothing that was valid.

## 8. Findings by theme

### 8.1 Indic PDF text is corrupted at extraction (Shared integration)

`ingest_v1.extract_pdf_pages` (pypdf) recovers these Chromium-produced PDFs as follows:

| Language | Word recall | Character similarity |
|---|---|---|
| English | 1.00 | 1.00 |
| Spanish | 1.00 | 1.00 |
| Hindi | 0.69–0.72 | 0.93 |
| Marathi | 0.48–0.59 | 0.87 |
| Tamil | 0.45 | 0.91 |
| Bengali | 0.40 | 0.85 |

Conjuncts are dropped and pre-base vowel signs are reordered: "स्थापना" → "ापना", "समिति" → "सिमित", "श्रीमती" → "ीमती".

pdf.js (team4c's `pdf-parse`) gives the same result, so the fault is in the PDF text layer (glyph-to-Unicode mapping of shaped Indic text). Many PDF producers have this property. A second producer (Word export) could not be tested: Word automation hung on a hidden prompt.

Effects:
- the model receives and **copies** corrupted text;
- the support check compares answers with corrupted evidence (M20).

Scanned PDFs have no text layer at all and fail (`no_text`). There is **no OCR** on the Team 4C path. The student then sees **"This file's source could not be validated"** (Team 4C `describeIngestionFailure`, 422), which does not explain the cause.

### 8.2 Retrieval for non-Latin scripts (Team 4AB, Infrastructure)

- **BM25 tokeniser** (`bm25_index.tokenize`, `\w+`): splits Hindi, Marathi, Bengali, Tamil and Gujarati words at every vowel sign and virama. For example, "कॉपी कंस्ट्रक्टर क्या है?" → `क, प, क, स, ट, रक, टर, क, य, ह`. Keyword matching on Indic text becomes single-letter overlap.
- **`all-minilm` embedding:** ranks pages by script, not meaning. A same-script page ranks first only when it is the only page in that script. Cross-language similarity is close to 0: D12 (Hindi question on an English page) ranks the gold page 13/14; M20 9/14; M24 13/14. The repository's intended multilingual embedding (Qwen3-Embedding-8B through a remote API, `.env.example`) is not configured in the documented launcher and was not evaluated.
- **Effect:** on the 66-minute Hindi lecture, the supporting segment was missing or swamped in D06, D07, D10 and C12. Small single-language PDFs are still retrieved because few chunks compete.

### 8.3 Generation (Team 4AB, `llm_generator.SYSTEM` unchanged)

- **Repetition:** follow-ups that ask for more, an example or one point return the previous answer verbatim (C01–C04, C14; C11 at 0.99).
- **Instructions ignored:** format (C05 bullets), language (6 cases; the answer follows the evidence language), conflicts (E03).
- **Caption copying:** Hindi lecture answers are caption runs, often meaningless (D07–D11).
- **False synthesis from noisy evidence** (D06, M22); wrong attribution for unsupported Indic questions (M04, M10, M14).
- **Good:** English answers are grounded and concise. Manual-caption and English auto-caption answers paraphrase well (verbatim share 0.35).

### 8.4 Validation (Shared integration, `canonical_query`)

Working as designed:
- C09 "Lima [1]" withheld;
- M21 general-knowledge answer withheld;
- M07 degenerate output withheld;
- no invalid citation ever shipped;
- guard suite 10/10.

Gaps:
1. **Decline detector false positive:** a premise-correcting answer withheld (A10).
2. **Decline detector false negative:** a refusal with 8 citations shipped (F02).
3. **Support check skipped** for Bengali/Tamil script and number-only answers (`_WORD` covers Latin + Devanagari only), letting wrong answers through (M10, M14).
4. **Lexical support cannot detect false synthesis** (D06) or verbatim off-topic copies (D11: support 1.00).
5. **Cross-language answers rejected:** translation (C13), English-from-Bengali (M11), English-from-Hindi (M20).

### 8.5 Follow-up detection (Shared integration, DF-01)

`_is_followup` misses:

| Follow-up | Why it is missed |
|---|---|
| "Can you say more?" | "say" counts as a topic word |
| "Explain the second point." | "second" counts as a topic word |
| Marathi follow-ups | No Marathi vocabulary in the stop-lists |
| Any Hindi follow-up ending in "।" | The danda is inside `_TOPIC_WORD`'s range `[ऀ-ॿ]`, so the word never matches the stop-list |

When detection misses, retrieval searches only the follow-up text (traces: `searched_query`). Detection alone does not fix repetition (C01, C03 were detected and still repeated).

### 8.6 YouTube language handling (Shared integration, Infrastructure)

- The fetcher prefers any `en*` track, then a manual track, then the video's own track. A spoken-Hindi lecture is therefore ingested from YouTube's **machine-translated `en-US`** track. Its English answers are good (B08, B09); Hindi questions are answered in English (M23).
- YouTube offers **no Tamil captions** for the two Tamil lectures probed: one has a `hi`-labelled track of unrelated words, the other an `en` track saying "foreign". Ingestion has **no language or quality check**, so the noise becomes "Ready" and answerable (M15).
- Translation tracks are never requested. Videos without captions fail with `no_text`, and the student message is accurate.

### 8.7 Citations and streaming

- Citations: validity 100%; PDF pages exact; YouTube start/end within the video and inside the cited segment's own range.
- Topicality is weak only where retrieval is noisy (Hindi lecture).
- Streaming (`?draft=1`): drafts never replace the verified answer. Deltas equal the final answer, and the refusal decision matches the non-streaming path.

## 9. Re-verification of earlier findings

| Earlier finding | Source | Today |
|---|---|---|
| Follow-up "say more" repeats the previous answer | Tasks 7–9 | **Reproduced** (C02, plus C01, C03, C04, C14) |
| Format follow-ups ignored | Task 9 | **Reproduced** (C05) |
| Hindi answers copy ASR captions; 100% Devanagari | Task 9 §6.2 | **Reproduced** (D09 1.00, D11 1.00; Hindi answers in Devanagari) |
| Valid timestamps, weak topicality on the Hindi lecture | Task 9 | **Reproduced** (D06 1/7 topical, D07, D10 0) |
| Out-of-scope Hindi questions refused with no citations (H5 capital of India) | Task 9 | **Not reproduced:** D11 (same question) is answered with the lecture's opening caption + citation. The code is unchanged; the case runs in a fresh workspace scoped to the lecture |
| English question on the Hindi lecture answered with Hindi fragments (H7) | Task 9 | **Changed:** M21 (English question) is withheld (retrieval missed; correct fail-closed) |
| Refusals never carry citations | Tasks 7–9 | **Not fully:** F02 shipped a refusal with 8 citations. A new phrasing escapes the patterns |
| Unknown or invented labels fail closed | Task 9 (unit) | **Confirmed** (guard G01–G04) |
| Unsupported general-knowledge answers withheld | Audit 2026-10-29 | **Confirmed** for Latin/Devanagari (C09); **bypassed** for Bengali/Tamil/number-only answers (M10, M14) |

## 10. Recommended next improvements (not implemented)

This task is evaluation-only. Each item should be adopted only after it passes this benchmark (`--reps ≥ 3`) without regressions, especially on the refusal cases.

| # | Owner | Change | Benchmark cases |
|---|---|---|---|
| 1 | SI | DF-01: strip punctuation (danda) before the stop-list lookup; add "say", "first/second/third point", Marathi follow-up words | C02, C04, C12, C14 |
| 2 | SI | Decline detector: allow longer "No information … found in the evidence" phrases; do not treat "There is no evidence that <premise>" followed by a supported correction as a decline | F02, A10 |
| 3 | SI | Support check: cover all Indic scripts (Unicode letters + marks); never skip number-only answers (the number must be in the cited chunk); decide how to treat cross-language answers (e.g. numbers / named entities) | M10, M14, C13, M11, M20 |
| 4 | SI + 4C | Ingestion: text-quality gate for PDF text layers (orphan vowel signs, word-recall heuristics) with OCR fallback or a clear failure code. A distinct "scanned PDF / no text layer" message in 4C | D01–D04, M01–M03, M08, F05, M27 |
| 5 | SI | YouTube: check the transcript's script against the declared track language; flag or refuse noise tracks; record when the ingested track is a machine translation | M15, M23 |
| 6 | 4AB | Prompt (coordinated, evaluated): answer in the student's language; paraphrase captions; follow format/simplify/example instructions; on follow-ups add new information or say there is none; report conflicting sources; ask for clarification when "that" has no referent | C01–C05, C08, D06–D12, E03 |
| 7 | 4AB | BM25: Unicode-aware tokenisation (keep combining marks inside words) | D06, D07, D10 |
| 8 | Inf (product decision) | Evaluate a multilingual embedding model (e.g. the intended Qwen3-Embedding) on this benchmark. This is a model change and needs approval | D12, M20–M25 |
| 9 | Evaluation | Human confirmation of `human_review.json`; add approved real course PDFs (incl. Word/Google-Docs exports in Hindi/Marathi) and Bengali/Spanish caption videos; ≥3 repetitions | — |

## 11. Reproduction

From `D:\Accion-Project\integration`, with Ollama running `llama3:latest` and `all-minilm` and ports 8021/8022 free:

```powershell
# offline tests (no network): 23 passed, 8 xfailed (known defects)
.venv\Scripts\python.exe -m pytest tests/ai_quality -q

# offline validation only: ground truth 63/63, guard 10/10, probes (~1 min)
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.run_benchmark --offline-only --out <new dir>

# full baseline exactly as run here (~27 min on the reference laptop)
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.run_benchmark --reps 2 --out docs\evidence\ai-quality-benchmark\<new dir>

# re-score an existing run with the current rules (no model calls)
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.run_benchmark --rescore docs\evidence\ai-quality-benchmark\<dir>

# Markdown tables
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.report_tables docs\evidence\ai-quality-benchmark\<dir>
```

Notes:
- Captions are replayed from `D:\Accion-Project\.work\testdata\youtube\aiq-cache\` by default. Use `--capture-youtube` to refresh them from YouTube, or `--youtube-cache ""` for live fetching.
- PDFs are rebuilt with `node tests/ai_quality/fixtures/build_fixtures.mjs` and then `.venv\Scripts\python.exe tests/ai_quality/fixtures/raster_to_pdf.py`.
- Details are in `tests/ai_quality/README.md`.

## 12. Limitations of this evaluation

- **Manual review by an AI agent:** the manual verdicts were made by the evaluating agent and need human confirmation. Key-fact regexes can be too strict (B03, D13) or too loose; both cases are recorded.
- **Synthetic PDFs:** fictional facts isolate grounding. One PDF producer (Chromium) was tested for Indic text; results may differ for other producers.
- **Replay:** YouTube captions were replayed (captured the same evening with the production fetcher). Live ingestion was verified on the same videos while preparing the dataset, before the rate limit.
- **Sample sizes:** small per language (Bengali 4, Tamil 4, Gujarati 1, Urdu 1). Two repetitions only, though all answers were identical.
- **Not tested in this task:**
  - the browser UI for these cases (earlier tasks verified Hindi rendering and citation chips);
  - the persistent (`local`) storage mode (same retrieval code);
  - the Qwen3 remote embedding configuration;
  - concurrent load.
- **Language detection:** heuristic. Corrupted Marathi was read as Hindi (M02).

## 13. Files created, and confirmation that nothing else changed

| Path | Type |
|---|---|
| `docs/ai-quality/AI_Quality_Benchmark_Report.md` | new (this report) |
| `docs/ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md` | new |
| `tests/ai_quality/` (`__init__.py`, `dataset.py`, `scoring.py`, `eval_server.py`, `run_benchmark.py`, `report_tables.py`, `test_offline.py`, `README.md`, `fixtures/`) | new |
| `docs/evidence/ai-quality-benchmark/baseline-run1/` | new evidence. `*.prev-scoring.json` = the first scoring pass, kept after `--rescore` fixed three scorer bugs; raw answers unchanged |
| `D:\Accion-Project\.work\testdata\youtube\aiq-cache\` (outside the repository) | recorded captions (7 files) |

What was **not** changed:
- no file under `app/`; the pipeline hashes match the values recorded at run start;
- no Team 4AB file, prompt, model or configuration;
- no `.env*` file;
- no earlier report or evidence;
- the backup and data.

Other confirmations:
- **Git:** no git operation other than read-only `status`, `rev-parse` and `log`.
- **Test data:** all data used was in-memory and synthetic, plus public videos. No existing database was touched.
- **Leftover processes:** one Word process started by the abandoned producer test was stopped (start time verified as this session's). No other process was left running.
- **Backend suite after the work:** **713 passed, 4 skipped, 8 xfailed, 0 failed.** That is the earlier 690 + 4 skipped, unchanged, plus the 23 new offline tests and the 8 known-defect xfails.
