# EduCopilot — Multilingual Support Audit and Language Compatibility Matrix

| Item | Detail |
|---|---|
| Date | 19 November 2026 |
| Branch / HEAD | `integration/4c-contract` @ `23f955e` (nothing changed in the application) |
| Method | Code inspection of the complete path (Team 4C chat UI and API → `canonical_query` → hybrid retrieval → `llama3:latest` → citation checks; `ingest_v1` PDF and YouTube ingestion). Deterministic probes (PDF extraction, BM25 tokenisation, embedding ranking). **End-to-end tests** through the real backend: 27 multilingual cases plus the 14 Hindi cases of the AI quality benchmark, each with ground truth validated against its source |
| Evidence | `docs/evidence/ai-quality-benchmark/baseline-run1/` (`results.json`, `probes.json`, `sources.json`, `human_review.json`, `traces.jsonl`) |
| Companion | `docs/ai-quality/AI_Quality_Benchmark_Report.md` (case IDs below refer to it) |

## 1. Answer

**Verified end-to-end support, counted only where tested and passing:**

| | Verified supported | Partially supported | Not supported | Not tested |
|---|---|---|---|---|
| **Overall (all three channels)** | **1:** English | **3:** Hindi, Marathi (all three channels); Spanish (chat + PDF verified, YouTube not tested) | — | all other languages |
| **Chat** (ask + grounded answer in the same language) | **2:** English, Spanish | **6:** Hindi, Marathi, Bengali, Tamil, Gujarati, Urdu | — | others |
| **PDF** (text PDFs) | **2:** English, Spanish | **4:** Hindi, Marathi, Bengali, Tamil | **scanned PDFs in every language** | Gujarati, Urdu, others |
| **YouTube** | **1:** English (automatic and manual captions) | **2:** Hindi, Marathi (automatic captions) | **Tamil** (no usable captions for the videos tested) | Bengali, Spanish, others |

- **8 languages were tested.** Each of them has at least one verified working path for questions about material in the same language. Gujarati and Urdu were tested for chat only.
- **Fully verified across chat, PDF and YouTube: 1 (English).**
- **No supported-language count beyond this is claimed.** Languages not listed are **Not tested**, not supported. In particular this applies to Telugu, Kannada, Malayalam, Punjabi, Odia and the remaining Indian and foreign languages.

### Model-level capability vs product support

The models can read and write more languages than the product can serve. The product's limits come from the stages around the model, not from the model alone.

| Layer | Capability |
|---|---|
| `llama3:latest` (8B) | Meta's model card describes Llama 3 as intended for English use. Observed here: it wrote Hindi, Marathi, Bengali, Tamil and Spanish when the evidence was in that language, and understood Gujarati and Urdu questions. It also produced a degenerate output once (M07) and invented items in non-English cases |
| `all-minilm` (embeddings) | Trained on English (all-MiniLM-L6-v2). Measured: matches non-Latin text by **script**, not meaning. Cross-language similarity ≈ 0 |
| **End-to-end product** | Limited by PDF text extraction (Indic), the BM25 tokeniser (Indic), English-only embeddings (cross-language), the lexical support check (script coverage, cross-language) and YouTube caption availability |

## 2. How the product handles language (by inspection)

### 2.1 Chat

| Check | Finding | Where |
|---|---|---|
| Input restrictions | **None.** Any Unicode text is accepted. The only limit is 2,000 characters (backend `max_query_length`; empty or whitespace-only rejected) | `team4c/components/chat/ChatPanel.tsx`, `app/api/chat/route.ts`, `app/models/canonical.py` |
| Language rule for answers | **None.** `llm_generator.SYSTEM` says nothing about answer language. The refusal text is a fixed English sentence for every language | `app/services/llm_generator.py` (Team 4AB) |
| Follow-up detection | English and Hindi word lists only (no Marathi or other languages). The Devanagari pattern includes the danda "।", which breaks Hindi detection (benchmark §8.5) | `app/api/canonical_query.py` |
| Decline / support checks | Decline patterns: English and Hindi. The support check's word pattern covers **Latin and Devanagari only**. Bengali, Tamil, Gujarati, Urdu and number-only answers are not checked; cross-script answers are rejected | `canonical_query._DECLINE_RES`, `_WORD`, `_skeleton` |
| Scripts in the UI | `<html lang="en">`. The Inter font is loaded with the Latin subset only, so other scripts fall back to system fonts (rendering correctness was verified for Hindi in earlier browser tasks). There is no `dir="auto"`, so Urdu/Arabic text would be left-aligned (not tested in a browser here) | `team4c/app/layout.tsx` |

