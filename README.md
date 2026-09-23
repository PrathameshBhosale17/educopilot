# Atlas — Advanced RAG & Semantic Search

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

Open **http://127.0.0.1:8000** for the workbench or **http://127.0.0.1:8000/docs** for the API reference. No Node build, API key, or GPU is needed. Install Ollama once from https://ollama.com/download to enable AI chat. `requirements.txt` is the single dependency list for the app, tests, and browser verification; Python packaging reads the same file. Unused later-phase packages (embedding models, BM25, and RAGAS) are deferred until those features are implemented.

## What to put in `.env`

For the immediate demo, keep the defaults:

```dotenv
STORAGE_MODE=demo
VECTOR_SIZE=384
SESSION_TTL_SECONDS=1800
CONVERSATION_MAX_TURNS=6
```

Demo mode uses the actual Qdrant local engine and FakeRedis, both in memory. Data resets on restart or code reload. Use one worker. The UI identifies this as a demo.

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
| `DISTANCE_METRIC` | `Cosine` | Cosine, Dot, Euclid, or Manhattan; sample ranking is designed for Cosine |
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

1. Load sample chunks in **Vector playground**, choose a sample vector and search. Inspect scores, text and provenance; adjust Top K/threshold. Delete a sample document and search again. Reloading samples is idempotent.
2. In **Conversation memory**, create a session, supply both question and response, save a turn, and resolve “How does it work?”. Add more than six turns to see the summary.
3. New sessions have isolated history. The active UUID stays in browser tab session storage. Expired/unknown sessions cannot be written; create a new session. Redis outages return empty history with `available=false` and follow-ups without context.
4. Use `/docs` to insert your own text, vectors and JSON metadata or validate retrieval configuration.

Sample vectors are hand-authored to make ranking inspectable. **Local AI chat is implemented; text embedding, PDF ingestion, hybrid/BM25 search, document-grounded answers, and RAGAS evaluation remain pending.** The UI explains the roadmap. Summaries are deterministic excerpts; follow-up resolution attaches recent context using a keyword heuristic, not an LLM rewrite.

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

The chat sends recent saved turns to Ollama, displays its answer, and appends the completed turn to session history. Failed generation does not save a fake answer. If Redis fails, you still receive the reply with a warning that it was not saved. The chat does not retrieve documents from the vector playground yet.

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
