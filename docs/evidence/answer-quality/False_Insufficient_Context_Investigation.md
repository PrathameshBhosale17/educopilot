# EduCopilot — Investigation: "Insufficient Context" Responses on the Operating System Lecture

| Item | Value |
|---|---|
| Date | 2026-11-20 |
| Branch | `integration/4c-contract` (no Git operations performed) |
| Mode | Investigation only. No application code, prompt, model, threshold, database record, index, `.env` or service changed |
| Workspace | "Operating system", Mongo `_id` `6ae341d218df46d51df19597` |
| Material | One YouTube video, `https://youtu.be/KlwNyagHWuk` (File/document `6ae341db18df46d51df19599`, status `ready`, ingestion generation 1). Backend metadata: title "YouTube video KlwNyagHWuk", caption language `hi`, 688 chunks, last segment at 5903.84 s (about 98 min) |
| Conversation | `6affd4a74dc8f8d860b8bd01` (title "what is os?") |

**Labels:** **Confirmed** = observed in stored data, logs, code, or the controlled reproduction below. **Hypothesis** = plausible, not proven.

---

## 1. Summary

| Question | Answer |
|---|---|
| Was the fallback "false"? | **No, not in the sense of a broken check.** Each time, the model wrote an answer from its **general knowledge**, not from the lecture. The support check correctly withheld it. The lecture **does** cover OS functions (at 5:46–7:28), but **those passages never reached the model** |
| Exact stage where the information is lost | **Retrieval** (`hybrid_retriever.retrieve_scoped`). Keyword search returns **0 hits** (English question vs Devanagari transcript). Semantic search with `all-minilm` cannot match English questions to Hindi text: the supporting chunks rank **101st–451st of 688** with cosine ≈ 0.01–0.04 |
| Did "all workspace materials" vs "selected video" matter? | **No (confirmed).** Both modes retrieve **identical chunks with identical scores**, give the model identical evidence, and produce the same outcome. Cases A–D and LIVE-4/LIVE-4N (§5) |
| Why did the later "types of os?" succeed? | **Conversation history, not source selection.** With three prior turns in the session, the model worded its answer differently (support 0.348 vs 0.143–0.169). The identical history with "all materials" also succeeds (LIVE-4N) |
| Is the "successful" answer grounded? | **Only partly.** Windows, Linux, Android, desktop and mobile appear in the cited chunks. Server and embedded OS, macOS, iOS, VxWorks, QNX, GUI and CLI do **not**. It passed because the lexical support check measures word overlap (known item VAL-04) |
| Owner | **Team 4B** (retrieval: embedding model and BM25 tokeniser, RET-02 and RET-01; generation: answering from general knowledge, GEN-02). **Shared integration:** support check (VAL-04). **Team 4C: no defect found.** **Team 4A:** ingestion correct |
| Confidence | **High** for the loss stage and the scope finding (deterministic reproduction that matches stored live results). **Medium** for the history effect, which is model-wording sensitivity, not a mechanism |

---

## 2. Exact reproduction details

### 2.1 Live events (confirmed: MongoDB read-only, backend log)

Read-only query of `messages` for conversation `6affd4a7…bd01` (times UTC). The backend log `D:\Accion-Project\.work\logs\demo-prod-20261120-103106\backend.log` shows **4** `POST /api/v1/query/stream` calls, matching these 4 turns.

| # | Time | Question | Stored answer | Citations |
|---|---|---|---|---|
| 1 | 05:05:11 | what is os? | "ऑपरेटिंग सिस्टम (Operating System) एक प्लेटफार्म प्रोवाइड करता है जिसके ऊपर हर एप्लीकेशन प्रोग्राम्स के लिए एक्सेस होता है। [1] [2]" | 255.68 s, 276.64 s |
| 2 | 05:07:09 | types of os? | "The available documents do not provide enough context to answer this question." | 0 |
| 3 | 05:08:16 | Explain the functions of an operating system | same fallback | 0 |
| 4 | 05:10:38 | types of os? | "Operating systems provide a platform… Desktop… Mobile… Server… Embedded…" | 8: 314.8, 255.68, 319.76, 1646.32, 1435.36, 343.12, 296.72, 307.84 (= 5:14, 4:15, 5:19, 27:26, 23:55, 5:43, 4:56, 5:07, as reported) |

