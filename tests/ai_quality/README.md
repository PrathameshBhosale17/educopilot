# EduCopilot AI answer-quality benchmark

Evaluation only. It measures the existing pipeline (hybrid retrieval → `llama3:latest` → citation verification)
without changing any model, prompt, retrieval or citation code. Report: `docs/ai-quality/AI_Quality_Benchmark_Report.md`;
multilingual matrix: `docs/ai-quality/EDUCOPILOT_MULTILINGUAL_SUPPORT_MATRIX.md`.

| File | Purpose |
|---|---|
| `dataset.py` | 17 sources, 93 cases (categories A–F + M; 13 with earlier conversation turns), ground truth, 10 citation-guard cases |
| `fixtures/sources.json` | canonical text of the 10 synthetic PDFs (fictional facts, 6 languages, 2 scanned) |
| `fixtures/build_fixtures.mjs`, `fixtures/raster_to_pdf.py` | rebuild `fixtures/pdf/*.pdf` (Chromium + Pillow) |
| `scoring.py` | deterministic automatic checks (no LLM judge) |
| `eval_server.py` | real `app.main:app` + observe-only tracing; optional recorded-captions replay |
| `run_benchmark.py` | ground-truth validation, offline probes, ingestion, live questions, scoring, root-cause hints |
| `report_tables.py` | `summary.json` + Markdown tables from a run directory |
| `test_offline.py` | pytest: dataset integrity, scoring rules, guard suite, extraction regressions (no network) |

## Prerequisites

- The repository venv (`.venv`), nothing extra to install.
- Ollama on `http://localhost:11434` with `llama3:latest` and `all-minilm` (the documented launcher's models).
- The Team 4C demo service-JWT private key (default `D:\Accion-Project\team4c\service-jwt-private-key.pem`, or set
  `EVAL_SERVICE_JWT_PRIVATE_KEY_FILE`). The key is read into memory only; tokens are never written anywhere.
- Free ports 8021 (backend) and 8022 (fixture PDF server). No MongoDB/Qdrant/Redis needed (in-memory storage).

## Run

```powershell
# offline only (ground truth, extraction/BM25/embedding probes, citation-guard suite), ~1 min
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.run_benchmark --offline-only --out <new dir>

# full baseline (93 cases x 2 repetitions), ~45-60 min on the reference laptop
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.run_benchmark --reps 2 --out docs\evidence\ai-quality-benchmark\<new dir>

# subsets
... -m tests.ai_quality.run_benchmark --cases A01,D06 --reps 3
... -m tests.ai_quality.run_benchmark --categories D_hindi,M_multilingual

# tables for a finished run
.venv\Scripts\python.exe -X utf8 -m tests.ai_quality.report_tables docs\evidence\ai-quality-benchmark\<dir>

# offline tests
.venv\Scripts\python.exe -m pytest tests/ai_quality -q
```

`--out` must be a new directory (the runner refuses to overwrite an earlier run).

## YouTube captions: replay vs live

YouTube rate-limits transcript requests (`IpBlocked`) and caption tracks change. By default the runner and the
evaluation backend replay captions recorded earlier **by the production fetcher**
(`app.api.ingest_v1.fetch_youtube_transcript`) from `D:\Accion-Project\.work\testdata\youtube\aiq-cache\`
(outside the repository: third-party caption text). Only the network call is replaced; track choice, language code,
chunking, timestamps, embedding, retrieval and generation are the production code. Each run records the
transcript SHA-256 in `sources.json`.

- `--capture-youtube` refreshes the recordings from YouTube first (production fetcher).
- `--youtube-cache ""` fetches live and does not use recordings.

## What is and is not deterministic

`temperature=0` is set by the product, but llama3 via Ollama is not run-to-run deterministic (GPU kernels, batching).
Run at least 2 repetitions. `summary.json` lists cases whose answers or verdicts differ between repetitions.
Retrieval, extraction, chunking and the citation checks are deterministic.

## Output (per run directory)

`environment.json` (git HEAD, pipeline file hashes, model digests, settings), `sources.json`,
`ground_truth_validation.json`, `probes.json`, `results.json`, `summary.json`, `traces.jsonl`, `backend.log`.
No tokens, cookies, keys, signed URLs or environment files are written.
