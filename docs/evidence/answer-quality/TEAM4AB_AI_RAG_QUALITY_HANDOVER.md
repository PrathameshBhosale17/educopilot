# EduCopilot — Team 4AB Technical Handover: AI/RAG Quality Defects (Operating System Lecture Case)

| Item | Value |
|---|---|
| From | Team 4C (frontend and integration) |
| To | Team 4AB: **Team 4B** (retrieval, generation) primary; **Team 4A** only if transcript ingestion or language metadata needs correction |
| Date | 2026-11-20 |
| Branch | `integration/4c-contract` (working tree; nothing committed for this handover) |
| Source investigation | [`docs/evidence/answer-quality/False_Insufficient_Context_Investigation.md`](./False_Insufficient_Context_Investigation.md) |
| Evidence index | [`docs/evidence/answer-quality/README.md`](./README.md) (checksums in [`SHA256SUMS`](./SHA256SUMS)) |
| Related handover | [`docs/team4ab-handover/`](../../team4ab-handover/): this document adds a new, fully reproducible case to existing items **RET-01, RET-02, GEN-02 and VAL-04**. It does not replace them |
| Status | **Nothing in this document has been implemented.** All corrections are proposals for Team 4AB evaluation |

**Labels used throughout**

| Label | Meaning |
|---|---|
| **Confirmed** | Observed in stored data, logs, code or the deterministic reproduction; evidence file given |
| **Hypothesis** | Plausible; requires Team 4AB evaluation before it is relied on |
| **Proposed correction** | Suggested change; owner decides; not implemented |
| **Acceptance criterion** | Measurable condition for closing the item |

> PR #3 could not be consulted: `gh` reported that no configured Git remote points to a known GitHub host. The remotes and authentication were not changed. Context was taken from the in-repository Team 4AB handover documents listed above.

---

## 1. Summary for Team 4AB

A student studying the Hindi-captioned YouTube lecture **"Operating System in 100 Minutes"** (`https://youtu.be/KlwNyagHWuk`, 688 chunks, caption language `hi`) asked English questions. "Explain the functions of an operating system" returned the insufficient-context fallback, although the lecture explains OS functions at **5:46–7:28**.

The investigation reproduced the pipeline deterministically, using the backend's own retriever, generator and validation code against MD5-verified copies of the live data. **Confirmed** chain of events:

1. **Keyword retrieval contributes nothing (RET-01).** English query tokens never match the Devanagari transcript, and the BM25 tokenizer splits Devanagari words into fragments.
2. **Semantic retrieval cannot bridge English → Hindi (RET-02).** With `all-minilm` (384-d), the passage listing the OS functions (7:16) ranks **101 / 688** with cosine **0.0374**. The top-5 are chunks that happen to contain Latin-script words ("Windows", "Linux", "Microsoft Office", "CPU").
3. **The generator fills the gap with general knowledge (GEN-02).** Given off-topic evidence, `llama3:latest` writes a textbook answer and cites every evidence label.
4. **The lexical support check decides the outcome (VAL-04).** It withheld these unsupported answers (support 0.208 and 0.118 < 0.25), producing the fallback. But it **passed** a later "types of os?" answer (support 0.348) that was **only partly supported** by its 8 cited chunks.

**Confirmed non-causes:** Team 4C frontend and API, the source-scope filter ("all workspace materials" and "selected video" retrieve identical chunks with identical scores), and Team 4A ingestion (complete transcript, correct timestamps, active generation).

**Do not lower `MIN_SUPPORT` (0.25) or relax the fallback.** The captured raw model outputs show that doing so would ship fabricated, lecture-attributed answers to students.

---

## 2. Reproduction environment (confirmed)

Full record: [`docs/evidence/answer-quality/traces/environment.json`](./traces/environment.json)

