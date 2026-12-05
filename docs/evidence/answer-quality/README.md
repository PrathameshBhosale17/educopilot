# Evidence: "Insufficient Context" on the Operating System Lecture

Archived evidence for [`False_Insufficient_Context_Investigation.md`](./False_Insufficient_Context_Investigation.md) (2026-11-20).

Everything here was produced **read-only** or against **isolated copies**:
- MongoDB was only read.
- The vector store and ingest data were copied (MD5-verified) to a temporary folder.
- The session store was an in-memory FakeRedis.
- The already-running Ollama was used for embeddings and chat only.

No application code, prompts, models, thresholds, database records or configuration were changed.

## 1. Contents

### `scripts/`

The first six scripts are exact copies of the investigation scripts (checksums in `SHA256SUMS`).

| File | Purpose |
|---|---|
| `trace.py` | Main reproduction. Builds the backend's **own** `HybridRetriever`, `LLMGenerator`, `ConversationManager` and `canonical_query` helpers with the launcher's settings, against copied data. Records each stage per case: follow-up detection, retrieval query, semantic and BM25 rankings (via a recording wrapper around `reciprocal_rank_fusion`), selected chunks, evidence included, raw model JSON (via a wrapper around `_finalize`), validation checks, and the final response. Cases: `LIVE-1..4`, `ISO-3`, `Q-a..Q-e`, `A..D`, `LIVE-2N`, `LIVE-3N`, `LIVE-4N` |
| `rank.py` | Ranks all 688 chunks of the video by cosine to a question with the backend's `Embedder` (`all-minilm`); prints where the supporting chunks rank and the BM25 tokens |
| `scan.py` | Searches the transcript chunks for Hindi phrases and prints timestamps, chunk index and IDs, with excerpts |
| `cited_check.py` | Checks which claims of the "successful" turn-4 answer occur in its 8 cited chunks |
| `summarize.py` | Human-readable summary of a trace JSONL |
| `read_ws.cjs` | Read-only MongoDB lookup used during the investigation (all workspaces matching "operating"). Its raw output is **not** archived because it lists unrelated conversations |
| `read_conversation.cjs` | **Added for archiving.** Read-only export of only the investigated conversation, sanitized (no user identifiers, RAG session ID redacted) |
| `build_request_response.py` | **Added for archiving.** Rebuilds sanitized request/response traces from the preserved JSONL (no service calls) |

### `traces/`

| File | Content | Produced by |
|---|---|---|
| `live_conversation_turns.json` | The 4 live turns as stored in MongoDB: question, answer, citation timestamps, current scope | `read_conversation.cjs` |
| `live.jsonl` | Reproduction of live turns 1–3 with their real prior history | `trace.py LIVE-1 LIVE-2 LIVE-3` |
| `controlled.jsonl` | Controlled questions: `ISO-3`, `Q-a`..`Q-e` (video selected, fresh session) | `trace.py ISO-3 Q-a Q-b Q-c Q-d Q-e` |
| `scope.jsonl` | **Source-scope comparison** A–D, plus `LIVE-2N`, `LIVE-3N`, `LIVE-4`, `LIVE-4N` | `trace.py A B C D LIVE-2N LIVE-3N LIVE-4 LIVE-4N` |
| `summary_live.txt`, `summary_controlled.txt`, `summary_scope.txt` | Readable summaries of the three JSONL files | `summarize.py` |
| `request_response_traces.json` | Sanitized end-to-end traces (browser → Next.js → backend → pipeline → `done` event) for LIVE-1..4, A–D, LIVE-4N | `build_request_response.py` |
| `rank_output.txt` | Cosine rank of the supporting chunks (42, 50, 52, 53, 22, 25) for 4 questions; BM25 tokens of chunk 52 | `rank.py` |
| `scan_output.txt` | Hindi transcript excerpts with timestamps for "functions", "modules", "process/memory management", "intermediary" | `scan.py` |
| `cited_check_output.txt` | Claim presence in the turn-4 cited chunks, and the 8 chunk texts | `cited_check.py` |
| `verification_rerun.jsonl`, `verification_report.txt` | Re-run of LIVE-3, C, D, LIVE-4 during archiving, compared field by field with the originals | `trace.py` + comparison |
| `qdrant_copy_integrity.md5` | MD5 of the live vector-store files and of the copy used (identical) | `md5sum` |
| `environment.json` | Model names, digests, quantisation, runtime versions, effective settings | Ollama API, package metadata, launcher, `config.py` |

`SHA256SUMS` lists checksums for every archived file.

## 2. Which output supports which conclusion

