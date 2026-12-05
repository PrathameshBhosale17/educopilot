# EduCopilot — Technical Defect and Improvement Handover to Team 4AB

| Item | Detail |
|---|---|
| From | Team 4C (integration, end-to-end and reliability testing, AI quality benchmark) |
| To | Team 4AB (answer generation, retrieval, ingestion design) |
| Date | 19 November 2026 |
| Basis | AI quality benchmark run `baseline-run1` on branch `integration/4c-contract` @ `23f955e`, plus Team 4C Tasks 6–9 reports |
| Nature | **Technical handover and defect report. Nothing has been fixed.** No application code, prompt, model, retrieval or citation logic was changed for this report |
| Companion documents | `TEAM4AB_DEFECT_REGISTER.md` (one row per issue) · `TEAM4AB_BENCHMARK_CASE_MAPPING.md` (every non-passing case) · `TEAM4AB_EVIDENCE_INDEX.md` (files, fields, source lines) |

## How to read this report

- **Issue IDs:**
  - `GEN` = answer generation
  - `RET` = retrieval
  - `ING` = ingestion / extraction
  - `FU` = follow-up handling
  - `VAL` = answer validation
  - `4C` = Team 4C frontend
- **Case IDs** (A01, D06, M15, …) are benchmark cases in `tests/ai_quality/dataset.py`. Each has a question, expected key facts, a supporting page or time window, an expected language and criteria. The ground truth for all 63 checked facts was found in the original sources.
- **"Confirmed"** means reproduced in the benchmark and traced to code. **"Likely cause"** means the effect is confirmed but the cause is a hypothesis to investigate together.
- **Owners** were assigned from code boundaries. The integration copy was compared with the Team 4AB repository (`D:\Accion-Project\team4ab`), file by file (§C.1). Owners were not assigned from where a failure became visible.
- **Benchmark terms:**
  - *Fact recall:* share of the expected key facts found in the answer.
  - *Topical citation:* a citation that points at the page or time window that contains the answer.
  - *Support check:* `canonical_query._support`, which measures the share of the answer's words found in the cited chunks; below 0.25 the answer is withheld.
  - *Withheld:* the student sees the standard "The available documents do not provide enough context…" message with no citations.

## Summary

The core of Team 4AB's design works and should be preserved:
- grounded answers;
- a strict citation allow-list;
- hybrid retrieval;
- page- and time-accurate citations.

On English material, the system answers correctly, cites the right page or time and refuses unrelated questions.

The problems are concentrated in four areas:

1. **Non-English material and cross-language use:**
   - Hindi lecture answers copy captions or are false;
   - Indic PDFs are corrupted before retrieval;
   - answers follow the material's language.
2. **Follow-up questions:** six repeat the previous answer word for word.
3. **A small number of grounded-looking but false answers:** 7 answers state false or unrelated facts with citations, all on non-English material.
4. **Gaps in the shared validation layer:** one refusal shipped with citations; some answers bypass the support check; some correct answers are withheld.

| | Count |
|---|---|
| Issues documented | **22**: 16 confirmed defects, 4 likely causes requiring investigation, 1 improvement suggestion, 1 optional enhancement |
| By primary owner | Team 4AB **8** · Shared integration **9** · Needs joint investigation **4** · Team 4C **1** (Infrastructure is a supporting owner in 3) |
| By priority | P0 **3** · P1 **11** · P2 **7** · P3 **1** |
| Non-passing benchmark cases | **47** of 93 (30 FAIL, 17 PARTIAL); every one is mapped to at least one issue |

**P0 items:**
- **GEN-02:** false or unsupported statements returned with citations.
- **VAL-02:** a refusal returned with citations.
- **VAL-03:** the support check is skipped for some scripts and for number-only answers.

---

## Section A — What is working well

These results come from the automatic checks plus a manual review. The manual review was done by the evaluating AI agent, **not** by independent human reviewers (see Section G). They are not a certification.

| Capability | Result | Evidence |
|---|---|---|
| **Overall baseline** | 46 of 93 cases PASS, 17 PARTIAL, 30 FAIL (manual verdicts; automatic: 44 / 20 / 29 per repetition) | `human_review.json`, `summary.json` |
| **Repeatability** | Both repetitions returned **identical answers for all 93 cases** (one process, sequential requests) | `summary.json` → `determinism` |
| **Citation validity** | **100%**: every citation that reached a student points to an existing page or a timestamp inside the video, in a document in the student's scope. No invalid or invented evidence label was ever shipped | `results.json` → `citation_checks` |
| **Citation topicality** | **95%** of cited answers cite the supporting page/time. 100% on English PDFs, English YouTube and multi-document cases | `summary.json` |
| **Citation allow-list (Team 4AB rules)** | 10/10 deterministic guard cases: invalid label, missing labels, invented inline label and malformed output are all withheld; valid and partial answers are kept | `probes.json` → `guard` |
| **English PDF + English YouTube QA** | **17 of 22** pass (A: 8 of 12; B: 9 of 10). English auto-generated and manually uploaded captions both work, with good paraphrasing (mean verbatim share 0.35 on YouTube) | A01–A12, B01–B10 |
| **Multi-document QA** | **6 of 8** pass, 2 partial: single document among several (E01), bridge facts across two PDFs (E02, E04, E06), PDF + two videos (E08) | E01–E08 |
| **Refusals on English material** | 11 of 14 correct with 0 citations, including unrelated, absent, injection and empty-scope questions. The support check also correctly withheld general-knowledge answers ("Lima [1]" in C09; M21) | A08, B04, B10, C09, F01, F03–F08 |
| **Streaming** | **16/16 consistent:** exactly one final event, 0 errors, streamed text equals the verified answer, same refusal decision as the non-streaming route; median first draft 1.06 s | `summary.json` → `streaming` |
| **Retrieval on small, same-language sources** | Gold page ranked first for 16 of 17 English questions (`all-minilm`); single-document Indic and Spanish PDFs were retrieved | `probes.json` → `embedding_rank` |
| **Integration** | The Team 4AB pipeline runs unchanged behind the Team 4C contract: workspace-scoped retrieval, page-exact PDF chunks, timestamp-exact caption chunks; 713 backend tests pass | Tasks 6–9 reports |