- The conversation's **current** persisted scope is `["6ae341db18df46d51df19599"]` (video selected). Only the current value is stored, so the scope during turns 2–3 ("all workspace materials", per the user's report) **cannot be confirmed from data**. §5 shows it makes no difference.
- The frontend log has none of the route's citation-suppression warnings, so `/api/chat` did not discard citations. The backend returned the fallback itself.
- The backend's `logger.info` diagnostics are not written to `backend.log` (uvicorn logging only), so live retrieval scores were **not logged**. They were obtained by the controlled reproduction.

### 2.2 Controlled reproduction (method)

- **Isolation:** `data/qdrant` and `data/ingest` were copied to the session scratchpad (MD5-verified identical; the live backend holds the original lock). An in-memory FakeRedis session store was used. The already-running Ollama was used read-only (embeddings and chat). Nothing was sent to the live backend or MongoDB, and no user or material was created.
- **Same code:** the backend's own `HybridRetriever.retrieve_scoped`, `LLMGenerator.generate_stream` (`_prepare`, `_finalize`), `canonical_query._retrieval_query`, `_generation_history` and `_build_response`. Instrumentation only recorded inputs and outputs: a wrapper around `reciprocal_rank_fusion` captured the semantic and BM25 rankings, and one around `_finalize` captured the raw model JSON.
- **Same settings** as `.work/demo/start-demo-prod.ps1`: `EMBEDDING_MODEL=all-minilm` (384-d), `OLLAMA_MODEL=llama3:latest`, temperature 0, `OLLAMA_CONTEXT_TOKENS=8192`, `SCORE_THRESHOLD_DEFAULT=0.25`, `top_k=5`, `window=3`, hybrid, `LAYA_ENABLED=false`.
- **Same history:** prior turns were seeded exactly as stored. The backend saves fallback answers as turns too (`canonical_query._save`).
- **Fidelity check:** turns 2, 3 and 4 reproduced their live outcomes exactly. Turn 4's answer text and all 8 citation timestamps match the stored message. Turn 1 reproduced as answered, with wording "हो सकता है" vs live "होता है" and 3 vs 2 citations (minor non-determinism).

---

## 3. Full request and retrieval trace (failed turn 3)