### 2.2 PDF

| Check | Finding |
|---|---|
| Extraction | `pypdf` text layer only (`ingest_v1.extract_pdf_pages`). **No OCR** on the Team 4C path. `rapidocr-onnxruntime` is installed but used only by the legacy slide-OCR route |
| Scanned PDFs | No text layer → job `no_text` → HTTP 422 `invalid_request`. The student sees **"This file's source could not be validated. Please check it and try again."** (`team4c/lib/ingestion.ts`), which does not say that scanned PDFs are unsupported |
| Page citations | Chunks never cross pages, so page numbers are exact in every language that extracts |

### 2.3 YouTube

| Check | Finding |
|---|---|
| Source of text | **Captions only** (`youtube-transcript-api`). No speech recognition on the Team 4C path. Local Whisper exists only for the legacy MP4 route; MP4 is refused on the Team 4C path |
| Track choice | 1. any `en*` track (manual, then auto-generated); 2. otherwise the video's own track (manual first, then auto). **Translation tracks are never requested** |
| Consequence | A video that has an English track (including YouTube's machine-translated `en-US`) is always ingested in English. The video's own language is used only when no English track exists |
| Language/quality check | **None.** Whatever track exists becomes "Ready" |
| Captions unavailable | `no_text` → "This YouTube video could not be processed. It may be private, unavailable, or have no captions…" (accurate) |
| Timestamps | Each chunk's start/end = its own caption segments; never interpolated |

## 3. Language compatibility matrix

**Status key:**
- ✅ **Verified supported**: tested, passed.
- ◐ **Partially supported**: tested, works with defects.
- ✗ **Not supported**: tested, does not work.
- — **Not tested**.

Case IDs are in brackets.

| Language | Chat input | Chat response | PDF text extraction | PDF retrieval | PDF citations | YouTube transcript ingestion | YouTube answer generation | Timestamp citations | Mixed-language | Overall | Known limitations |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **English** | ✅ | ✅ (A, E; follow-up repetition affects all languages) | ✅ exact (5/5 pages) | ✅ gold page rank 1 for 16/17 English questions | ✅ 100% valid, 100% topical (A, E) | ✅ auto [B01–B04] and manual [B05–B07] captions; translated `en-US` [B08, B09] | ✅ 9/10 pass, good paraphrase | ✅ all topical | ◐ Hindi/Urdu/Gujarati questions on English material are answered in English [D12, D14, M25] | **✅ Verified supported** | Follow-ups repeat; format instructions ignored; 2 refusal-validation defects (A10, F02) |
| **Hindi** | ✅ Devanagari and romanised [D13] | ◐ Hindi when the evidence is Hindi; **English when the evidence is English** [D12, D14, M22, M23]; an explicit "explain in Hindi" was produced but withheld [C13] | ◐ **corrupted:** word recall 0.69–0.72; facts lost in D01, D03, D04 | ◐ found in a small PDF [D01–D04]; BM25 shreds words; cross-language ≈ 0 (English question on Hindi PDF: rank 9/14) | ✅ page correct when answered | ✅ auto captions (1,479 segments) | ✗ 0/6 grounded questions pass on the lecture [D06–D10, C12]: caption copying, a false claim [D06] | ◐ valid, but often off-topic [D06 1/7; D07, D10 0] | ✅ romanised Hindi [D13]; ◐ code-mixed answered in English [D14] | **◐ Partially supported** | Extraction corruption; no answer-language rule; caption copying; unsupported question answered with a caption [D11]; follow-up detection broken by the danda [C12]; English question on Hindi PDF withheld [M20] |
| **Marathi** | ✅ | ◐ Marathi when the evidence is Marathi [M01, M03, M05]; follow-up "tell me more" repeats [C14] | ◐ **corrupted:** word recall 0.48–0.59; facts lost [M01, M03] | ◐ found in a single PDF | ✅ | ✅ auto captions (37 segments) | ◐ M05 pass, M06 partial; English question on a Marathi video → degenerate output, withheld [M07] | ✅ topical [M05, M06] | — | **◐ Partially supported** | Extraction corruption; unsupported question answered with the wrong fact [M04]; no Marathi follow-up vocabulary; language detector confuses corrupted Marathi with Hindi |
| **Bengali** | ✅ | ◐ Bengali short answers [M08, M09] | ◐ **corrupted:** word recall 0.40 (worst); founder lost [M08] | ◐ found in a single PDF; English question → correct answer **withheld** [M11] | ✅ | — (no Bengali-caption lecture found; the probed video's `bn` track is a mislabelled Hindi transcript and is not chosen) | — | — | — | **◐ Partially supported (chat, PDF); YouTube not tested** | Support check skipped for Bengali script: "annual income?" answered "১২০ টন" with a citation [M10] |
| **Tamil** | ✅ | ◐ Tamil short answers [M12; M13 number only] | ◐ **corrupted:** word recall 0.45 | ◐ found in a single PDF | ✅ | ✗ YouTube offers no Tamil captions for the 2 lectures probed (one has a `hi`-labelled noise track, one has `en` "foreign"). Ingested as "Ready" anyway | ✗ answers "about" the noise with 7 citations [M15] | ✗ | — | **◐ Partially supported (chat, PDF); YouTube ✗ Not supported** | Support check skipped for Tamil script and number-only answers: "revenue?" → "1998" [M14] |
| **Spanish** | ✅ | ✅ Spanish [M16, M17]; refusal correct [M18]. English question answered in Spanish [M19] | ✅ exact | ✅ | ✅ | — (a video with both English and Spanish tracks is always ingested in English) | — | — | ◐ English question → Spanish answer [M19] | **✅ Verified supported for chat and PDF; YouTube not tested** | Answer language follows the evidence |
| **Gujarati** | ✅ (question about an English PDF understood) [M24] | ◐ correct number-only answer ("1962"); whether it answers in Gujarati is not verified | — | ✗ cross-language rank 13/14 (still answered, small scope) | ✅ | — | — | — | — | **◐ Chat partially supported; PDF and YouTube not tested** | BM25 shreds Gujarati; support check skips Gujarati script |
| **Urdu** (Arabic script, RTL) | ✅ understood [M25] | ◐ answered in English | — | — | ✅ | — | — | — | — | **◐ Chat partially supported; PDF and YouTube not tested** | No `dir="auto"` in the UI (not tested in a browser) |
| Scanned PDF (any language) | n/a | n/a | ✗ `no_text` [F05, M27] | ✗ | ✗ | n/a | n/a | n/a | n/a | **✗ Not supported** | No OCR; misleading upload error |
| All other languages | — | — | — | — | — | — | — | — | — | **— Not tested** | Expect the Indic issues for other Indic scripts: BM25 splits any script whose vowel signs are not `\w` |

## 4. Testing evidence (end-to-end)

The seven required checks for each tested language. ✅ = done and passed; ◐ = done with defects; ✗ = done and failed; — = not possible.

| Language | 1. Ask in the language | 2. Document in the language | 3. YouTube in the language | 4. Grounding | 5. Citations / locations | 6. Follow-up | 7. Unsupported → refusal |
|---|---|---|---|---|---|---|---|
| English | ✅ A, B, E | ✅ 3 PDFs | ✅ 3 videos | ✅ | ✅ | ✗ repetition (C01–C04) | ◐ 11/14 (A09, C08, F02) |
| Hindi | ✅ D01–D14 | ◐ corrupted (D01–D04) | ◐ lecture (D06–D11) | ◐ / ✗ on lecture | ◐ | ✗ C11 repeat, C12 wrong | ◐ D05 ✅, D11 ✗ |
| Marathi | ✅ M01–M06 | ◐ corrupted (M01–M03) | ◐ M05 ✅, M06 ◐ | ◐ | ✅ | ✗ C14 repeat | ✗ M04 |
| Bengali | ✅ M08–M10 | ◐ corrupted (M08) | — no source | ◐ | ✅ | — not tested | ✗ M10 |
| Tamil | ✅ M12–M15 | ◐ corrupted | ✗ M15 (no usable captions) | ◐ | ✅ PDF | — not tested | ✗ M14, M15 |
| Spanish | ✅ M16–M18 | ✅ | — no source | ✅ | ✅ | — not tested | ✅ M18 |
| Gujarati | ◐ M24 (number only) | — | — | ✅ | ✅ | — | — |
| Urdu | ◐ M25 (English answer) | — | — | ✅ | ✅ | — | — |

Not tested, with reasons:
- **Follow-ups in Bengali, Tamil, Spanish, Gujarati and Urdu:** not in the dataset.
- **YouTube in Bengali and Spanish:** no suitable source. Videos that carry those tracks also carry English, which the product always prefers.
- **PDFs in Gujarati and Urdu:** not built.

These are recorded as **Not tested**, not as supported.

### Deterministic probes (`probes.json`)

**PDF extraction fidelity** (production extractor vs original text):

| Document | Language | Character similarity | Word recall |
|---|---|---|---|
| halvren (3 pages), korrin, brightwater | en | 1.00 | 1.00 |
| lunaria | es | 1.00 | 1.00 |
| tarangpur p1 / p2 | hi | 0.93 / 0.94 | 0.69 / 0.72 |
| velgaon p1 / p2 | mr | 0.87 / 0.88 | 0.59 / 0.48 |
| semmalai | ta | 0.91 | 0.45 |
| nilpur | bn | 0.85 | 0.40 |
| orvane_scan / himgiri_scan | en / hi | — | `no_text` |

Example (Hindi, p1):
- original: "समिति की स्थापना वर्ष 2014 में हुई थी। … श्रीमती विमला ठाकरान"
- extracted: "सिमित की ापना वष 2014 म हुई थी। … ीमती िवमला ठाकरान"

pdf.js produces the same output, so the cause is the PDF text layer.

**BM25 tokeniser** (`bm25_index.tokenize`):

| Language | Single-letter tokens |
|---|---|
| Hindi | 8 of 10 |
| Marathi | 8 of 11 |
| Bengali | 6 of 8 |
| Tamil | 6 of 7 |
| Gujarati | 5 of 7 |
| Urdu, Spanish, English | 0 (words kept whole) |

**Embedding rank of the gold page** (`all-minilm`, clean text, 14 pages):

| Question type | Gold page rank |
|---|---|
| English questions | 1 in 16/17 (A11: 3) |
| Same-script, single-document languages | 1–2 (script match) |
| Hindi question → English page (D12) | 13 |
| English → Bengali (M11) | 5 |
| English → Hindi (M20) | 9 |
| Gujarati → English (M24) | 13 |
| Urdu → English (M25) | 11 |

### YouTube tracks chosen by the production fetcher (`sources.json`)

| Video | Spoken language | Tracks offered | Ingested |
|---|---|---|---|
| J8n1d6vAQj8 | English | en (auto), hi (auto) | `en` |
| rb7TVW77ZCs | English | 31 manual incl. en, es, fr, ar…; en (auto) | `en` (manual) |
| bSrm9RXwBaI | Hindi | hi (auto) | `hi` |
| zC9fhDybx78 | Marathi | mr (auto) | `mr` |
| l39OwDdYfHo | Hindi | bn (auto, mislabelled), en-US (auto, translated), hi (auto) | **`en-US`** |
| 1Ii5fAysWuY | Tamil | hi (auto, unrelated words) | **`hi` noise** |
| 0XTVrhxBllM (probe only) | Tamil | en (auto: "foreign / thanks for watching") | not ingested in the benchmark |
| kBdIM6hNDAE | — | unavailable | `no_text` |

## 5. Root causes of partial or missing support

| # | Root cause | Languages affected | Owner | Evidence |
|---|---|---|---|---|
| MD-1 | PDF text layers of shaped Indic text extract with dropped conjuncts and misordered vowel signs; no Unicode repair, quality check or OCR fallback | hi, mr, bn, ta (any Indic script) | Shared integration (`ingest_v1`) | probes; D01–D04, M01–M03, M08; `test_indic_pdfs_extract_faithfully` (xfail) |
| MD-2 | BM25 tokeniser `\w+` splits words at combining marks | all Indic scripts | Team 4AB (`bm25_index.py`) | probes; `test_bm25_keeps_indic_words_whole` (xfail) |
| MD-3 | English-only embedding model in the documented launcher; the intended multilingual Qwen3 remote embedding is not configured | every cross-language question; long non-English sources | Infrastructure / product decision | embedding ranks; D07, D10, M21 |
| MD-4 | No answer-language rule in the prompt; the model answers in the evidence's language | all cross-language use | Team 4AB (`SYSTEM`) | D12, D14, M19, M22, M23, M25 |
| MD-5 | Support check: word pattern covers only Latin + Devanagari; number-only answers skipped; cross-script answers fail | bn, ta, gu, ur (bypassed); all cross-language (rejected) | Shared integration (`canonical_query`) | M10, M14 (bypass); C13, M11, M20 (valid answers rejected) |
| MD-6 | Follow-up and decline vocabularies cover English and Hindi only; the danda breaks Hindi follow-ups | mr, hi and others | Shared integration (`canonical_query`) | C12, C14 |
| MD-7 | Caption-only YouTube ingestion with English preference, no translation request, no language/quality check | ta (no captions); any video with an English track; noise tracks | Shared integration (`ingest_v1`) + external (YouTube ASR coverage) | M15, M23, `sources.json` |
| MD-8 | No OCR for scanned PDFs; the generic 422 message misleads | all | Shared integration + Team 4C (message) | F05, M27, `lib/ingestion.ts` |
| MD-9 | Llama 3 8B's non-English generation quality (copying, invented items, a degenerate output) | hi, mr, bn, ta | Model capability (Team 4AB, not to be replaced per the product decision) | D08–D11, M07, M22 |

## 6. Recommendations (not implemented; evaluate each with the benchmark first)

1. **Make PDF extraction trustworthy for Indic scripts** (MD-1, MD-8):
   - detect broken text layers (vowel signs at word start, a high orphan-mark rate) and route them, and scanned PDFs, to OCR with Indic language models, or fail with a specific code;
   - Team 4C maps that code to "This PDF is scanned or its text cannot be read".
2. **Unicode-aware tokenisation in BM25** (MD-2): keep combining marks within words. This is a small change in a Team 4AB file and needs their agreement.
3. **Script-complete support check** (MD-5):
   - cover all Unicode letters and marks;
   - check number-only answers against the cited chunk;
   - decide a rule for cross-language answers (e.g. numbers and named entities must match), so valid translations are not withheld.
4. **Answer-language instruction** (MD-4): "Answer in the language of the student's question" in the Team 4AB prompt, evaluated on D12, D14, M19–M25 and C13.
5. **Follow-up vocabulary** (MD-6): Marathi (and other target languages); strip punctuation before the stop-list lookup.
6. **YouTube** (MD-7):
   - validate that a track's script matches its language code and refuse noise;
   - optionally prefer the video's own track over a machine-translated `en-US`, or tell the student which track was used;
   - consider requesting a translation track only as an explicit option.
7. **Multilingual embeddings** (MD-3): evaluate the intended multilingual embedding model on this benchmark before any decision. This is a model change and needs product approval.
8. **Extend the evidence:**
   - Bengali/Spanish caption videos;
   - approved real student PDFs from Word and Google Docs in Hindi and Marathi;
   - Gujarati/Urdu documents;
   - follow-ups in every tested language;
   - a browser check of Urdu RTL rendering.

## 7. What was not changed

This audit made no application change:
- no frontend, backend, model, prompt, retrieval, citation or environment file;
- the hashes of all 11 pipeline files match the values recorded at the start of the run;
- the full backend suite passes (713 passed, 4 skipped, 8 xfailed).

All new files are listed in §13 of the benchmark report.