| Conclusion (report section) | Supporting files and fields |
|---|---|
| The fallback is produced by the **support check** withholding an unsupported answer (§3, §6) | `live.jsonl` LIVE-2/LIVE-3: `model_raw`, `checks.support` (0.118 / 0.208) < `MIN_SUPPORT` 0.25, `final.answer`; `request_response_traces.json` → `3_backend_pipeline.validation` |
| The model answered from **general knowledge** (§3, §4) | `model_raw` in `live.jsonl` / `scope.jsonl` (10-type taxonomy; generic functions list) vs chunk texts in `semantic_top` / `selected` |
| **BM25 returns 0 hits** (§3 step 8) | `bm25_top: []` in every case; `rank_output.txt` query tokens (Latin) vs chunk-52 tokens (Devanagari fragments) |
| **Supporting passages are never retrieved** (§4.2, §6) | `rank_output.txt`: chunk 52 rank 101/688 (cos 0.0374), chunk 50 rank 161, chunk 53 rank 257, chunk 42 rank 451; top-5 cos 0.100–0.161 |
| The lecture **does** cover OS functions (§4.1) | `scan_output.txt`: 346.08 s (idx 42), 418.24 s (idx 50), 435.84 s (idx 52, modules list), 447.919 s (idx 53) |
| Evidence budget admits 8 of 28 chunks (§3 step 11) | `prepared.included` / `prepared.omitted` / `evidence_bytes` in any trace |
| **Scope selection is irrelevant** (§5) | `scope.jsonl` / `summary_scope.txt`: A vs B and C vs D (and LIVE-4 vs LIVE-4N) have identical `selected` IDs and scores and identical `prepared.included_ids`; C/D and LIVE-4/LIVE-4N `model_raw` byte-identical; `retrieval_config_sent` shows `null` vs `{"document_ids":[...]}` |
| Turn-4 success is **history-dependent** (§5.2) | `scope.jsonl` A (0 history, fallback) vs LIVE-4 (3 turns, answered), same retrieval; LIVE-4 text and citation times equal `live_conversation_turns.json` message 8 |
| The turn-4 answer is **partly unsupported** (§5.3) | `cited_check_output.txt`: Windows/Linux/Android/desktop/mobile PRESENT; server/embedded/macOS/iOS/VxWorks/QNX/GUI/CLI absent |
| Reproduction is faithful (§2.2) | `live.jsonl` vs `live_conversation_turns.json`; `verification_report.txt` |
| Copy identical to live data | `qdrant_copy_integrity.md5` |

## 3. How to reproduce

**Prerequisites:** the integration backend venv (`integration/.venv`); Ollama running locally with `llama3:latest` and `all-minilm:latest` (digests in `environment.json`); the integration repository at `D:\Accion-Project\integration` (the scripts add it to `sys.path`).

1. **Make isolated copies; never use the live folders.** Pick an empty working folder `W` and copy the scripts into it. Copy `integration/data/qdrant` to `W/data/qdrant` and to `W/scan/qdrant`, and `integration/data/ingest` to `W/data/ingest`, skipping the `.lock` file held by a running backend. Check with `md5sum` against `traces/qdrant_copy_integrity.md5`. The data may have changed since 2026-11-20 if materials were added or re-ingested.
2. **Traces** (from `W`, `PYTHONIOENCODING=utf-8`):
   ```
   ..\.venv\Scripts\python.exe trace.py LIVE-1 LIVE-2 LIVE-3        > live.jsonl
   ..\.venv\Scripts\python.exe trace.py ISO-3 Q-a Q-b Q-c Q-d Q-e   > controlled.jsonl
   ..\.venv\Scripts\python.exe trace.py A B C D LIVE-2N LIVE-3N LIVE-4 LIVE-4N > scope.jsonl
   ```
   Each run also writes `trace_results.json` next to the script; it is a duplicate of that run's records and is not archived. One run at a time, because embedded Qdrant locks its folder.
3. **Rankings, transcript and claims:**
   ```
   python rank.py "Explain the functions of an operating system" "types of os?" "What are the main functions of OS?" "ऑपरेटिंग सिस्टम के फंक्शनंस क्या हैं?"
   python scan.py "गोल्स और फंक्शनंस" "फंक्शनंस क्या हैं" "मॉड्यूल्स फंक्शन" "फाइल मैनेजमेंट, प्रोसेस मैनेजमेंट" "इंटरमीडिएटरी है बिटवीन" "दो मॉड्यूल" "प्रोसेस मैनेजमेंट" "मेमोरी मैनेजमेंट" "functions"
   python cited_check.py        (reads scope.jsonl in the same folder)
   ```
4. **Live turns (read-only):** from `integration/team4c`: `FE="$PWD" node <W>/read_conversation.cjs > live_conversation_turns.json`
5. **Summaries and sanitized traces:** `python summarize.py live.jsonl`, and `python build_request_response.py <folder with the JSONL files>`

## 4. Known quirks and limits

- **`final.citations` is `null` in the JSONL.** `trace.py` read a key named `location`, but the backend's wire attributions use `start_timestamp`. The citations themselves are correct: use `after_finalize.cited_times`, as `build_request_response.py` does. This is a quirk of the recording script, not of the pipeline.
- **`trace.py` was extended during the investigation** (the `OllamaChat.start()` readiness probe; then `doc_ids` / `retrieval_config_sent` and the scope cases). `live.jsonl` and `controlled.jsonl` were produced by the earlier revision, which always used the selected-video scope and lacks `retrieval_config_sent`. The archived file is the final revision. Re-running LIVE-3 with it reproduces `live.jsonl` exactly (`verification_report.txt`).
- **Minor model non-determinism** at temperature 0: during archiving, LIVE-4 reworded two bullets (93% similar), with the same citations, the same support (0.348) and the same outcome. Turn 1 differed slightly from the live wording. Retrieval, scores, evidence and validation outcomes were identical in every re-run.
- **Live backend logs** contain no retrieval scores (not logged), which is why the reproduction was needed.
- Scope history is not stored. Only the current scope of the conversation is known (`live_conversation_turns.json`).

## 5. Sanitization

- **Excluded:** no `.env`, keys, tokens, cookies, connection strings, database dumps, uploaded files or vector-store copies are included. The scratchpad launcher copy and unrelated scratchpad files were not copied.
- **Placeholders:** the RAG session ID and the service JWT appear only as `<ragSessionId>` / `<service JWT …>` / `<redacted>`.
- **No personal data:** no user IDs, names or emails. Workspace, conversation, file and chunk IDs are MongoDB/Qdrant identifiers with no personal data. The student questions are the investigated test questions.
- **Paths:** only project paths (`D:\Accion-Project\…`) appear in scripts; no user-profile paths.
- **Transcript text:** excerpts from the public YouTube lecture's auto-captions, as ingested.