| Stage | What happens | Evidence | Result |
|---|---|---|---|
| 1. Browser | `ChatPanel` → `useChatStream.submitMessage` → `POST /api/chat` `{messages, workspaceId, conversationId}` | code | — |
| 2. IDs | workspace `6ae341d2…597`, conversation `6affd4a7…bd01`, `ragSessionId` `<redacted>` | Mongo, backend log (history GETs for that session) | consistent |
| 3. Next.js route | Ownership checks; `effectiveDocumentIds` from the persisted scope: `null` → `retrieval_config: null`; `[DOC]` → `{document_ids:[DOC]}` (`app/api/chat/route.ts` l.580–588; `lib/sourceScope.ts` l.76–87) | code | correct |
| 4. Backend | `POST /api/v1/query/stream` with a service JWT (workspace from the token) | log | 200 |
| 5. Scope | `RetrievalScope(ws, None | (DOC,), generations={DOC:1})` | trace | same chunk set either way (§5) |
| 6. Query rewrite | `_is_followup` = False (topic words `functions, operating, system`), so the retrieval query is the question unchanged | trace | no rewrite |
| 7. Vector search | `all-minilm` cosine. Top-5: 0.161 (chunk 38, 314.8 s "…Windows, Linux…"), 0.114 (39, 319.76 s "…Windows… Android…"), 0.108 (32, 255.68 s "…Microsoft Office… प्लेटफार्म…"), 0.102 (201, 1646.32 s CPU utilisation), 0.100 (174, 1435.36 s CPU/I-O bound) | trace | **off-topic; supporting chunks not retrieved** |
| 8. Keyword (BM25) | Query tokens `explain the functions of an operating system` (Latin); transcript tokens are Devanagari fragments (e.g. chunk 52: `ठ, क, उस, तरह, …, ऑपर, ट, ग, स, स, टम`) | trace / `rank.py` | **0 hits** |
| 9. Fusion and threshold | RRF over one non-empty list; normalised scores 0.50–0.469; threshold 0.25 passes all; `top_k=5` | trace | 5 selected |
| 10. Window | ±3 neighbours of each hit, giving 28 context chunks | trace | 28 |
| 11. Generator budget | UTF-8 byte budget 8192 − 512 − 512 = 7168 bytes (Devanagari ≈ 3 bytes/char). **8 of 28 chunks included, 20 omitted:** 314.8, 319.76, 255.68, 1646.32, 1435.36, 343.12, 296.72, 307.84 | trace (`evidence_bytes` 7006) | evidence truncated |
| 12. Generation | llama3 JSON: generic textbook answer ("Process management… Memory management… File system… I/O… Security… Interrupt handling…"), citing C1–C8 | raw output captured | **not from evidence** |
| 13. Citation mapping | Labels valid, mapped to 8 chunks (`_finalize`) | trace | passes |
| 14. Validation | `_declines` False, `_echoes_question` False, **`_support` = 0.208 < `MIN_SUPPORT` 0.25** | trace | **answer withheld** |
| 15. Fallback | `_build_response` → `INSUFFICIENT_CONTEXT`, 0 attributions, `grounded:false`, `chunks_retrieved:5` | trace | fallback |
| 16. Frontend | Route streams the answer text; no citations to filter; persisted as shown in §2.1 | Mongo | as observed |

---

## 4. Successful vs failed comparison and controlled questions

All runs: same workspace, same video, fresh session unless noted. "sel" = video selected; "all" = all workspace materials.

| Case | Question | Scope | History | BM25 hits | Top cosine | Evidence given to model | Model behaviour | Support | Outcome |
|---|---|---|---|---|---|---|---|---|---|
| LIVE-1 | what is os? | sel | 0 | 0 | 0.212 | 255.68… (contains "ऑपरेटिंग सिस्टम एक प्लेटफार्म है…") | Quotes chunk 32 | 0.917 | **Answered** (matches live) |
| LIVE-2 | types of os? | sel | 1 | 0 | 0.151 | 314.8, 255.68, 319.76, … | 10-item generic taxonomy (single-user, real-time, …) | 0.118 | Fallback (matches live) |
| LIVE-3 | Explain the functions… | sel | 2 | 0 | 0.161 | as §3 | Generic textbook list | 0.208 | Fallback (matches live) |
| LIVE-4 | types of os? | sel | 3 | 0 | 0.151 | same 8 as LIVE-2 | Desktop/Mobile/Server/Embedded list | 0.348 | **Answered, 8 citations** (matches live, text identical) |
| Q-a | What is an operating system? | sel | 0 | 0 | 0.181 | 314.8, 255.68, … | Quotes chunk 32 | 1.000 | Answered (1 citation) |
| Q-b | Explain the functions of an operating system. | sel | 0 | 0 | 0.174 | 314.8, 319.76, 255.68, … | "…Its primary functions include:" (cut off) | 0.214 | Fallback |
| Q-c | What are the main functions of OS? | sel | 0 | 0 | 0.158 | same family | Generic "manage hardware, platform, intermediary…" | 0.257 | Answered (8 citations), **only just above the threshold** |
| Q-d | Explain process management and memory management. | sel | 0 | 0 | 0.129 | 1102.56, 1435.36, 1646.32, 314.8, 966.8 + 4 neighbours (9 of 35) | Generic explanation; citations written as one bracket `[C1, C2, … C9]` | — | Fallback (`_finalize`: invalid inline label) |
| Q-e | What does an operating system do? | sel | 0 | 0 | 0.176 | 314.8, 255.68, … | "intermediary between the user and the hardware, platform…" | 0.600 | Answered (2 citations) |