**Please preserve:**
- the citation allow-list in `_finalize`;
- fail-closed behaviour (any doubt → the standard refusal with no citations);
- page/time-exact chunking;
- workspace scoping in `retrieve_scoped`.

Several improvements below could accidentally weaken these. The acceptance rules in Section F require that they do not.

---

## Section B — Defect register (detail)

The one-line version of every issue is in `TEAM4AB_DEFECT_REGISTER.md`. Every affected case is in `TEAM4AB_BENCHMARK_CASE_MAPPING.md`.

### B1. Answer generation and factual grounding

#### GEN-02 — False or unsupported statements returned with citations (P0, needs joint investigation)

- **Cases:** D06, D11, M04, M10, M14, M15, M22 (7 of 93; all on non-English material).
- **Expected:** a stated fact must be supported by the cited evidence. If nothing supports an answer, refuse with no citations.
- **Actual:**

| Case | Question | Answer (with citations) | Truth |
|---|---|---|---|
| D06 | "इस लेक्चर के अनुसार कंस्ट्रक्टर कितने प्रकार के होते हैं?" (How many types of constructor?) | "कंस्ट्रक्टर के दो प्रकार होते हैं: स्टैटिक और नॉन स्टैटिक" (two types: static and non-static), 7 citations | Three types: non-parameterized, parameterized, copy (13:20–17:40). 6 of 7 citations are off-topic, e.g. 55:13 "कंस्ट्रक्टर इन स्टैटिक मेथड" |
| D11 | "भारत की राजधानी क्या है?" (capital of India) | The lecture's opening caption, verbatim, 1 citation | Not in the material: should refuse |
| M04 | "केंद्राचा वार्षिक नफा किती आहे?" (annual profit) | "450 रुपये" | That is the honey price; profit is not stated |
| M10 | "সমবায়ের বার্ষিক আয় কত?" (annual income) | "১২০ টন" | That is the fish output; income is not stated |
| M14 | Tamil "annual revenue?" | "1998" | That is the founding year |
| M15 | Tamil "what is photosynthesis according to this video?" | "The video appears to be about … photosynthesis, chlorophyll, and possibly some personal or professional issues", 7 citations | The only caption track is unrelated noise (ING-03) |
| M22 | Hindi "four necessary conditions for deadlock" | Lists "no progress" instead of mutual exclusion | Lecture: mutual exclusion, hold and wait, no preemption, circular wait |

- **Evidence:** `traces.jsonl` shows the support score each answer received: D06 0.75, D11 1.00, M04 1.00, M10 and M14 not computed (VAL-03), M15 0.50.
- **Root cause (established in part):**
  1. **Generation** (Team 4AB `SYSTEM` prompt, `llama3:latest`) picks a nearby value or synthesises from off-topic chunks instead of refusing.
  2. The shared **support check** passes these answers, because word overlap is not claim support (VAL-04) and some scripts are not checked (VAL-03).
  3. **Noisy evidence** in D06 comes from retrieval (RET-01/02/03), and in M15 from ingestion (ING-03).
- **Why joint:** no single component can be fixed alone without risking the others. A prompt change cannot close the validation gap, and a stricter check alone would also withhold correct answers.
- **Recommendation:**
  - Team 4AB: evaluate prompt guidance ("if the evidence does not answer the exact question, say so; do not substitute a related number").
  - Shared integration: fix VAL-03 and agree a design for VAL-04.
  - Re-run the 7 cases together.
- **Acceptance:**
  - none of the 7 cases returns a false or unrelated statement with citations;
  - D11, M04, M10, M14 and M15 are refused with 0 citations;
  - D06 and M22 state only supported facts;
  - no currently passing case regresses.

#### GEN-01 — Hindi lecture answers copy caption fragments instead of explaining (P1, Team 4AB)

- **Cases:** D07, D08, D09, D10, D11, C12. Context: **0 of 6 grounded questions pass on the Hindi lecture** (D06–D10, C12).
- **Expected:** a short explanation in Hindi that contains the key facts and cites the supporting time.
- **Actual:**
  - D09 ("Why doesn't Java need destructors?") returns a 100% verbatim caption run that never mentions the garbage collector, although it is in the same caption segment.
  - D08 ("What does a copy constructor do?") returns "कॉपी कंस्ट्रक्टर से हमें कंस्ट्रक्टर बना लिया जाता है", which is not an explanation.
  - D07 and D10 are meaningless fragments.
- **Evidence:** `results.json` metric `verbatim_share_vs_captions` (D09 and D11: 1.00); captions in the recorded transcript `bSrm9RXwBaI.json`.
- **Root cause:**
  - The `SYSTEM` prompt (text identical to the Team 4AB repository) says "Answer only from supplied evidence" but has no instruction to explain or paraphrase.
  - The evidence is raw Hindi ASR captions without punctuation.
  - In D07 and D10 the supporting segment was not retrieved at all (RET-01/RET-02), so generation had nothing correct to explain.