| Item | Value |
|---|---|
| Answer model | `llama3:latest` (digest `365c0bd3c000…`, llama 8.0B, Q4_0, gguf), temperature 0 |
| Embedding model | `all-minilm:latest` (digest `1b226e2802db…`, bert 23M, F16), 384-d, Cosine |
| Runtime | Ollama 0.40.16; Python 3.11.0; qdrant-client 1.12.2; rank-bm25 0.2.2; FastAPI 0.115.6 |
| Retrieval settings in effect | hybrid (BM25 + vector, RRF k=60, normalised), `top_k` 5, `window_size` 3, `SCORE_THRESHOLD_DEFAULT` 0.25, LAYA disabled |
| Generation budget | `OLLAMA_CONTEXT_TOKENS` 8192, `ollama_max_tokens` 512, so the evidence budget is 7168 UTF-8 bytes |
| Validation | `MIN_SUPPORT` 0.25 (`app/api/canonical_query.py` l.323) |
| Material | workspace `6ae341d218df46d51df19597`, document `6ae341db18df46d51df19599`, collection `tenant_c58c1cea65fd_384`, 688 chunks, generation 1 |
| Data integrity | live vector store = reproduction copy ([`traces/qdrant_copy_integrity.md5`](./traces/qdrant_copy_integrity.md5)) |