**Observations (confirmed):**
- **Every** question retrieves the same few chunks (≈ 255–343 s, plus 1102/1435/1646 s). These contain Latin-script words such as "Windows", "Linux", "Microsoft Office" and "CPU", which is the only signal `all-minilm` picks up from English questions.
- Answers succeed when the model **quotes or paraphrases** those chunks ("what is OS", "what does it do"). They fail when the question needs content that is not in them (functions, types, process/memory management). The model then fills the gap from general knowledge, and the support check withholds the result.
- **Query wording matters only through the model's output.** The retrieved set barely changes between phrasings.

### 4.1 Does the lecture contain supporting information? Yes (confirmed)

| Chunk | Time | Transcript (Hindi, as ingested) | Meaning |
|---|---|---|---|
| 42 | 346.08 s (5:46) | "…जैसे हम ऑपरेटिंग सिस्टम पढ़ते हैं गोल्स और फंक्शनंस क्या हैं?" | Introduces "goals and functions of an OS" |
| 50 | 418.24 s (6:58) | "…फंक्शनंस क्या हैं? तो जैसे अगेन मैं एक एनालॉजी देता हूं। गवर्नमेंट ऑफ इंडिया…" | Explains functions by analogy |
| 52 | 435.84 s (7:16) | "…ऑपरेटिंग सिस्टम में फाइल मैनेजमेंट, प्रोसेस मैनेजमेंट, इनपुट आउटपुट डिवाइस, नेटवर्क, स्टोरेज, सिक्योरिटी हर काम को करने के लिए अलग मॉड्यूल हैं।" | Lists the functions/modules: file management, process management, I/O devices, network, storage, security |
| 53 | 447.92 s (7:28) | "…अगर ये सारे मॉड्यूल्स फंक्शन सही से काम करेंगे… दो मॉड्यूल…" | Two main modules (process and memory management) |
| 22, 25 | 166.72 s, 193.04 s | "ऑपरेटिंग सिस्टम एक तरह का इंटरमीडिएटरी है बिटवीन द यूजर एंड बिटवीन द हार्डवेयर" | "OS is an intermediary between user and hardware" |

"Types of OS" in the sense the model answered (single-user, real-time, server, embedded…) was **not** found in the transcript. The lecture mentions Windows and Linux as examples, and desktop vs mobile popularity (314.8–319.76 s). A fully grounded "types" answer would be limited to that.

### 4.2 Where the supporting chunks rank (confirmed, backend `Embedder`, all 688 chunks)

| Query | Chunk 52 (modules list) | Chunk 50 | Chunk 53 | Chunk 42 | Top-5 cosine |
|---|---|---|---|---|---|
| Explain the functions of an operating system | rank **101**, cos 0.037 | 161, 0.031 | 257, 0.023 | 451, 0.009 | 0.100–0.161 |
| What are the main functions of OS? | 112, 0.019 | 139, 0.016 | 470, −0.008 | 452, −0.007 | 0.082–0.158 |
| types of os? | 277, −0.012 | 93, 0.006 | 472, −0.025 | 415, −0.020 | 0.077–0.151 |
| ऑपरेटिंग सिस्टम के फंक्शनंस क्या हैं? (Hindi, probe only) | 369, 0.554 | 181, 0.584 | 338, 0.559 | 235, 0.574 | 0.66–0.69 (all chunks ≈ 0.48–0.69) |

`all-minilm` gives essentially **zero** similarity between English questions and Hindi passages. For a Hindi question it scores **every** Hindi chunk about the same. Either way, the right passages cannot win the top-5.

---

## 5. Scope comparison: "all workspace materials" vs selected video (new evidence)

### 5.1 What each mode sends (confirmed, code)