- **Recommendation:**
  - After the retrieval items, evaluate a paraphrase/explanation instruction.
  - If needed, ask whether the current 8B model is adequate for Hindi ASR input (Team 4AB's decision).
- **Acceptance:**
  - D06–D10 and C12 contain the key facts in the student's words;
  - verbatim share vs captions is clearly lower than baseline (agree the threshold);
  - the answers cite the supporting window.

#### GEN-03 — Answer language follows the evidence, not the student's question (P1, Team 4AB)

- **Cases:** D12, D14, M19, M22, M23, M25.
- **Expected:** answer in the language the student asked in. This is the assumed product rule; please confirm it with the product owner.
- **Actual:**
  - D12 (Hindi question about an English PDF) → correct answer in English.
  - M25 (Urdu question) → English.
  - M19 (English question about a Spanish PDF) → "Bélgica".
- **Root cause:** `SYSTEM` contains no answer-language rule. The model mirrors the evidence language.
- **Dependency:** answering in the student's language produces more cross-language answers. The support check currently **withholds** those (VAL-05: C13 produced a Hindi answer that was withheld). GEN-03 and VAL-05 must be evaluated together, or correct answers will disappear.
- **Acceptance:**
  - the 6 cases answer in the question's language with unchanged facts and citations;
  - same-language cases keep passing.

#### GEN-05 — Format and task instructions in follow-ups are ignored (P2, Team 4AB)

- **Cases:** C05, C03.
- **Actual:**
  - C05: "Summarise that in three bullet points" → a paragraph with 0 bullets.
  - C03: "Give an example." → the previous answer, no example.
- **Root cause:** the prompt says "Be concise and structured" but nothing about following the student's format or task request.
- **Acceptance:** C05 returns exactly three supported bullets; C03 gives an example grounded in the thresholds.

#### GEN-06 — Answers a question that was not asked (P2, Team 4AB; shared integration supporting)

- **Cases:** A09, C08.
- **Actual:**
  - A09 "How tall is the Korrin Dam?" → reservoir levels with a citation. No height is invented, but the question is not answered and the gap is not stated.
  - C08 first message "Can you explain that further?" with no previous turn → the model chose a topic itself (percolation ponds) and answered.
- **Ownership:**
  - generation (Team 4AB);
  - shared integration for C08: DF-01 marks it as a follow-up but there is no "ask for clarification" path.
- **Acceptance:** A09 is refused with 0 citations; C08 asks what "that" refers to, or refuses.

#### GEN-07 — Incomplete answers (P2, Team 4AB)

- **Cases:** A05, A11, B02, E03, E07, M06.
- **Actual:**

| Case | What is incomplete |
|---|---|
| A05 | Omits "controlled release" |
| A11 | Answers only "No [1]" to a false premise, with no correction |
| B02 | Omits the assignment edge |
| E03 | Reports the 2023 value 2.1 bn but not the conflicting original 2.3 bn |
| E07 | Correct conclusion, no dates |
| M06 | Omits oxygen |

- **Acceptance:** all key facts are present; E03 reports both values with their sources; A11 corrects the premise.

#### GEN-08 — Degenerate output on a cross-language question (P2, Team 4AB; likely cause requiring investigation)

- **Case:** M07 (English question about Marathi captions).
- **Actual:** the raw model output was "Annnnnn [1]…[8]". The support check correctly withheld it, so the student saw a refusal.
- **Request:** investigate the stability of cross-language generation with the current model.
- **Acceptance:** M07 returns a grounded English answer or a clean refusal.

### B2. Retrieval and multilingual retrieval

The table separates the stage at which each multilingual failure starts:

| Stage | Issue | Owner |
|---|---|---|
| Extraction (before retrieval) | ING-01 Indic PDF text corrupted | Shared integration |
| Retrieval, keyword | RET-01 BM25 tokeniser | Team 4AB |
| Retrieval, semantic | RET-02 embedding model limits | Joint |
| Retrieval, ranking | RET-03 off-topic chunks on long sources | Joint |
| Source selection | ING-03, ING-04 YouTube tracks | Shared integration |
| Generation | GEN-01, GEN-03 | Team 4AB |

#### RET-01 — BM25 tokeniser splits Indic words into single letters (P1, Team 4AB)

- **Location:** `app/services/bm25_index.py` lines 8–9, `re.findall(r"\w+", text.casefold())`. The file is byte-identical to the Team 4AB repository.
- **Evidence (`probes.json` → `bm25_tokenisation`):** "कॉपी कंस्ट्रक्टर क्या है?" → `क, प, क, स, ट, रक, टर, क, य, ह`.

| Language | Single-letter tokens |
|---|---|
| Hindi | 8 of 10 |
| Marathi | 8 of 11 |
| Bengali | 6 of 8 |
| Tamil | 6 of 7 |
| Gujarati | 5 of 7 |
| Urdu, Spanish, English | 0 (words kept whole) |

- **Cause (confirmed):** Python's `\w` does not include Indic vowel signs and viramas (Unicode combining marks), so every word breaks at them. Keyword matching on Indic text becomes single-letter overlap.
- **Impact:** contributes to off-topic retrieval on the 66-minute Hindi lecture (D06, D07, D10, C12). Its exact share of each failure is not isolated.
- **Acceptance:**
  - `tests/ai_quality/test_offline.py::test_bm25_keeps_indic_words_whole` passes (today it is an expected failure, `xfail`);
  - English and Spanish tokens are unchanged;
  - D06, D07 and D10 retrieve the supporting segment (trace field `support_in_retrieved_context`).

#### RET-02 — Weak cross-language and long-source semantic retrieval with the default embedding model (P1, needs joint investigation)

- **Facts:**
  - The deployed embedding model is `all-minilm` (384 dimensions). It is Team 4AB's default (`app/core/config.py` line 96; the same in the Team 4AB repository) and the documented launcher's choice (`.work/demo/start-demo.ps1` line 84).
  - Team 4AB already integrated an optional Qwen3-Embedding path through a remote API. It is not configured in the deployment and was **not evaluated**.
- **Evidence (`probes.json` → `embedding_rank`, 14 pages, clean text):**

| Question → page | Gold page rank |
|---|---|
| English questions | 1 in 16 of 17 |
| Hindi → English (D12) | 13 |
| English → Hindi (M20) | 9 |
| Gujarati → English (M24) | 13 |
| Urdu → English (M25) | 11 |

  Same-script, single-document languages rank first only because they are the only page in that script. The supporting lecture segment was not retrieved in D07, D10 or M21.
- **Hypothesis:** an English-trained embedding model is the main limit for cross-language and long non-English sources.
- **Request:**
  - Team 4AB to evaluate alternatives on this benchmark, including the existing Qwen3 path.
  - Report latency and resource use alongside quality.
  - Model replacement is **not** assumed to be the only solution; RET-01 should be fixed and measured first.
- **Acceptance:**
  - the chosen configuration retrieves the supporting chunk in D07, D10 and M21;
  - it improves the cross-language ranks;
  - English stays at 16/17 rank 1 or better.

#### RET-03 — Off-topic chunks dominate on long non-English sources (P2, needs joint investigation)

- **Evidence:** D06 cites 7 segments, 6 of them off-topic. Topicality on the Hindi lecture is D06 1/7, D07 0/2 and D10 0/4, while every other category is 100%.
- **Observation (not a defect):** `LAYA_ENABLED='false'` in the launcher (line 143), so no re-ranking step runs.
- **Request:** measure again after RET-01/RET-02 and decide jointly whether re-ranking (for example, the existing LAYA layer) is needed.

#### ING-03 — YouTube caption track with noise accepted as Ready (P1, shared integration)

- **Evidence:** the Tamil video `1Ii5fAysWuY` has only a `hi` auto-generated track that contains unrelated Hindi words, because YouTube offered no Tamil captions for the two Tamil lectures probed. It was ingested as Ready (14 chunks), and M15 was answered with 7 citations.
- **Location:** `app/api/ingest_v1.py` `fetch_youtube_transcript` (line 212). This is integration code, not in the Team 4AB repository. It has no language or quality check.
- **Acceptance:** a track whose text does not match its language code is not marked Ready (clear message to the student), or M15 is refused with 0 citations.

#### ING-04 — YouTube track preference always picks an English track, including machine translations (P2, improvement suggestion, shared integration)

- **Facts:**
  - The fetcher prefers any `en*` track (`PREFERRED_TRANSCRIPT_LANGUAGES`, line 193; `rank`, line 241).
  - A spoken-Hindi lecture (`l39OwDdYfHo`) is therefore ingested from YouTube's machine-translated `en-US` track. English answers work (B08, B09 pass); a Hindi question gets an English answer (M23).
  - Translation tracks are never requested.
- **Request:** an agreed, documented track policy, plus visibility of which track was ingested.

#### ING-01 — Indic-script PDF text is corrupted at extraction (P1, shared integration; Team 4AB supporting)

This is listed here because it is often mistaken for a retrieval or generation defect. It happens **before** retrieval.

- **Location:** `app/api/ingest_v1.py` `extract_pdf_pages` (line 149). This is integration code (not in the Team 4AB repository). Team 4AB's own `media.py` uses the same pypdf approach.
- **Evidence (`probes.json` → `extraction_fidelity`):**

| Language | Word recall | Example |
|---|---|---|
| English, Spanish | 1.00 | — |
| Hindi | 0.69–0.72 | "स्थापना" → "ापना", "श्रीमती" → "ीमती" |
| Marathi | 0.48–0.59 | — |
| Tamil | 0.45 | — |
| Bengali | 0.40 | — |

  10 of 43 PDF ground-truth facts are lost. pdf.js gives the same text, so the PDF text layer itself is the source.
- **Effect:** answers copy the corrupted text (D01 "ीमती िवमला", D04 "माच"), and the support check compares answers with corrupted evidence (M20).
- **Acceptance:** broken Indic text layers are detected and handled (OCR fallback or a clear failure), and the lost facts in D01, D03, D04, M01, M03 and M08 reach the answer.

### B3. Follow-up question handling

Only **4 of 14** follow-up cases pass (C06, C07, C09, C10). Two independent stages are involved:

| Stage | Component | Owner | Issue |
|---|---|---|---|
| Query construction: is this a follow-up? If yes, search with the earlier topic | `canonical_query._is_followup`, `_retrieval_query` | Shared integration | FU-01 |
| Answer generation from evidence + history | `llm_generator._prepare` + `SYSTEM` | Team 4AB | GEN-04, GEN-05, GEN-06 |

#### FU-01 — Follow-up detection misses common follow-ups (P1, shared integration)

Production detector results (`_is_followup`, verified directly):

| Follow-up (case) | Detected | Why missed |
|---|---|---|
| "Can you say more?" (C02) | No | "say" is not in the non-topic word list |
| "Explain the second point." (C04) | No | "second" is not in the list (only "second one" is a pattern) |
| "दूसरे प्रकार के बारे में और बताइए।" (C12) | No | `_TOPIC_WORD` (line 68) covers `[ऀ-ॿ]`, which **includes the danda "।"**. So "बताइए।" never matches the stop-word "बताइए", and the topic-word count becomes 4 (more than the limit of 3) |
| "आणखी माहिती सांगा." (C14, Marathi) | No | No Marathi follow-up words |
| "Can you explain that further?" / "Give an example." | Yes | — |

When detection fails, retrieval searches only the follow-up text (trace `retrieval_query.searched`). In C12 this produced an unrelated caption fragment.

- **Acceptance:**
  - all four phrasings are detected;
  - independent questions (e.g. C07) are still not follow-ups;
  - existing DF-01 tests pass.

#### GEN-04 — Follow-ups repeat the previous answer word for word (P1, Team 4AB; shared integration supporting)

- **Cases:** C01, C02, C03, C04, C11, C14. The similarity to the previous answer is 1.00 in all of them except C11 (0.99).
- **Key fact:** **C01 and C03 were detected as follow-ups and retrieval was widened, and they still repeated.** Fixing FU-01 alone will therefore not fix repetition.
- **Root cause (likely):** the generator receives the same evidence and its own previous answer in history, has no instruction to add new information, and runs at temperature 0.
- **Earlier work:** this repetition was first reported in Tasks 7–9. Task 9 evaluated a rewrite of the follow-up question and **did not ship it**, because it introduced a hallucination and a different repetition (`docs/Team4C_Final_Integration_Regression_Report.md` §6.1).
- **Acceptance:**
  - no verbatim repeat in the 6 cases;
  - each adds supported new content or says the material has nothing more;
  - C06, C07, C09 and C10 keep passing.

**Follow-ups without prior context** (C08) and **format requests** (C05) are covered under GEN-06 and GEN-05.

### B4. Language consistency and multilingual support

Accepting a question in a language is **not** the same as answering from documents and videos in that language. The chat box accepts any Unicode text (2,000-character limit). Support was therefore measured separately per channel, and only where tested. Full matrix: `docs/ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md`.

| Language | Chat (ask + grounded answer in the same language) | PDF (text PDFs) | YouTube | Overall |
|---|---|---|---|---|
| English | Verified supported | Verified supported | Verified supported (auto + manual captions) | **Verified supported** |
| Spanish | Verified supported | Verified supported | Not tested | Verified for chat and PDF |
| Hindi | Partially supported (English answers to English material) | Partially supported (corrupted extraction) | Partially supported (ingests; 0/6 lecture questions pass) | **Partially supported** |
| Marathi | Partially supported | Partially supported (corrupted extraction) | Partially supported (1 of 2 pass) | **Partially supported** |
| Bengali | Partially supported | Partially supported (word recall 0.40) | Not tested | Partially supported (chat, PDF) |
| Tamil | Partially supported | Partially supported (word recall 0.45) | **Not supported in tested cases** (no usable captions) | Partially supported (chat, PDF) |
| Gujarati | Partially supported (question understood; number-only answer) | Not tested | Not tested | Chat only |
| Urdu | Partially supported (understood; answered in English) | Not tested | Not tested | Chat only |
| Scanned PDFs (any language) | — | **Not supported** (no OCR, ING-02) | — | Not supported |
| All other languages | Not tested | Not tested | Not tested | **Not tested** (no support is claimed) |

Model capability versus product support:
- `llama3:latest` wrote Hindi, Marathi, Bengali, Tamil and Spanish when the evidence was in that language.
- The end-to-end limits come mostly from the stages around the model: ING-01, RET-01, RET-02, VAL-03, VAL-05 and GEN-03.

### B5. Citation and answer-support validation

These checks live in `app/api/canonical_query.py`. That file is integration code, not in the Team 4AB repository, so the **owner is shared integration**. They are listed here because they decide what students see from Team 4AB's answers.

Citation integrity and grounding stay strict requirements. **None of the recommendations below disables or loosens a check to raise the pass rate.**

| ID | Problem | Case | Evidence (`traces.jsonl`) | Location |
|---|---|---|---|---|
| **VAL-02** (P0) | A refusal is returned **with 8 citations**: "No information provided about sorting a list is found in the given evidence." | F02 | `declines=false`, `support=0.5` | `_DECLINE_RES` rule at lines 202–204 allows at most 3 words between "No" and "is … found"; here there are 5 |
| **VAL-03** (P0) | Support check **skipped** for Bengali/Tamil/Gujarati script and number-only answers, so wrong answers keep their citations | M10, M14 | `support=null` | `_WORD` (line 316) matches only Latin + Devanagari letters; `_support` returns None when there are no words (line 386) |
| **VAL-01** (P1) | A **correct** answer that rejects a false premise is withheld as a refusal | A10 | Model wrote "There is no evidence to suggest that drip irrigation increased … In fact … reduced … by 37 percent [1]"; `declines=true`, support 0.875 | Decline rule at lines 182–186 ("There is no … evidence"); `_declines` line 293 |
| **VAL-05** (P1) | **Correct cross-language answers withheld** | C13, M11, M20 | Support 0.167, 0.0, 0.2 | `_support` / `_skeleton`: consonant mapping only for Devanagari (lines 329–345); M20's evidence is also corrupted (ING-01) |
| **VAL-04** (P1, joint) | **False answers accepted:** word overlap is not claim support. False synthesis (D06, 0.75) and verbatim off-topic copies (D11, 1.00; M04, 1.00) pass | D06, D11, M04 | as listed | `_support` line 375, `MIN_SUPPORT=0.25` line 323 |

**Acceptance for all VAL items:**
- the listed cases behave as expected;
- **every refusal case still refuses with 0 citations**;
- the guard suite stays 10/10;
- the 140 decline regression tests (`tests/test_decline_citations.py`, `tests/test_decline_no_evidence_word.py`) still pass.

### B6. Other observations

| Observation | Status | Evidence |
|---|---|---|
| Scanned PDFs cannot be ingested (ING-02, P2). The student sees "This file's source could not be validated" | Confirmed defect; shared integration + Team 4C (message, `team4c/lib/ingestion.ts` line 69). Team 4AB's own `media.py` also defers image-PDF OCR (line 89, "a later phase") | F05, M27 (they pass only because refusal is correct); job code `no_text` |
| Re-ranking is not active (`LAYA_ENABLED='false'`) | Observation, tracked under RET-03; not a defect by itself | Launcher line 143 |
| Duplicate passages from duplicate uploads | **Not reproduced.** Reported in Task 7 and fixed by Team 4C content de-duplication (Task 8, D5). No duplicate-passage effect was seen in this benchmark | Task 8 report §3 |
| Ambiguous and unsupported questions | English unsupported questions are refused well (11/14). Ambiguous first-turn follow-up: GEN-06 (C08). Unsupported Indic questions: GEN-02 / VAL-03 | Section A, B1, B5 |
| UI attributes for non-Latin / RTL text (4C-01, P3) | Team 4C optional item: `<html lang="en">`, Latin-only font subset, no `dir="auto"`. Not tested in a browser | `team4c/app/layout.tsx` lines 15, 34 |

---

## Section C — Ownership matrix

### C.1 How ownership was determined

The integration copy was compared with the Team 4AB repository, file by file:

| File | Finding | Owner |
|---|---|---|
| `bm25_index.py`, `chunking.py`, `youtube_processor.py` | Byte-identical to Team 4AB | Team 4AB |
| `llm_generator.py` | `SYSTEM` prompt text and citation rules are Team 4AB's. Integration restructured it into `_prepare`/`_finalize` and added streaming | Team 4AB (prompt, rules) |
| `hybrid_retriever.py` | Ranking and RRF are Team 4AB's; integration added workspace scoping | Team 4AB (ranking) |
| `config.py` | Default embedding `all-minilm` is Team 4AB's default | Team 4AB default |
| `canonical_query.py`, `ingest_v1.py` | **Do not exist in the Team 4AB repository**; Team 4C-facing integration code | Shared integration |
| Frontend messages and layout | `team4c/` | Team 4C |
| Launcher (`.work/demo/start-demo.ps1`) | Model availability and flags | Infrastructure / deployment |

Team 4AB is **not** assigned anything in the Team 4C frontend, authentication, workspace isolation or deployment code.

### C.2 Matrix

| ID | Pri. | Primary owner | Supporting owner | Why this owner | Confirmed location |
|---|---|---|---|---|---|
| GEN-02 | P0 | Needs joint investigation | Team 4AB; Shared integration | Generation produces the false answer; the shared support check fails to stop it | `llm_generator.SYSTEM`; `canonical_query._support` |
| VAL-02 | P0 | Shared integration | — | Decline patterns are integration code | `canonical_query._DECLINE_RES` l.202–204 |
| VAL-03 | P0 | Shared integration | — | Support-check word pattern | `canonical_query._WORD` l.316, `_support` l.386 |
| GEN-01 | P1 | Team 4AB | Retrieval (RET-01/02) | Prompt text and model are Team 4AB's | `llm_generator.SYSTEM` l.10 |
| GEN-03 | P1 | Team 4AB | — | No language rule in the Team 4AB prompt | `llm_generator.SYSTEM` |
| GEN-04 | P1 | Team 4AB | Shared integration (FU-01) | Repeats even when the follow-up is detected (C01, C03) | `llm_generator._prepare` l.25 / `SYSTEM` |
| RET-01 | P1 | Team 4AB | — | Byte-identical Team 4AB file | `bm25_index.tokenize` l.8–9 |
| RET-02 | P1 | Needs joint investigation | Team 4AB (model decision); Infrastructure | Team 4AB default model; deployment did not configure the optional Qwen3 path | `config.py` l.96; launcher l.84 |
| ING-01 | P1 | Shared integration | Team 4AB (same approach in `media.py`) | Team 4C-facing extractor is integration code | `ingest_v1.extract_pdf_pages` l.149 |
| ING-03 | P1 | Shared integration | Infrastructure / external (YouTube ASR coverage) | Track handling is integration code | `ingest_v1.fetch_youtube_transcript` l.212 |
| FU-01 | P1 | Shared integration | — | DF-01 is integration code | `canonical_query._TOPIC_WORD` l.68, `_NOT_TOPIC` l.71, `_NOT_TOPIC_HI` l.87 |
| VAL-01 | P1 | Shared integration | — | Decline patterns | `canonical_query._DECLINE_RES` l.182–186 |
| VAL-04 | P1 | Needs joint investigation | Shared integration; Team 4AB | The design of support checking affects both teams | `canonical_query._support` l.375 |
| VAL-05 | P1 | Shared integration | — | Support-check matching | `canonical_query._skeleton` l.336 |
| GEN-05 | P2 | Team 4AB | — | Prompt | `llm_generator.SYSTEM` |
| GEN-06 | P2 | Team 4AB | Shared integration (no clarification path, C08) | Prompt; DF-01 handling | `SYSTEM`; `canonical_query._retrieval_query` l.520 |
| GEN-07 | P2 | Team 4AB | — | Prompt / model | `SYSTEM` |
| GEN-08 | P2 | Team 4AB | — | Model behaviour (investigate) | `llama3:latest` |
| RET-03 | P2 | Needs joint investigation | Team 4AB; Infrastructure (LAYA disabled) | Ranking is Team 4AB's; the re-ranker flag is a deployment choice | `hybrid_retriever._rank` l.111; launcher l.143 |
| ING-02 | P2 | Shared integration | Team 4C (message); Team 4AB (OCR deferred in `media.py`) | Extractor + message + product decision | `ingest_v1` l.78, l.149; `team4c/lib/ingestion.ts` l.69 |
| ING-04 | P2 | Shared integration | Team 4C (show the track used) | Track policy is integration code | `ingest_v1` l.193, l.241 |
| 4C-01 | P3 | Team 4C | — | Frontend | `team4c/app/layout.tsx` l.15, l.34 |

**Issue totals:**

| Primary owner | Issues |
|---|---|
| Team 4AB | 8 |
| Shared integration | 9 |
| Needs joint investigation | 4 |
| Team 4C | 1 |

Infrastructure is a supporting owner in 3 issues (RET-02, RET-03, ING-03).

**Case-level involvement (verified from `human_review.json`):** across the 47 non-passing cases, **34 involve Team 4AB, 26 involve shared integration and 4 involve infrastructure**. These **overlap**: one case can involve several owners. For example, D06 involves generation, retrieval and the support check. They are not exclusive totals and do not add up to 47.

---

## Section D — Priority and recommendations

- **P0** = critical correctness.
- **P1** = high student impact.
- **P2** = important improvement.
- **P3** = optional.

All recommendations are directions, not instructions. Team 4AB owns all decisions on its models, embedding models, prompts and retrieval architecture.

| ID | Pri. | Problem | Why it matters to students | Recommended direction | Owner | Dependencies | Acceptance (summary) | Cases |
|---|---|---|---|---|---|---|---|---|
| GEN-02 | P0 | False/unrelated statements with citations | A citation makes a false answer look verified, so the student learns something wrong with confidence | Prompt guidance against substituting related facts; stronger support decision (VAL-03/04); re-run together | Joint | VAL-03, VAL-04, RET-01/02, ING-03 | 0 false statements with citations in the 7 cases; unsupported ones refused | D06, D11, M04, M10, M14, M15, M22 |
| VAL-02 | P0 | Refusal shipped with citations | The student is pointed to sources that do not contain the answer | Extend the decline patterns to this phrasing family, with tests | SI | — | F02 refused, 0 citations; no new false refusals | F02 |
| VAL-03 | P0 | Support check skipped (scripts, numbers) | Wrong answers in Bengali/Tamil or number-only answers are never checked | Cover all scripts and number-only answers in `_support` | SI | — | Every answer gets a support decision; M10, M14 refused or supported | M10, M14 |
| GEN-01 | P1 | Hindi lecture answers copy captions | The student gets fragments, not explanations | Paraphrase/explain instruction; Team 4AB to judge model fitness for Hindi ASR input | 4AB | RET-01, RET-02 | Key facts in the student's words; lower verbatim share | D07–D11, C12 |
| GEN-03 | P1 | Answer language follows the material | A Hindi-speaking student gets English answers | Answer-language rule in the prompt | 4AB | **VAL-05** (otherwise correct answers are withheld) | 6 cases in the question's language | D12, D14, M19, M22, M23, M25 |
| GEN-04 | P1 | Verbatim repetition in follow-ups | "Tell me more" gives nothing new | Instruct: add new supported content or say none; evaluate ≥3 repetitions | 4AB | FU-01 (helps retrieval, not sufficient) | No verbatim repeat in 6 cases; C06, C07, C09, C10 still pass | C01–C04, C11, C14 |
| RET-01 | P1 | BM25 splits Indic words | Keyword search on Indic text is close to random | Unicode-aware tokenisation | 4AB | — | Offline test passes; supporting segment retrieved | D06, D07, D10, C12 |
| RET-02 | P1 | Cross-language/long-source retrieval | Cross-language questions find the wrong page | Evaluate embedding options incl. existing Qwen3 path; report latency/resources | Joint | RET-01 first; deployment for a remote model | Supporting chunk retrieved in D07, D10, M21; English ranks kept | D07, D10, M21 (+ probe ranks) |
| ING-01 | P1 | Indic PDF text corrupted | Facts and names are lost or garbled before any model sees them | Detect broken text layers; OCR fallback or clear failure | SI | Product decision on OCR | Lost facts reach answers in D01, D03, D04, M01, M03, M08 | D01, D03, D04, M01–M03, M08, M26, C11, M20 |
| ING-03 | P1 | Noise caption track ingested | The student gets an invented "summary" of a video | Script/language check before Ready | SI | — | M15 track rejected with a clear message, or refused | M15 |
| FU-01 | P1 | Follow-up detection misses | The follow-up searches without the topic, so the answer is irrelevant | Strip punctuation (danda); add "say", "Nth point", Marathi words | SI | — | 4 phrasings detected; C07 not | C02, C04, C12, C14 |
| VAL-01 | P1 | Premise correction withheld | The student who made a wrong assumption gets "not enough context" instead of the correction | Exempt decline-then-supported-correction patterns | SI | — | A10 answered; refusals unchanged | A10 |
| VAL-04 | P1 | Lexical support accepts false synthesis | Grounded-looking false answers pass | Agree a claim- or relevance-level design; keep fail-closed | Joint | GEN-02 | D06, D11, M04 withheld; no passing case lost | D06, D11, M04 |
| VAL-05 | P1 | Correct cross-language answers withheld | Correct translations and cross-language answers disappear | Language-aware matching (numbers, names, transliteration) without loosening same-language checks | SI | GEN-03, ING-01 | C13, M11, M20 returned; all refusals still refuse | C13, M11, M20 |
| GEN-05 | P2 | Format/example requests ignored | "3 bullets" or "example" requests are not served | Prompt: follow format/task requests | 4AB | — | C05 3 bullets; C03 example | C03, C05 |
| GEN-06 | P2 | Answers a question that was not asked | Misleading relevance | Refuse absent details; clarification path for referent-less follow-ups | 4AB (+SI) | FU-01 | A09 refused; C08 clarifies/refuses | A09, C08 |
| GEN-07 | P2 | Incomplete answers | Partial information; conflicting sources hidden | Prompt: answer every part; report conflicts | 4AB | — | Key facts complete; E03 shows both values | A05, A11, B02, E03, E07, M06 |
| GEN-08 | P2 | Degenerate output | Refusal instead of an answer | Investigate cross-language generation | 4AB | RET-02 | M07 answered or cleanly refused | M07 |
| RET-03 | P2 | Off-topic chunks on long sources | Wrong timestamps cited | Measure after RET-01/02; decide on re-ranking | Joint | RET-01, RET-02 | Topicality on D06–D10 agreed and met | D06 |
| ING-02 | P2 | Scanned PDFs unsupported; misleading message | The student does not know why the upload failed | OCR or a specific message (product decision) | SI (+4C) | Product decision | Fixtures ingest, or a specific message is shown | F05, M27 |
| ING-04 | P2 | Track preference (translations) | The student may get answers from a machine translation without knowing | Agree a track policy; show the track used | SI (+4C) | — | Policy documented; track visible | M23 (B08, B09) |
| 4C-01 | P3 | UI language/RTL attributes | Possible RTL alignment issues | Browser check | 4C | — | Urdu/Hindi render correctly | — |

---

## Section E — Team 4AB action checklist

Items owned by shared integration or Team 4C are included where Team 4AB must take part or will be affected. The full list is in the register.

### E.1 Confirmed defects

| ☐ | ID | Title | Pri. | Owner | Required action | Acceptance criteria | Re-run cases |
|---|---|---|---|---|---|---|---|
| ☐ | GEN-02 | False statements with citations | P0 | Joint | Join the joint review; propose and evaluate prompt guidance against substituting related facts | 0 false statements with citations; unsupported → refused | D06, D11, M04, M10, M14, M15, M22 |
| ☐ | GEN-01 | Hindi caption copying | P1 | 4AB | Evaluate an explanation/paraphrase instruction; assess model fitness for Hindi ASR input | Key facts in the student's words; lower verbatim share | D06–D10, C12 |
| ☐ | GEN-03 | Answer language | P1 | 4AB | Evaluate an answer-language rule, **together with** VAL-05 | Question language in 6 cases | D12, D14, M19, M22, M23, M25, C13 |
| ☐ | GEN-04 | Follow-up repetition | P1 | 4AB | Evaluate "add new information or say none"; ≥3 repetitions | No verbatim repeats | C01–C04, C11, C14 + C06, C07, C09, C10 |
| ☐ | RET-01 | BM25 Indic tokenisation | P1 | 4AB | Unicode-aware tokeniser | Offline test passes; supporting segment retrieved | D06, D07, D10, C12 |
| ☐ | GEN-05 | Format/example requests | P2 | 4AB | Prompt guidance | C05 3 bullets; C03 example | C03, C05 |
| ☐ | GEN-06 | Unasked question answered | P2 | 4AB | Prompt guidance; agree a clarification path with integration | A09 refused; C08 clarifies | A09, C08 |
| ☐ | GEN-07 | Incomplete answers | P2 | 4AB | Prompt guidance (all parts; conflicts) | Key facts complete | A05, A11, B02, E03, E07, M06 |
| ☐ | VAL-02, VAL-03, VAL-01, VAL-05, FU-01, ING-01, ING-03, ING-02 | Shared integration items | P0–P2 | SI | Team 4AB to review the proposed changes, because they decide which Team 4AB answers students see | As in the register | As in the register |

### E.2 Likely causes requiring investigation

| ☐ | ID | Title | Pri. | Owner | Required action | Acceptance criteria | Re-run cases |
|---|---|---|---|---|---|---|---|
| ☐ | RET-02 | Embedding model limits | P1 | Joint | Evaluate options incl. the existing Qwen3 path; report quality, latency, memory | Supporting chunk retrieved; English ranks kept | D07, D10, M21, D12, M20, M24, M25 |
| ☐ | VAL-04 | Lexical support design | P1 | Joint | Agree a claim/relevance-level approach | D06, D11, M04 withheld; no passing case lost | D06, D11, M04 + all |
| ☐ | RET-03 | Ranking on long sources | P2 | Joint | Measure after RET-01/02; consider LAYA re-ranking | Agreed topicality | D06–D10 |
| ☐ | GEN-08 | Degenerate output | P2 | 4AB | Investigate cross-language stability | M07 answered or cleanly refused | M07 |

### E.3 Improvement suggestions

| ☐ | ID | Title | Pri. | Owner | Required action | Acceptance criteria | Re-run cases |
|---|---|---|---|---|---|---|---|
| ☐ | ING-04 | YouTube track policy | P2 | SI | Agree the policy with Team 4AB and Team 4C | Documented; track visible | M23, B08, B09 |

### E.4 Optional future enhancements

| ☐ | ID | Title | Pri. | Owner | Required action | Acceptance criteria | Re-run cases |
|---|---|---|---|---|---|---|---|
| ☐ | 4C-01 | RTL/Indic UI attributes | P3 | 4C | Browser check | Correct rendering | — |
| ☐ | — | Extend the benchmark | — | 4C + 4AB | Add approved real course PDFs (incl. Word/Google Docs Hindi/Marathi), Bengali/Spanish caption videos, follow-ups in every tested language | Agreed dataset v2 | — |

---

## Section F — Acceptance and regression requirements

1. **Baseline:**
   - The 93-case benchmark run `baseline-run1` is the reference.
   - Re-run it with the same command and settings (`tests/ai_quality/README.md`) and compare per case, not only in aggregate.
   - Use `--rescore` to apply the same scoring to new runs.
2. **Affected cases:**
   - Re-run every case listed for the changed item (Section E).
   - Use **at least 3 repetitions**. The two baseline repetitions were identical, but an earlier run observed a flip with identical inputs.
3. **Regressions:**
   - Run all 93 cases after any change to prompts, models, retrieval, the decline/support checks or ingestion.
   - Every case that passes today must still pass, or the change must be justified case by case.
4. **Preserve citation validity:**
   - It must stay **100%**: no invalid page, timestamp, label or out-of-scope document.
   - The guard suite must stay 10/10.
5. **Preserve grounding:**
   - All 22 refusal cases are evaluated; none may start answering without support, and no refusal may carry citations.
   - The 140 decline regression tests and the full backend suite (713 passed today) must pass.
6. **Language coverage:**
   - Re-run the D (Hindi) and M (multilingual) categories.
   - Report results per language and per channel (chat, PDF, YouTube), as in the matrix.
7. **Follow-ups:** re-run all C cases (14) and report verbatim-repeat counts.
8. **Absent information:** report every refusal case separately (expected refusal → refused with 0 citations).
9. **Model or embedding changes:**
   - Report latency (median and p90; baseline 6.6 s / 10.8 s per answer), memory/GPU use and any context-window changes alongside quality.
   - Report model digests (`environment.json` records them).
10. **Thresholds:**
    - No arbitrary pass-rate target is set here.
    - The teams should agree thresholds per category from this baseline and the product requirements.
    - Example decisions: the acceptable verbatim share for caption answers, and the minimum topicality for long lectures.
11. **Human review:**
    - Before sign-off, a Team 4C and a Team 4AB reviewer should confirm the manual verdicts.
    - Start with the disputed cases: B03 and D13 (automatic PARTIAL, manual PASS), A09 (relevance vs fabrication), M02 (language detection on corrupted text), E07.

---

## Section G — Important limitations

1. **The manual review was an AI-assisted manual evaluation performed by the evaluating AI agent, not by an independent human reviewer.**
   - All 47 non-passing verdicts, stages and notes in `human_review.json` need confirmation by Team 4C and Team 4AB.
   - The automatic checks are deterministic and use no LLM judge.
2. **YouTube transcript requests were blocked** (`IpBlocked`) during preparation.
   - The run replayed captions captured earlier the same evening by the production fetcher.
   - Only the network call was replaced. Track choice, language code, chunking, timestamps, embedding, retrieval and generation were production code.
   - Live ingestion of the same videos was observed before the block.
3. **The second PDF-producer comparison was not completed.** Word automation hung on a hidden prompt. Indic extraction results are for Chromium-produced PDFs (pdf.js agrees with pypdf on them). Other producers may behave differently.
4. **An earlier Hindi lecture result did not reproduce:**
   - Task 9 refused "भारत की राजधानी क्या है?" (capital of India);
   - in this benchmark the same question (D11) was answered with a caption fragment and a citation;
   - the code was unchanged between the runs.
5. **The scorer was corrected after the first run**, and the results were re-scored from the saved answers and traces:
   - a fact-recall-of-zero bug;
   - number-only answers' language;
   - the order of extraction blame.
   The raw answers are unchanged, and the first scoring is kept (`*.prev-scoring.json`).
6. **Repeatability is not guaranteed:**
   - Identical answers in two repetitions in one sequential process do not guarantee deterministic production behaviour under concurrent load.
   - Not tested: concurrent load, the persistent storage mode, the Qwen3 embedding configuration, and the browser UI for these cases.
7. **Small samples:** per language (Bengali 4, Tamil 4, Gujarati 1, Urdu 1 cases). The PDFs are synthetic (fictional facts, to isolate grounding), and the key-fact patterns can be too strict (B03, D13) or too loose.

---

## Appendix — Count reconciliation

| Figure | Value | Source |
|---|---|---|
| Benchmark cases / case runs | 93 / 186 (2 repetitions) | `summary.json` |
| Manual verdicts | 46 PASS · 17 PARTIAL · 30 FAIL | `human_review.json` + `results.json` |
| Non-passing cases mapped | 47 (every one has ≥1 issue ID) | `TEAM4AB_BENCHMARK_CASE_MAPPING.md` |
| Overlapping owner involvement | Team 4AB 34 · Shared integration 26 · Infrastructure 4 | `human_review.json` |
| Issues | 22 = 16 confirmed + 4 investigation + 1 improvement + 1 optional | `TEAM4AB_DEFECT_REGISTER.md` |
| Primary owners | 4AB 8 · SI 9 · Joint 4 · 4C 1 | Register |
| Priorities | P0 3 · P1 11 · P2 7 · P3 1 | Register |
| False/unsupported answers with citations | 7 (D06, D11, M04, M10, M14, M15, M22) | Case mapping, GEN-02 |
| Follow-ups passing | 4 of 14 (C06, C07, C09, C10); 6 verbatim repeats | Case mapping |
| Hindi lecture grounded questions passing | 0 of 6 (D06–D10, C12) | Case mapping |
| English PDF + YouTube passing | 17 of 22 | Section A |
| Multi-document | 6 PASS, 2 PARTIAL of 8 | Section A |
| Citation validity / topicality | 100% / 95% | `summary.json` |
| Streaming | 16/16 consistent | `summary.json` |
| Ground truth found in sources | 63 / 63 | `ground_truth_validation.json` |
