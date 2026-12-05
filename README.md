# FORBERAG — Advanced RAG & Semantic Search

> **The integrated EduCopilot app** (Next.js frontend in `team4c/` + this FastAPI backend on port 8001) starts with
> `powershell -ExecutionPolicy Bypass -File .\start-educopilot.ps1` (needs MongoDB and Ollama running).
> Start reading at [docs/EduCopilot_Documentation_Index.md](docs/EduCopilot_Documentation_Index.md).
> The rest of this README describes the original Phase 1 backend workbench.

Phase 1 foundation for the Accion Labs prototype, with a FastAPI application and responsive web UI. See [plan.md](plan.md) for the roadmap and [the Phase 1 review](docs/phase1-review.md) for verification and limits.

## Run locally (Windows PowerShell)

Use Python 3.11+ for the intended project environment. Phase 1 also passed tests on Python 3.10.7 available in this workspace; `pip install .` requires 3.11+.

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
.venv/Scripts/python.exe -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

If `.env` already exists, edit it instead of overwriting it. Run from the repository root. A virtual environment is already created in this workspace for verification.

Open **http://127.0.0.1:8000** for the workbench or **http://127.0.0.1:8000/docs** for the API reference. No Node build, API key, or GPU is needed. Install Ollama once from https://ollama.com/download to enable AI chat. `requirements.txt` is the single dependency list for the app, tests, and browser verification; Python packaging reads the same file. BM25 keyword retrieval uses the local rank-bm25 package; embeddings and generation use Ollama. RAGAS remains Phase 3 work.

## What to put in `.env`

For persistent local storage, use:

```dotenv
STORAGE_MODE=local
QDRANT_LOCAL_PATH=data/qdrant
VECTOR_SIZE=384
SESSION_TTL_SECONDS=1800
CONVERSATION_MAX_TURNS=6
```

Local mode uses the real Qdrant engine on disk at `data/qdrant`. Documents persist across restarts; conversation state uses FakeRedis and resets on restart. Use one worker. No separate Qdrant server is needed. The startup script selects this mode explicitly; it does not silently fall back when external Qdrant fails.

For external services, install/start Docker Desktop and run:

```powershell
docker compose -f compose.phase1.yml up -d
```

Change these entries in `.env`, then restart the app:

```dotenv
STORAGE_MODE=external
QDRANT_URL=http://localhost:6333
QDRANT_API_KEY=
QDRANT_PREFER_GRPC=false
REDIS_URL=redis://localhost:6379/0
```

The local containers need no Qdrant API key. For hosted Qdrant, supply your cluster HTTPS URL and API key. For hosted Redis, supply its authenticated URL (`rediss://` if TLS is required). Keep `.env` private; it is gitignored. These localhost URLs assume Python runs on the host, not in a container.

| Setting | Default | Purpose |
| --- | --- | --- |
| `DEFAULT_COLLECTION` | `documents` | Default for Python service calls; the UI uses its explicit namespace |
| `VECTOR_SIZE` | `384` | Must match your collection and future embedding model |
| `DISTANCE_METRIC` | `Cosine` | Cosine, Dot, Euclid, or Manhattan; live text similarity requires Cosine |
| `VECTOR_STORE_BATCH_CAP` | `1000` | Cannot exceed 1000 |
| `QDRANT_TIMEOUT_SECONDS` | `10` | Request timeout; retries can extend total duration |
| `VECTOR_STORE_MAX_RETRIES` | `3` | Maximum attempts with exponential backoff |
| `MAX_CHUNK_TEXT_LENGTH` | `8000` | Chunk characters; the API also caps at 8000 |
| `MAX_METADATA_BYTES` | `4096` | JSON metadata bytes; nesting capped at eight levels |
| `SESSION_TTL_SECONDS` | `1800` | Expiry refreshed by writes, not reads |
| `REDIS_TIMEOUT_SECONDS` | `2` | Redis connect/read timeouts |
| `CONVERSATION_MAX_TURNS` | `6` | Recent query/answer pairs retained |
| `CONVERSATION_SUMMARY_MAX_CHARS` | `2000` | Bounded extractive summary of older turns |
| `MAX_QUERY_LENGTH` / `MAX_ANSWER_LENGTH` | `2000` / `20000` | Conversation text limits |