| UI state (`SourceScopePicker`) | Persisted `sourceScopeDocumentIds` | Route → backend | Backend `RetrievalScope.document_ids` |
|---|---|---|---|
| "Using all workspace materials" | `null` | `retrieval_config: null` | `None` = whole workspace |
| "Using: https://youtu.be/KlwNyagHWuk" | `["6ae341db…599"]` (re-validated as `ready` and in-workspace) | `{document_ids:["6ae341db…599"]}` | `("6ae341db…599",)` |
| All sources deselected ("No sources selected") | `[]` | `{document_ids:[]}` | `()`: returns nothing without querying, so an immediate fallback with `chunks_retrieved:0` (deliberate: never widened) |

`null`, `[]` and missing are distinguished correctly at every layer. Both non-empty modes use the same `top_k`, threshold, window, fusion and generator. The only difference is one extra `document_id` filter. Workspace and material IDs are consistent (token workspace = Mongo workspace; chunk `document_id` = File `_id`).

### 5.2 Controlled comparison (confirmed)

| Case | Question | Scope sent | History | Selected chunk IDs (suffix) | Normalised scores | Evidence to model | Model output | Support | Outcome |
|---|---|---|---|---|---|---|---|---|---|
| A | types of os? | `{document_ids:[DOC]}` | 0 | g1:38, g1:32, g1:39, g1:201, g1:174 | 0.5, 0.4919, 0.4841, 0.4766, 0.4692 | 8 (314.8…307.84) | Generic 10-type taxonomy | 0.169 | Fallback |
| B | types of os? | `null` | 0 | **identical** | **identical** | **identical** | Same taxonomy (minor wording difference) | 0.143 | Fallback |
| C | Explain the functions… | `{document_ids:[DOC]}` | 0 | g1:38, g1:39, g1:32, g1:201, g1:174 | 0.5…0.4692 | 8 | "…primary functions include:" | 0.214 | Fallback |
| D | Explain the functions… | `null` | 0 | **identical** | **identical** | **identical** | **byte-identical** | 0.214 | Fallback |
| LIVE-2N | types of os? | `null` | 1 | identical to A | identical | identical | taxonomy | 0.143 | Fallback |
| LIVE-3N | Explain the functions… | `null` | 2 | identical to C | identical | identical | generic list | 0.208 | Fallback |
| LIVE-4 | types of os? | `{document_ids:[DOC]}` | 3 | identical to A | identical | identical | Desktop/Mobile/Server/Embedded | 0.348 | **Answered** |
| LIVE-4N | types of os? | `null` | 3 | identical | identical | identical | **byte-identical to LIVE-4** | 0.348 | **Answered** |

**Conclusions (confirmed):**
- Workspace-wide retrieval is **not broken**, and selecting one source does **not** bypass a different path. In this one-material workspace both modes retrieve the same chunks and produce the same outcome.
- No citations or chunks are discarded during aggregation. `/api/chat` received no citations to drop (no suppression warnings), and `_build_response` withheld them only through the support check.
- The difference between the failed turn 2 and the successful turn 4 ("types of os?") is **conversation history** (1 vs 3 prior turns). It changed the model's wording into something with more lexical overlap with the chunks. Retrieval was identical. **Hypothesis:** the earlier fallbacks in history nudged llama3 toward a more conservative answer that echoes "platform / manage hardware" phrasing from the chunks.

### 5.3 Grounding of the "successful" answer (confirmed)

Claims vs the 8 cited chunks (combined 1,177 characters):

| Claim in the answer | In cited chunks? |
|---|---|
| Windows, Linux, Android; desktop, mobile | **Present** (314.8, 319.76 s) |
| Server operating systems, embedded operating systems | **Absent** |
| macOS, iOS, VxWorks, QNX, GUI, CLI | **Absent** |

The successful answer is a **partly unsupported synthesis**. It passed the 0.25 lexical threshold through generic overlapping words. This is the existing handover item **VAL-04** (lexical support cannot detect false synthesis) and **GEN-02** (unsupported statements with citations).

---

## 6. Exact failure stage