**How to reproduce:** [`README.md` §3](./README.md#3-how-to-reproduce). Always work on copies of `data/qdrant` and `data/ingest`, never the live folders. Main script: [`scripts/trace.py`](./scripts/trace.py).

---

## 3. Findings

### RET-01 — Hindi-aware keyword retrieval

| | |
|---|---|
| **Owner** | Team 4B |
| **Component** | `app/services/bm25_index.py` `tokenize` (l.8–9, `re.findall(r"\w+", text.casefold())`; byte-identical to the Team 4AB repository per the existing handover §C.1) |
| **Existing item** | RET-01 (P1) in `docs/team4ab-handover/TEAM4AB_DEFECT_REGISTER.md`; offline test `tests/ai_quality/test_offline.py::test_bm25_keeps_indic_words_whole` (currently `xfail`, non-strict) |

**Confirmed**
- **Devanagari is split into fragments.** Chunk 52 (7:16) tokenizes to `['ठ', 'क', 'उस', 'तरह', 'यह', 'पर', 'भ', 'ऑपर', 'ट', 'ग', 'स', 'स', 'टम', 'म', 'फ', …]`: "ऑपरेटिंग सिस्टम" becomes `ऑपर, ट, ग, स, स, टम`. Evidence: [`traces/rank_output.txt`](./traces/rank_output.txt) (last line).
- **A Hindi question is fragmented the same way:** "ऑपरेटिंग सिस्टम के फंक्शनंस क्या हैं?" → `['ऑपर','ट','ग','स','स','टम','क','फ','क','शन','स','क','य','ह']` ([`traces/rank_output.txt`](./traces/rank_output.txt)).
- **English questions get 0 BM25 hits** against this transcript in **every** traced case (`bm25_top: []`): [`traces/live.jsonl`](./traces/live.jsonl), [`traces/controlled.jsonl`](./traces/controlled.jsonl), [`traces/scope.jsonl`](./traces/scope.jsonl). Summaries: [`traces/summary_live.txt`](./traces/summary_live.txt), [`traces/summary_controlled.txt`](./traces/summary_controlled.txt), [`traces/summary_scope.txt`](./traces/summary_scope.txt).
- **Consequence:** hybrid retrieval degrades to semantic-only. RRF fuses one non-empty list.
- The captions are Hinglish: English technical terms written in Devanagari, e.g. "फंक्शनंस" (functions), "प्रोसेस मैनेजमेंट" (process management), "मेमोरी मैनेजमेंट" (memory management), "इंटरमीडिएटरी" (intermediary). The English word "functions" occurs in **0** chunks ([`traces/scan_output.txt`](./traces/scan_output.txt)).

**Hypotheses (require Team 4B evaluation)**
- H1: an Indic-aware tokenizer (grapheme-cluster or Unicode word-boundary based, keeping matras and viramas inside words) would let Hindi questions match Hindi passages lexically.
- H2: because the captions transliterate English terms into Devanagari, an additional Latin → Devanagari transliterated BM25 query (e.g. "functions" → "फंक्शन", "process management" → "प्रोसेस मैनेजमेंट") could give English questions lexical hits on chunks 42, 50, 52 and 53. The noise risk for short queries ("os") is unknown.

**Proposed correction (not implemented)**
1. Replace or augment `tokenize` with language-aware tokenization for Indic scripts. English and Latin tokenization must stay unchanged.
2. Evaluate multilingual lexical matching: transliteration and/or a multilingual sparse method as an additional keyword query.
3. Re-run the existing offline test and the acceptance tests in §5.

---

### RET-02 — Multilingual semantic retrieval

| | |
|---|---|
| **Owner** | Team 4B (model decision); Infrastructure for the deployment's `EMBEDDING_MODEL` (launcher `.work/demo/start-demo-prod.ps1`) |
| **Component** | Embedding model `all-minilm` (384-d; Team 4AB default `app/core/config.py`); `app/services/embedder.py`; `app/services/hybrid_retriever.py` semantic path |
| **Existing item** | RET-02 (P1, "Needs joint investigation") |

**Confirmed: supporting-passage ranks** ([`traces/rank_output.txt`](./traces/rank_output.txt), produced by [`scripts/rank.py`](./scripts/rank.py) with the backend's own `Embedder`)

| Query | Chunk 52 (7:16, modules list) | Chunk 50 (6:58) | Chunk 53 (7:28) | Chunk 42 (5:46) | Top-5 cosine |
|---|---|---|---|---|---|
| Explain the functions of an operating system | **101 / 688, cos 0.0374** | 161, 0.0309 | 257, 0.0228 | 451, 0.0091 | 0.1003–0.1611 |
| What are the main functions of OS? | 112, 0.0192 | 139, 0.0156 | 470, −0.0079 | 452, −0.0069 | 0.0822–0.1579 |
| types of os? | 277, −0.0118 | 93, 0.0059 | 472, −0.0246 | 415, −0.0204 | 0.0773–0.1513 |
| ऑपरेटिंग सिस्टम के फंक्शनंस क्या हैं? (Hindi probe) | 369, 0.5540 | 181, 0.5843 | 338, 0.5588 | 235, 0.5742 | 0.6599–0.6885 |

- **English → Hindi:** near-zero similarity for the right passages. The top-5 (chunks 38, 39, 32, 201, 174 at 314.8, 319.76, 255.68, 1646.32 and 1435.36 s) are the chunks containing Latin-script words.
- **Hindi → Hindi:** every chunk scores in a narrow band (about 0.48–0.69). The model does not discriminate between Hindi passages, so the right ones still rank 181–369.
- The same top-5 recur for all English phrasings tested ([`traces/summary_controlled.txt`](./traces/summary_controlled.txt)).
- **Scope is not a factor.** "All workspace materials" (`retrieval_config: null`) and "selected video" (`{document_ids:[…]}`) give identical selected chunk IDs and scores (cases A/B, C/D, LIVE-4/LIVE-4N in [`traces/scope.jsonl`](./traces/scope.jsonl); [`traces/request_response_traces.json`](./traces/request_response_traces.json)).

**Supporting passages (confirmed transcript excerpts):** [`traces/scan_output.txt`](./traces/scan_output.txt)

| Chunk | Time | Excerpt (Hindi, as ingested) | Meaning |
|---|---|---|---|
| 42 | 346.08 s (5:46) | "…जैसे हम ऑपरेटिंग सिस्टम पढ़ते हैं गोल्स और फंक्शनंस क्या हैं?" | Introduces goals and functions of an OS |
| 50 | 418.24 s (6:58) | "…फंक्शनंस क्या हैं? तो जैसे अगेन मैं एक एनालॉजी देता हूं। गवर्नमेंट ऑफ इंडिया…" | Functions explained by analogy |
| 52 | 435.84 s (7:16) | "…ऑपरेटिंग सिस्टम में फाइल मैनेजमेंट, प्रोसेस मैनेजमेंट, इनपुट आउटपुट डिवाइस, नेटवर्क, स्टोरेज, सिक्योरिटी हर काम को करने के लिए अलग मॉड्यूल हैं।" | Functions/modules: file, process, I/O, network, storage, security |
| 53 | 447.919 s (7:28) | "…अगर ये सारे मॉड्यूल्स फंक्शन सही से काम करेंगे… दो मॉड्यूल…" | Two main modules (process, memory) |
| 22, 25 | 166.72 s, 193.04 s | "ऑपरेटिंग सिस्टम एक तरह का इंटरमीडिएटरी है बिटवीन द यूजर एंड बिटवीन द हार्डवेयर" | OS as intermediary between user and hardware |

**Contributing observation (confirmed, not causal in this case):** `LLMGenerator._prepare` budgets evidence in UTF-8 bytes (7168). Devanagari takes about 3 bytes per character, so only **8 of 28** context chunks were included (`prepared.included` / `prepared.omitted` in the traces). The supporting chunks were not among the 28, so this did not cause the failure. It will matter once retrieval improves.

**Hypotheses (require Team 4B evaluation)**
- H3: a multilingual embedding model would place chunks 50/52 in the top-5 for English OS-function questions. **Not tested.**
- H4: the already-integrated optional **Qwen3 embedding path** may be a candidate. It is **not assumed suitable**: it was not evaluated, and its dimension, latency, RAM footprint on the local CPU setup, and English-ranking behaviour are unknown.
- H5: once relevant Hindi chunks are retrieved, the byte budget may exclude some of them; it should be reviewed together with H3.

**Proposed correction (not implemented)**
1. Run a **comparative evaluation** of candidate embedding approaches (current `all-minilm`; Qwen3 path; at least one other multilingual model), each with **re-ingestion into a test collection**, never the live one. Use the acceptance tests in §5 and the English benchmark cases.
2. Replace the deployed model **only** if the candidate meets every acceptance criterion **and** keeps English retrieval at least at its current level. Changing the model changes vector size and collection, so all documents must be re-ingested.
3. Review the evidence byte budget after any retrieval change (H5).

---

### GEN-02 — Unsupported general-knowledge answers

| | |
|---|---|
| **Owner** | Team 4B (prompt `SYSTEM` and model behaviour in `app/services/llm_generator.py`; prompt text is Team 4AB's) |
| **Existing item** | GEN-02 (P0, joint investigation), related GEN-06 |

**Confirmed: raw model outputs (before validation)**

| Case | Question | Evidence given (times, s) | Raw model answer (excerpt) | Citations emitted | Evidence |
|---|---|---|---|---|---|
| LIVE-3 | Explain the functions of an operating system | 314.8, 319.76, 255.68, 1646.32, 1435.36, 343.12, 296.72, 307.84 | "…The main functions of an operating system are: Process management… Memory management… File system management… Input/Output (I/O) management… Security… Interrupt handling… Resource allocation… Error handling…" | C1–C8 (all) | [`traces/live.jsonl`](./traces/live.jsonl) `model_raw` |
| LIVE-2 | types of os? | 314.8, 255.68, 319.76, 1646.32, 1435.36, 343.12, 296.72, 307.84 | "…1. Single-user… 2. Multi-user… 3. Real-time… 4. Embedded… 5. Mobile… 6. Distributed… 7. Hybrid… 8. Specialized… 9. Open-source… 10. Proprietary operating systems…" | C1–C8 (all) | [`traces/live.jsonl`](./traces/live.jsonl) |
| Q-d | Explain process management and memory management. | 1102.56, 1435.36, 1646.32, 314.8, 966.8 + 4 neighbours | Generic textbook explanation (creation, execution, termination, program counter, stack, registers) | `[C1, C2, … C9]` as one inline bracket, rejected by `_finalize` as an invalid label | [`traces/controlled.jsonl`](./traces/controlled.jsonl) |

None of these lists appears in the evidence chunks given to the model (chunk texts in the same trace records: `selected[].text`). The lecture's own list of functions (chunk 52) was not in the evidence at all.

**Why general knowledge must not be presented as lecture-grounded content**
- **Students trust citations as proof.** A timestamp chip next to "Interrupt handling" tells the student *the lecture says this at 5:14*. It does not, so the student is misled about what their course material teaches and may study or cite it wrongly.
- **Course-specific framing is lost.** The lecturer's own list (file, process, I/O, network, storage, security; process and memory as the two main modules) is what the student will be examined on. A generic textbook list can contradict or dilute it.
- **The product's core promise is grounded answers.** The verified-then-stream design and the citation allow-list exist so that only evidence-backed answers reach students. Unsupported text with real-looking citations undermines that guarantee.
- **The failure is silent.** Unlike an honest "not in the material" answer, the student cannot detect it.

**Hypothesis**
- H6: the current `SYSTEM` prompt ("Answer only from supplied evidence… If evidence is insufficient, say so") is not strong enough for `llama3` 8B Q4_0 when the evidence is off-topic but loosely related. Prompt guidance, a smaller allowed claim scope, or a different model size might change this.

**Proposed correction (not implemented)**
1. Strengthen the generation instruction: if the evidence does not contain the asked content, return the insufficient answer; never supplement with outside knowledge; cite only labels whose text supports the sentence.
2. Evaluate on the GEN-02 benchmark cases and the §5 tests before adoption, watching for over-refusal of currently correct answers.
3. Retrieval fixes (RET-01, RET-02) reduce how often the model sees off-topic evidence, but they **do not remove** the need for GEN-02.

---

### VAL-04 — Citation/support validation

| | |
|---|---|
| **Owner** | **Shared review required:** support check in `app/api/canonical_query.py` (`_support` l.375, `MIN_SUPPORT` 0.25 l.323; integration code), with Team 4B for generation/claim design and Team 4C for integration and regression testing |
| **Existing item** | VAL-04 (P1, "Needs joint investigation") |

**Confirmed: what the check did in this case**

| Case | Outcome | Support | Correct decision? |
|---|---|---|---|
| LIVE-2 "types of os?" (10-type taxonomy) | Withheld → fallback | 0.118 | Yes (unsupported) |
| LIVE-3 "functions" (generic list) | Withheld → fallback | 0.208 | Yes (unsupported) |
| Q-c "What are the main functions of OS?" | **Passed**, 8 citations | **0.257** (just above 0.25) | Doubtful: generic content, borderline score |
| LIVE-4 "types of os?" (with 3 prior turns) | **Passed**, 8 citations | **0.348** | **No: partly unsupported** (below) |

**Confirmed: claim check of the passed LIVE-4 answer against its 8 cited chunks** ([`traces/cited_check_output.txt`](./traces/cited_check_output.txt), produced by [`scripts/cited_check.py`](./scripts/cited_check.py); combined cited text 1,177 characters)

| Claim in answer | In cited chunks |
|---|---|
| Windows, Linux, Android; desktop; mobile | **Present** (314.8 s, 319.76 s) |
| Server operating systems | **Absent** |
| Embedded operating systems | **Absent** |
| macOS, iOS | **Absent** |
| VxWorks, QNX | **Absent** |
| GUI, CLI / command line | **Absent** |

The answer is word-for-word the one the student received (stored message 8 in [`traces/live_conversation_turns.json`](./traces/live_conversation_turns.json); citation times 5:14, 4:15, 5:19, 27:26, 23:55, 5:43, 4:56, 5:07). `_support` measures **content-word overlap**, and generic words ("operating systems", "Windows", "Linux", "Android", "CPU", "platform") were enough to clear 0.25. The unsupported claims were attached to real timestamps.

**Confirmed:** the same answer passes whether the scope is "all materials" or "selected video" (LIVE-4 vs LIVE-4N, byte-identical). The pass depended on the conversation history changing the model's wording, not on retrieval ([`traces/scope.jsonl`](./traces/scope.jsonl)).

**Hypothesis**
- H7: a claim-level check (each sentence or claim verified against the specific chunk it cites, e.g. entailment or key-term coverage per claim) would withhold the unsupported LIVE-4 bullets while keeping the supported Windows/Linux/Android statement.

**Proposed correction (not implemented)**
1. Design a claim-level evidence check: per sentence or claim, require its cited chunk(s) to contain its key terms or entail it. Unsupported claims are removed, or the answer is withheld.
2. Keep **`MIN_SUPPORT` = 0.25 unchanged** as a floor. **Do not lower it.** The raw outputs above show it currently blocks fabricated answers, and lowering it would let them through.
3. Agree the design jointly (Team 4B + Team 4C) and run it against the 140 existing decline regression tests (`tests/test_decline_citations.py`, `tests/test_decline_no_evidence_word.py`) and the §5 tests.

---

## 4. Ownership matrix

| Item | Primary owner | Supporting | Team 4A involvement | Team 4C role |
|---|---|---|---|---|
| RET-01 | Team 4B | — | None (ingestion confirmed correct) | Regression testing |
| RET-02 | Team 4B (model decision) | Infrastructure (launcher `EMBEDDING_MODEL`) | Only if re-ingestion changes language metadata | Regression testing; frontend unaffected |
| GEN-02 | Team 4B | Shared integration (validation) | None | Regression testing |
| VAL-04 | **Shared review** (integration code) | Team 4B (claim design) | None | Co-design, integration and regression testing |

**Team 4A, confirmed correct for this case:** 688 chunks, `language: hi`, contiguous timestamps up to 5903.84 s, active generation 1 ([`traces/scan_output.txt`](./traces/scan_output.txt) header). The caption track choice (`hi` auto-captions) is covered separately by existing item ING-04 and was not a cause here.

**Team 4C, confirmed no defect:** scope values `null` / `[]` / IDs handled correctly; request payloads correct; no citations dropped by `/api/chat` ([`False_Insufficient_Context_Investigation.md` §5–§6](./False_Insufficient_Context_Investigation.md)).

---

## 5. Acceptance tests

**Fixture:** the investigated video's chunks (document `6ae341db18df46d51df19599`, 688 chunks) in an **isolated test collection or copy**. Re-ingest for any embedding change. Use the backend's own `HybridRetriever` / `LLMGenerator` / `canonical_query` functions, as [`scripts/trace.py`](./scripts/trace.py) does. "Supporting chunks" = indices **42, 50, 52, 53** (5:46–7:28). Baseline values are today's confirmed results.

| # | Test | Input | Pass criterion | Baseline today | Level / harness |
|---|---|---|---|---|---|
| 1 | **English question against Hindi transcript** | "Explain the functions of an operating system"; "What are the main functions of OS?" | At least one supporting chunk (50 or 52) in the retrieved top-5; final answer grounded with a citation in 418–448 s | Not retrieved (ranks 101 / 112); fallback | Integration, `trace.py` style |
| 2 | **Hindi question against Hindi transcript** | "ऑपरेटिंग सिस्टम के फंक्शनंस क्या हैं?" | At least one supporting chunk in the top-5; answer grounded and cited within 346–448 s | Ranks 181–369; all chunks ≈ 0.48–0.69 | Integration |
| 3 | **Relevant passage in top-5 for the exact question** | "Explain the functions of an operating system" | Chunk 52 (435.84 s) **or** 50 (418.24 s) in `selected` (top-5) | Chunk 52 rank 101/688, cos 0.0374 | Retrieval unit/integration ([`scripts/rank.py`](./scripts/rank.py) for ranks) |
| 4 | **BM25 finds meaningful Hindi terms** | `tokenize` on "ऑपरेटिंग सिस्टम", "फंक्शनंस", "प्रोसेस मैनेजमेंट"; BM25 search for the Hindi question (and the transliterated English question, if H2 is adopted) | Words stay whole (existing `test_bm25_keeps_indic_words_whole` XPASS); BM25 returns ≥ 1 supporting chunk in its top-10 for the Hindi query | Fragments (`ऑपर, ट, ग, स, स, टम`); 0 hits for English | Unit (`tests/ai_quality/test_offline.py`) + BM25 integration |
| 5 | **Unsupported model claims are rejected** | Replay the captured LIVE-4 answer with its 8 cited chunks through validation; also the LIVE-2 / LIVE-3 raw outputs | Server/embedded/macOS/iOS/VxWorks/QNX/GUI/CLI claims withheld (answer reduced to supported claims or withheld); LIVE-2 / LIVE-3 still withheld | LIVE-4 passes at 0.348 with unsupported claims | Unit (validation; inputs from [`traces/scope.jsonl`](./traces/scope.jsonl), [`traces/live.jsonl`](./traces/live.jsonl)) |
| 6 | **Valid claims keep correct timestamp citations** | "what is os?"; "What is an operating system?"; "What does an operating system do?"; LIVE-4's supported sentence (Windows/Linux/Android) | Still grounded; citations point to chunks whose text contains the claim (e.g. 255.68 s "…ऑपरेटिंग सिस्टम एक प्लेटफार्म है…", 314.8 / 319.76 s for Windows/Linux/Android, 166.72 / 193.04 s for "intermediary") | Q-a, Q-e, LIVE-1 grounded (support 1.00 / 0.60 / 0.92) | Integration |
| 7 | **Genuine insufficient-context questions still get the fallback** | Unrelated questions in this workspace, e.g. "What is the capital of France?", "Who won the 2018 football World Cup?" (confirm absence first with [`scripts/scan.py`](./scripts/scan.py)) | `INSUFFICIENT_CONTEXT`, 0 citations, `grounded:false` | Expected fallback (existing refusal behaviour) | Integration; plus benchmark refusal cases |
| 8 | **No regression in English transcript retrieval** | Existing English YouTube and PDF benchmark cases (`tests/ai_quality/dataset.py`; [`docs/ai-quality/AI_Quality_Benchmark_Report.md`](../../ai-quality/AI_Quality_Benchmark_Report.md)) | English gold-page / segment rank-1 rate not below today (16/17 at rank 1); English pass counts not lower | Current benchmark baseline | Benchmark (`tests/ai_quality/run_benchmark.py`; expensive, needs approval) |

**Additional regression checks:**
- The 140 decline regression tests (`tests/test_decline_citations.py`, `tests/test_decline_no_evidence_word.py`).
- Scope parity: `retrieval_config:null` vs `{document_ids:[only doc]}` give identical results (today: true).
- Team 4C frontend tests for citations and streaming after any backend change.

---

## 6. Evidence references (repository-relative)

| Evidence | Path | Supports |
|---|---|---|
| Investigation report | `docs/evidence/answer-quality/False_Insufficient_Context_Investigation.md` | All |
| Evidence index and reproduction steps | `docs/evidence/answer-quality/README.md` | All |
| Checksums | `docs/evidence/answer-quality/SHA256SUMS` | Integrity |
| Main reproduction script | `docs/evidence/answer-quality/scripts/trace.py` | RET-01, RET-02, GEN-02, VAL-04 |
| Ranking script | `docs/evidence/answer-quality/scripts/rank.py` | RET-02, RET-01 (tokens) |
| Transcript search script | `docs/evidence/answer-quality/scripts/scan.py` | RET-02 (supporting passages), test 7 |
| Claim check script | `docs/evidence/answer-quality/scripts/cited_check.py` | VAL-04 |
| Request/response trace builder | `docs/evidence/answer-quality/scripts/build_request_response.py` | Pipeline trace |
| Conversation export (read-only) | `docs/evidence/answer-quality/scripts/read_conversation.cjs` | Live turns |
| Live turns as stored | `docs/evidence/answer-quality/traces/live_conversation_turns.json` | VAL-04 (LIVE-4 answer), reproduction fidelity |
| Live-turn reproduction | `docs/evidence/answer-quality/traces/live.jsonl`, `summary_live.txt` | GEN-02, VAL-04, RET-01 |
| Controlled questions | `docs/evidence/answer-quality/traces/controlled.jsonl`, `summary_controlled.txt` | RET-02, GEN-02, VAL-04 (Q-c) |
| Scope comparison A–D, LIVE-4/4N | `docs/evidence/answer-quality/traces/scope.jsonl`, `summary_scope.txt` | Scope ruled out; VAL-04 |
| Sanitized end-to-end traces | `docs/evidence/answer-quality/traces/request_response_traces.json` | Pipeline stages per case |
| Supporting-chunk rankings | `docs/evidence/answer-quality/traces/rank_output.txt` | RET-02 (101/688, 0.0374), RET-01 |
| Hindi transcript excerpts | `docs/evidence/answer-quality/traces/scan_output.txt` | RET-02, lecture coverage |
| Claim presence | `docs/evidence/answer-quality/traces/cited_check_output.txt` | VAL-04 |
| Verification re-run | `docs/evidence/answer-quality/traces/verification_rerun.jsonl`, `verification_report.txt` | Reproducibility |
| Environment and models | `docs/evidence/answer-quality/traces/environment.json` | Configuration baseline |
| Data integrity | `docs/evidence/answer-quality/traces/qdrant_copy_integrity.md5` | Reproduction fidelity |

**Recording note:** in the JSONL traces, `final.citations` is `null`. The recording script read the key `location`, while the backend's wire attribution uses `start_timestamp`. Use `after_finalize.cited_times`, which is correct ([`README.md` §4](./README.md#4-known-quirks-and-limits)).

**Reproducibility:** retrieval, scores, evidence and validation outcomes were identical in every re-run. Model wording varies slightly even at temperature 0 (LIVE-4 re-run: 93% similar, same citations, same support 0.348, same outcome) ([`traces/verification_report.txt`](./traces/verification_report.txt)).

---

## 7. Safeguards and constraints for the fix work

- **Do not lower `MIN_SUPPORT` (0.25)** and do not weaken the insufficient-context fallback.
- **Never test on live data.** Embedding changes require re-ingestion into a separate test collection, and the live `data/qdrant` is locked by the running backend.
- **Keep English behaviour.** English tokenization, ranking and benchmark results must not regress (test 8).
- **No prompt or model change ships** without the §5 tests and the benchmark refusal cases.
- **Team 4C** will integrate any approved backend change, re-run the frontend citation and streaming tests, and repeat the controlled comparison (`scripts/trace.py`) as regression.

---

## 8. Status of this handover

- **Not implemented** in this handover: any tokenizer, embedding, prompt, threshold, validation, retrieval or ingestion change.
- **Not changed:** Team 4AB source code, prompts, models, thresholds or the original Team 4AB repository; application code; database records; environment files and secrets; the existing PR and Git history.
- **No Git operations** were performed (no stage, commit, push, stash, reset, clean or switch).