`OLLAMA_*` configures the live AI chat described below. `EVALUATION_BATCH_CAP` is reserved for a later phase. Changing vector dimensions/distance requires a new collection name or deliberate migration; the app never silently recreates existing collections.

## Try the prototype

1. In **Documents & similarity**, paste statements or upload a Word `.docx` / UTF-8 `.txt` file. Chunks appear as processing starts and are saved in Qdrant.
2. Type a question or statement in **Question or statement to compare**. After a 450 ms pause, the app embeds it using the same model and ranks your stored chunks. **Check similarity** runs immediately. Questions are not stored as documents.
3. Each match shows its source, chunk text, and raw cosine similarity (-1 to 1; higher means closer meaning, not a probability). Adjust the number of matches and minimum score. An older in-flight result never replaces a newer question's results.
4. Expand **Inspect stored embeddings** to browse points and their vector heatmap. The old sample-vector demo has been removed.
5. **AI chat** keeps its separate conversation flow. Document-grounded chat, PDF ingestion, hybrid/BM25 search and evaluation remain pending.

If you see a Qdrant connection error, `STORAGE_MODE=external` requires a running server at `QDRANT_URL`. For the local app, stop the existing process and run `./scripts/start-documents.ps1`; it selects persistent local Qdrant. No existing external data is deleted or migrated.

## Local AI chat with one startup command