1. **Primary (where the information is lost): retrieval.** `HybridRetriever` (Team 4B ranking; integration added scoping only):
   - **BM25 contributes nothing:** English query tokens never match the Devanagari transcript. The tokeniser `re.findall(r"\w+")` (`app/services/bm25_index.py` l.8–9) also splits Devanagari into letter fragments (RET-01).
   - **Vector search with `all-minilm`** (English-only 384-d model; Team 4B default, launcher choice) cannot relate English questions to Hindi passages (§4.2) (RET-02).
2. **Contributing: evidence budget.** `_prepare` counts UTF-8 bytes, so Hindi chunks (about 3 bytes per character) let only 8 of 28 context chunks through. **Not the root cause here:** the supporting chunks (42, 50–53) were not among the 28. It would matter once retrieval improves.
3. **Contributing: generation.** With off-topic evidence, llama3 writes general-knowledge answers and cites every label instead of saying the evidence is insufficient (GEN-02 / GEN-06; the `SYSTEM` prompt is Team 4AB text).
4. **Final decision: support check (working as designed for the failures).** `_support` < 0.25 → `INSUFFICIENT_CONTEXT` (`canonical_query._build_response` l.431–447). It correctly blocked unsupported answers in turns 2 and 3, and let a partly unsupported one through in turn 4 (VAL-04).

**Not at fault (confirmed):** Team 4C frontend and route (IDs, scope values, payload, persistence, no citation drop); scope handling (`null`/`[]`/ids); Team 4A ingestion (full 688-chunk Hindi caption transcript, correct timestamps, active generation 1).

---

## 7. Root cause and confidence

**Root cause:** the deployed retrieval stack has **no cross-lingual capability** for an English-speaking student studying a **Hindi-captioned** lecture. The keyword path matches no tokens and the English-only embedding model gives near-zero similarity, so the passages that answer "functions of an OS" (5:46–7:28) are never retrieved. The generator then answers from general knowledge, and the support check (correctly) rejects that, producing the fallback.

| Finding | Confidence | Basis |
|---|---|---|
| Information lost at retrieval | **High** | Supporting chunks rank 101–451/688; 0 BM25 hits; deterministic reproduction matches live |
| Scope selection irrelevant | **High** | Identical chunks, scores, evidence and outputs across modes (A–D, LIVE-4/4N) |
| Fallback triggered by the support check, not by missing chunks | **High** | Raw model output and `_support` values captured |
| Turn-4 success caused by history-dependent wording | **Medium** | Reproduced exactly; the mechanism is model sensitivity, not inspectable code |
| A multilingual embedding model would retrieve chunks 50–53 | **Hypothesis** | Not tested (model change is Team 4B's decision) |

---

## 8. Team ownership

| Finding | Owner | Existing handover item | New? |
|---|---|---|---|
| English↔Hindi semantic retrieval fails with `all-minilm` | **Team 4B** (model decision) + Infrastructure (launcher) | **RET-02** | Same defect, new reproducible case (English questions on a Hindi lecture) |
| BM25 gives 0 hits across scripts; Devanagari tokenised into fragments | **Team 4B** | **RET-01** | Same; adds the cross-script dimension |
| Generator answers from general knowledge with citations | **Team 4B** (prompt/model) | **GEN-02**, GEN-06 | Same |
| Lexical support check passes partly unsupported answers (turn 4), withholds unsupported ones (turns 2–3) | **Shared integration** | **VAL-04** | Same |
| Byte-based evidence budget admits few Indic chunks (8 of 28) | **Team 4B** (`_prepare`; integration restructured) | — | **New observation** (contributing, not causal here) |
| Answer language follows the evidence (turn 1 answered in Hindi to an English question) | Team 4B | GEN-03 | Same |
| Team 4C frontend/API, scope handling | Team 4C | — | **No defect** |
| Team 4A ingestion / transcript storage | Team 4A | (ING-04 track policy) | **No defect** for this case |

---

## 9. Minimal recommended correction (not implemented)

**Do not lower `MIN_SUPPORT` or relax the fallback.** That would ship the general-knowledge answers captured above (e.g. the 10-type taxonomy) to students as if they came from the lecture.

| # | Recommendation | Owner | Why it is minimal |
|---|---|---|---|
| 1 | **Evaluate a multilingual embedding model** for retrieval (including the already-integrated optional Qwen3 embedding path), re-ingesting this video in a test copy | Team 4B (decision); Infrastructure (launcher `EMBEDDING_MODEL`) | Addresses the confirmed loss stage. RET-02 already proposes it; this case is a ready-made acceptance test |
| 2 | **Cross-script keyword matching:** an Indic-aware tokeniser (RET-01). Because these Hinglish captions write English terms in Devanagari ("फंक्शनंस", "प्रोसेस मैनेजमेंट", "मेमोरी मैनेजमेंट"), consider query transliteration (Latin → Devanagari) as an extra BM25 query | Team 4B | Lets BM25 hit chunks 42/50/52/53 directly; independent of the model |
| 3 | **Generation:** when evidence does not contain the asked content, return the insufficient answer instead of general knowledge (GEN-02 guidance already handed over) | Team 4B | Makes failures honest earlier; removes partly unsupported "successes" like turn 4 |
| 4 | **Support check:** claim-level or question-relevance verification (VAL-04 design) | Shared integration (joint design) | Stops partly unsupported answers passing on word overlap |
| 5 | (Optional, Team 4C, product decision) When `grounded:false` on a non-English source, tell the student that asking in the lecture's language may work better | Team 4C | UX only; does not change grounding. Not recommended until 1–2 are evaluated |

The evidence budget (`_prepare` byte counting) should be reviewed by Team 4B **after** item 1. It is not causal today.

---

## 10. Tests needed to prove a correction

| Test | Level | Pass criterion |
|---|---|---|
| Retrieval recall on this lecture | Offline (`tests/ai_quality`-style, fixture = this video's chunks) | For "Explain the functions of an operating system" and "What are the main functions of OS?", chunk 52 (435.84 s) or 50 (418.24 s) is in the selected top-5. Today: rank 101 / 112 |
| Cross-script BM25 | Unit (`bm25_index`) | Devanagari words stay whole (existing xfail `test_bm25_keeps_indic_words_whole`); a transliterated query matches "फंक्शनंस"/"मैनेजमेंट" chunks |
| No regression on answered cases | Offline | "what is os?", "What is an operating system?", "What does an operating system do?" stay grounded with citations in 255–343 s or 166–193 s |
| Grounded answer for functions | End to end (controlled, like §2.2) | Answer lists items present in chunk 52 (file, process, I/O, network, storage, security), cites 418–448 s, support ≥ threshold; **no** items absent from the transcript |
| Unsupported synthesis rejected | Validation | The turn-4 answer (server/embedded/macOS/iOS/VxWorks/QNX) is withheld or reduced to supported claims (VAL-04 acceptance) |
| Scope parity | Unit/integration (Team 4C + backend) | `retrieval_config:null` and `{document_ids:[only doc]}` return identical results (already true; keep as a regression test) |
| English benchmark unchanged | `AI_Quality_Benchmark_Report` English categories | English PDF/YouTube passes do not drop (currently 16/17 English rank-1) |

---

## 11. Regression risks

- **Changing the embedding model** requires re-ingesting every document (new vector size or collection). It may shift English rankings; English benchmark cases must be re-run.
- **Lowering thresholds or relaxing the support check** would immediately ship fabricated answers (§4, LIVE-2 / LIVE-3 raw outputs).
- **Query transliteration** may add noisy matches for short queries ("os" → "ओएस").
- **Raising the evidence budget** raises latency and RAM use on the local CPU setup (Ollama already uses about 3.9 GB).
- **Prompt changes** (GEN-02) may increase refusals on currently answered questions; regression set needed.

---

## 12. Evidence unavailable, and why

| Item | Why unavailable |
|---|---|
| Live retrieval scores and chunk IDs for the original turns | The backend does not log retrieval (its `logger.info` diagnostics are not configured into `backend.log`); obtained by deterministic reproduction instead (§2.2) |
| Scope value at the time of turns 2–3 | Only the current scope is persisted; per the user, "all workspace materials". Shown irrelevant (§5.2) |
| Live backend RAG session contents | In-memory FakeRedis inside the running backend process; not readable without intrusive access. Reconstructed from MongoDB turns |
| Effect of a multilingual embedding model | Would require a model change and re-ingestion (Team 4B decision; not permitted in this investigation) |
| Turn 1's exact wording reproduction | Minor non-determinism even at temperature 0 (same outcome, slightly different text) |

---

## 13. Actions performed and safeguards

- **Read-only:** MongoDB queries (workspace, files, conversations, messages; no writes), log files, source code.
- **Isolated:** copies of `data/qdrant` and `data/ingest` in the session scratchpad (verified identical); an in-memory session store; Ollama used for embeddings and chat only. Scripts and raw outputs are archived in this folder (§14).
- **Not done:** no code, prompt, model, threshold or `.env` changes; no database writes or index changes; no MongoDB or Ollama restarts; no `.next` changes; no new users or materials; no queries to the live backend; no Git operations. Only this report and the archived evidence (§14) were added to the repository.

---

## 14. Archived evidence

Preserved on 2026-11-20 in `docs/evidence/answer-quality/`. How to reproduce, and which output supports which conclusion: [`README.md`](./README.md). Checksums for every archived file: `SHA256SUMS`.

| File | Purpose | Supports |
|---|---|---|
| `scripts/trace.py` | Main reproduction with the backend's own retriever, generator and validation, against isolated copies (exact copy of the investigation script) | §2.2–§5 |
| `scripts/rank.py` | Cosine rank of every chunk for a question (backend `Embedder`) | §4.2 |
| `scripts/scan.py` | Transcript phrase search with timestamps and chunk IDs | §4.1 |
| `scripts/cited_check.py` | Claim presence in the turn-4 cited chunks | §5.3 |
| `scripts/summarize.py` | Readable trace summaries | — |
| `scripts/read_ws.cjs` | Read-only workspace lookup used during the investigation (raw output not archived: unrelated conversations) | §2.1 |
| `scripts/read_conversation.cjs` | Read-only, sanitized export of only the investigated conversation (added for archiving) | §2.1 |
| `scripts/build_request_response.py` | Rebuilds sanitized request/response traces from the JSONL (added for archiving) | §3, §5.1 |
| `traces/live_conversation_turns.json` | The 4 stored live turns and citation timestamps; current scope; RAG session redacted | §2.1 |
| `traces/live.jsonl`, `traces/summary_live.txt` | Reproduction of live turns 1–3 | §2.2, §3, §4 |
| `traces/controlled.jsonl`, `traces/summary_controlled.txt` | Controlled questions ISO-3, Q-a..Q-e | §4 |
| `traces/scope.jsonl`, `traces/summary_scope.txt` | Source-scope comparison A–D, LIVE-2N/3N, LIVE-4/4N | §5.2 |
| `traces/request_response_traces.json` | Sanitized browser → Next.js → backend → pipeline → `done` traces for 9 cases | §3, §5 |
| `traces/rank_output.txt` | Supporting-chunk ranks and cosine values; BM25 tokens | §4.2, §6 |
| `traces/scan_output.txt` | Hindi transcript excerpts and timestamps | §4.1 |
| `traces/cited_check_output.txt` | Present/absent claims of the turn-4 answer; cited chunk texts | §5.3 |
| `traces/verification_rerun.jsonl`, `traces/verification_report.txt` | Re-run during archiving: LIVE-3, C, D identical in every field; LIVE-4 identical retrieval, evidence, support and outcome, two bullets reworded (93% similar) | §2.2 |
| `traces/qdrant_copy_integrity.md5` | Live vector store vs reproduction copy (identical) | §2.2 |
| `traces/environment.json` | Model names, digests, quantisation, runtime versions, effective settings | §2.2 |

**Recording note:** in the JSONL files, `final.citations` is `null` because the recording script read a non-wire key (`location` instead of `start_timestamp`). The citations themselves are in `after_finalize.cited_times` and are correct (see the README).