Install [Ollama](https://ollama.com/download) once. Then use the same app command:

```powershell
.venv/Scripts/python.exe -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

The app reuses a running Ollama server or starts `ollama serve` in the background for a local endpoint. If `gemma3:1b` is missing, it downloads the model automatically. The UI remains accessible and shows setup progress while chat is preparing. First-time download needs internet and roughly 815 MB for this model; files stay in Ollama's model directory, not the repository or `.env`. The first answer may take longer while the model loads.

Use these `.env` settings (restart Uvicorn after changing them):

```dotenv
OLLAMA_URL=http://localhost:11434
OLLAMA_MODEL=gemma3:1b
OLLAMA_ENABLED=true
OLLAMA_AUTO_START=true
OLLAMA_AUTO_PULL=true
OLLAMA_TIMEOUT_SECONDS=120
OLLAMA_STARTUP_TIMEOUT_SECONDS=30
OLLAMA_PULL_TIMEOUT_SECONDS=900
OLLAMA_MAX_TOKENS=512
```

`gemma3:1b` is the Ollama model tag for Gemma 3 1B. No API key is needed locally. Disable `OLLAMA_AUTO_START` if you manage the daemon yourself; disable `OLLAMA_AUTO_PULL` to manage downloads manually. Remote endpoints are never started or provisioned by the app. Only a daemon started by this app is stopped on shutdown; an existing server is left running. Use one app worker for this local setup.

The chat sends recent saved turns to Ollama, displays its answer, and appends the completed turn to session history. Failed generation does not save a fake answer. If Redis fails, you still receive the reply with a warning that it was not saved. Chat now retrieves uploaded documents and OKF concepts with hybrid BM25/vector search and returns validated chunk citations.

If setup fails, the UI displays the cause and a next step. Restart the app after fixing it. You can also prepare the model manually with `ollama pull gemma3:1b`.

## API

| Method | Path | Function |
| --- | --- | --- |
| GET | `/api/v1/foundation` | Mode, service reachability, limits |
| POST | `/api/v1/collections/{collection}/chunks` | Validate/upsert supplied vectors |
| POST | `/api/v1/collections/{collection}/search` | Vector search, optional document filter |
| DELETE | `/api/v1/collections/{collection}/documents/{document_id}` | Delete document chunks |
| POST | `/api/v1/chat` | Generate a Gemma reply from a message and optional session ID; save the turn |
| GET | `/api/v1/chat/status` | Model startup/download/readiness status |
| POST | `/api/v1/sessions` | Server-generated UUIDv4 session |
| GET | `/api/v1/sessions/{session_id}/history` | Turns and summary |
| POST | `/api/v1/sessions/{session_id}/turns` | Append pair and refresh expiry |
| POST | `/api/v1/sessions/{session_id}/resolve` | Follow-up context preview |
| POST | `/api/v1/config/validate` | Validate retrieval configuration |

Chunk IDs are unique within a collection, map deterministically to Qdrant UUIDs, and return as their original strings. Upserting an ID replaces it. Metadata cannot overwrite `chunk_id`, `document_id` or `text`. Filters use typed objects. Bodies are capped at 16 MiB; large batches may need splitting even if individual chunks are valid.

## Optional LAYA decision layer

The [open source LAYA Python project](https://github.com/NandhaKishorM/laya) can judge passage relevance after BM25/Qdrant retrieval and before the answer prompt is assembled. It does not generate the answer. The integration batches up to three times the requested `top_k` (capped by the retrieval limit), ranks candidates by LAYA's yes/no relevance score, and then applies the existing neighboring-context expansion and citation validation. LAYA can replace the top baseline passage even when `top_k=1`. LAYA failure, missing weights, or a busy inference worker uses the baseline selection for that request.

Install and enable it in the same virtual environment as the app:

```powershell
.venv/Scripts/python.exe -m pip install -r requirements-laya.txt
# Add LAYA_ENABLED=true to .env, then restart Uvicorn.
```

The first LAYA inference downloads its checkpoint from Hugging Face and may take longer than the configured `LAYA_TIMEOUT_SECONDS` (default 20). If so, that request uses baseline retrieval; later requests can use the cached model after loading finishes. The dependency and model weights are sizeable. You can adjust the timeout up to 60 seconds. `LAYA_ENABLED=false` retains the original RAG path without the package.

The **LAYA impact assessment** section compares baseline and LAYA passages, reports local decision time and scores, and lets you mark genuinely relevant passages to calculate precision@k for a query. A changed selection or a higher model score alone is not proof of improved answer correctness. Evaluate multiple representative questions with human relevance labels and inspect grounded answers before treating the layer as a quality gain. The panel keeps labels in the browser for the current request only.

The chat's **Evidence passages in answer context** control defaults to 3. A smaller `top_k` makes LAYA choose the strongest passages from its larger shortlist; when the shortlist contains no additional passages, the selected set cannot change, though its order can. Human-readable numbered citations in answers match the numbered source list. The API still returns internal chunk IDs for validation and diagnostics.

To verify the live model and adapter after the checkpoint is cached, run `.venv/Scripts/python.exe -m scripts.laya_smoke` from the repository root.

`POST /api/v1/chat` adds a `laya` report with `status`, baseline/selected chunk IDs, latency and candidate scores. `GET /api/v1/foundation` reports whether LAYA is enabled and installed. Passage text sent to LAYA stays on the local machine during inference; the package fetches weights on first use.

## Verify

```powershell
.venv/Scripts/python.exe -m pytest -q
```

Tests cover randomized properties, Qdrant local persistence, Redis emulation, expiry/reset, concurrency, failures, and API round trips. Remote Qdrant/Redis integration and deployment-specific batch latency require checks in your environment. The local 1000-chunk timing test verifies under ten seconds, not a remote latency guarantee.

Optional browser smoke test, using Playwright and installed Microsoft Edge:

```powershell
# Start the app on port 8000 first.
.venv/Scripts/python.exe scripts/browser_smoke.py
```

## Deployment boundary

This is a local prototype. UUIDs are bearer capabilities, **not ownership/authentication**. Add authentication, ownership checks, rate limits and collection authorization before public deployment. Compose binds dependency ports to localhost. Phase 4 production metrics and hardening remain pending.

Local environments, generated screenshots, model caches, and build outputs are excluded through `.gitignore`. `.env` contains configuration and secrets only; large binary files do not belong in it. `.env.example` remains the shareable configuration template.


## Live document embeddings and storage viewer

Run `powershell -ExecutionPolicy Bypass -File scripts/start-documents.ps1` after installing the existing requirements and Ollama. The script prepares `all-minilm` (384 dimensions), enables disk storage at `data/qdrant` in local mode, and starts the app. For external Qdrant, use the standard Uvicorn command with `STORAGE_MODE=external` instead. Open http://127.0.0.1:8000/#storage or use **Documents & similarity** in the existing UI.

Upload `.docx` / UTF-8 `.txt`, or paste text. Uploads start immediately; typing starts ingestion after a 900 ms pause. Extraction produces overlapping chunks (500 characters, 60 overlap), which appear before embedding finishes. Progress streams to the browser, followed by a confirmed Qdrant write. Older `.doc` files require conversion to `.docx`. Word paragraph and table text are supported; images, headers, and footers are not extracted. Limits: 8 MiB upload, 200,000 extracted characters, configured batch cap.

### Video transcripts in the knowledge base

Select an `.mp4`, `.mov`, `.mkv`, or `.webm` file in **Documents & similarity**. The app extracts its audio and transcribes speech locally with [faster-whisper](https://github.com/SYSTRAN/faster-whisper), shows timestamped transcript segments, and embeds transcript chunks in the same collection used by grounded chat. Video citations show the source filename and start time. Download the stored transcript from the upload result. The first upload downloads the configured Whisper model; it may take longer while the model is cached. The transcription dependency uses PyAV, so a separate FFmpeg executable is not required.

Install the current `requirements.txt` before starting the app. The defaults are the `base` model on CPU, 256 MiB per upload, 60 minutes per video, and 200,000 transcript characters. Adjust `VIDEO_WHISPER_MODEL`, `VIDEO_MAX_UPLOAD_MB`, `VIDEO_MAX_DURATION_SECONDS`, and `VIDEO_MAX_TRANSCRIPT_CHARS` in `.env` if needed. Speech without an audio track or detected words cannot be indexed. This feature indexes spoken content; it does not inspect visual frames or perform OCR.

The API accepts raw video bytes at `POST /api/v1/videos/ingest?filename=lecture.mp4` and returns NDJSON `transcript`, `chunks`, `progress`, and `stored` events. `GET /api/v1/videos/{document_id}/transcript` returns the stored transcript and chunk times; append `?format=txt` to download text. Embedding still requires the configured Ollama model, and persistent storage requires the configured Qdrant mode.

The storage explorer reads actual Qdrant points, with collection counts, 50-point pagination, full vectors, source text, and a clickable heatmap of the first 32 dimensions. This is a vector-value visualization, not a semantic distance plot. Identical content/model combinations reuse point IDs; edited content is saved as a separate document. Pending edits are coalesced while a request runs. The default app mode is persistent local storage; an existing `.env` can override it. Disk storage requires one worker.

For manual setup, run `ollama pull all-minilm`, then start the existing app command. `EMBEDDING_MODEL` can select another Ollama embedding model, but `VECTOR_SIZE` must match its output. Inputs are never silently truncated to the model context. Collections are separated by model name and dimension; changing the underlying model behind the same tag requires a new model tag/collection. See the [Ollama embedding API](https://github.com/ollama/ollama/blob/main/docs/api.md).

`POST /api/v1/documents/ingest?filename=example.docx` accepts raw file bytes (or UTF-8 text with a `.txt` filename), returning NDJSON events: `chunks`, `progress`, then `stored` or `error`. `GET /api/v1/documents/storage` lists embedding collections and stored points; use `collection` and `offset` to browse. Uploaded chunks are immediately available to the grounded chat retrieval flow.

`POST /api/v1/documents/similarity` accepts `query`, `top_k` (default 5), and `minimum_score` (default -1). It returns ranked saved chunks with cosine scores, model, and elapsed time. It searches only the collection for the configured embedding model and dimension. See [Qdrant search](https://qdrant.tech/documentation/search/) for score semantics.


## Phase 2: grounded chat and free Open Knowledge Format

Restart the app after `pip install -r requirements.txt`. Upload a document in the workbench, then ask about it in chat. Chat uses hybrid BM25/Qdrant retrieval, normalized reciprocal-rank fusion, threshold filtering and neighboring context. Empty evidence or invalid/missing citations produce an insufficient-context answer. A citation validates the source ID, not the truth of every generated claim.

Upload an OKF `.md` concept or `.zip` bundle using the same file picker. No Google account, paid API, or cloud SDK is required. Concepts retain their paths, YAML frontmatter and Markdown bodies; unknown fields remain data. One-hop Markdown relationships expand context within the same bundle. Resources, code and attesters are never executed or fetched. Index/log documents are navigation/history, not indexed evidence; export regenerates the root index. Non-Markdown attachments are not imported/exported. This is a bounded minimal OKF consumer, not a full v0.2 attestation validator.

Example concept `storage.md`:

```markdown
---
type: Reference
title: Atlas storage
---
Atlas stores documents in Qdrant.
```

The upload result offers **Download OKF bundle**. APIs:

- `POST /api/v1/okf/ingest?filename=bundle.zip` ? raw ZIP or Markdown bytes; NDJSON progress.
- `GET /api/v1/okf/bundles` ? stored bundle IDs for the current embedding model.
- `GET /api/v1/okf/bundles/{bundle_id}/export` ? portable ZIP of concepts.
- `POST /api/v1/chat` ? `{ "query": "Where are documents stored?", "retrieval_config": { "search_mode": "hybrid", "top_k": 5, "score_threshold": 0.5, "window_size": 3 } }`. Modes: `hybrid`, `semantic`, `keyword`. `collection_filter` must name an existing collection; the default is the current embedding model's ingestion collection.

Ollama receives complete selected chunks, their source metadata, available summary and recent conversation turns. It does not receive the entire database unconditionally. Context is bounded conservatively by UTF-8 bytes, reserving space for output; oversized chunks are omitted intact, and the response reports omitted chunks/turns. The browser shows a notice when omissions occur. Configure a context size supported by your Ollama model:

```dotenv
OLLAMA_CONTEXT_TOKENS=8192
RAG_GENERATION_TIMEOUT_SECONDS=15
RETRIEVAL_CORPUS_CAP=10000
```

The generation deadline includes queue time; a failed generation briefly opens a circuit breaker. It bounds waiting, not a hardware-independent latency guarantee. Keyword search rebuilds a bounded in-memory index from Qdrant on each request, so updates/deletions/restarts do not leave stale entries. Larger deployments should add a persistent incremental keyword index. Import limits: 8 MiB compressed/expanded, 500 archive files, 200,000 body characters, configured chunk cap, 3,000 bytes of concept metadata. Edited bundles get new content IDs; remove obsolete documents if you do not want both versions retrieved.

Run `python -m pytest -q` and `python scripts/phase2_smoke.py` (the latter needs local Ollama models and Edge). See [phase 2 review](docs/phase2-review.md) and [Jev assessment](docs/jev-assessment.md).

---

## Qwen3-Embedding-8B integration (remote GPU via Google Colab)

The project now supports **Qwen3-Embedding-8B** as the embedding model, replacing the previously used `all-MiniLM-L6-v2` (384 dimensions). Qwen3-Embedding-8B produces **4096-dimensional** vectors and runs on Google Colab, exposed to the local app via a public api. The existing `embed()` function in `app/api/ingestion.py` was extended with a dual-path design: when `EMBED_API_URL` is set it forwards all text batches to the remote Colab FastAPI endpoint; when unset, the app falls back to the original Ollama path for local development. All file-upload, text-extraction, chunking, and Qdrant storage logic remains completely unchanged. Vectors are validated against `VECTOR_SIZE` before any Qdrant write, and the collection name is keyed by model and dimension, so old 384-dim and new 4096-dim embeddings are never mixed in the same collection.

**What changed:**

- `app/api/ingestion.py` — `embed()` extended with remote-API path; all callers unchanged.
- `app/core/config.py` — three new settings: `embed_api_url`, `embed_api_key`, `embed_api_timeout_seconds`.
- `.env.example` — `VECTOR_SIZE` updated to `4096`; `EMBEDDING_MODEL` updated to `qwen3-embedding-8b`; new Colab API variables added.
- `scripts/colab_qwen3_embedding_server.ipynb` — new Colab notebook that serves a `/embed` endpoint.

**New environment variables:**

| Variable | Example value | Purpose |
|---|---|---|
| `EMBED_API_URL` | `https://embed.api.url` | URL of the Colab notebook |
| `EMBED_API_KEY` | `my-secret-token` | Bearer token sent with every request; leave empty to disable auth |
| `EMBED_API_TIMEOUT_SECONDS` | `120.0` | Request timeout; increase for slow cold starts |
| `VECTOR_SIZE` | `4096` | Must match Qwen3-Embedding-8B output dimension |
| `EMBEDDING_MODEL` | `qwen3-embedding-8b` | Recorded in chunk metadata and collection identity |

**Setup steps:**

1. Open `scripts/colab_qwen3_embedding_server.ipynb` in Google Colab.
2. Fill in `NGROK_AUTH_TOKEN` and `API_SECRET_KEY`.
3. Run all cells.
4. Paste `EMBED_API_URL` and `EMBED_API_KEY` into your local `.env`, then restart Uvicorn.

Set `EMBED_API_URL=` (empty) to return to the local Ollama path for development.