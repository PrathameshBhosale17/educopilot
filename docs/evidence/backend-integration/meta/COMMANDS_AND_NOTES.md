# Task 6 — commands, timestamps and service notes

All times are UTC on 2026-11-19 unless stated otherwise. Working directory: `D:\Accion-Project\integration`. Branch: `integration/4c-contract`.

| Time | Step | Command (secrets never on the command line) |
|---|---|---|
| 06:59:57 | Baseline | `git branch --show-current`; `git status --short` → `meta/git-status-before.txt` (42 entries); `git status --porcelain=v1 --untracked-files=all` → `meta/git-status-before-all.txt` (420); `find data -type f` fingerprint → `meta/data-fingerprint-before.tsv` (68 files) |
| 07:00:50–07:01:38 | **Full backend suite** (unit + in-process integration) | `.venv/Scripts/python.exe -m pytest -p no:cacheprovider -ra --durations=15 --junitxml=…/full-junit.xml` → exit 0 (`pytest-full/`) |
| 07:01:38 | Data safety | `data/` fingerprint again → identical (`meta/data-fingerprint-after-pytest.tsv`) |
| 07:02:09 | Supplementary interop run | `team4c/node_modules/.bin/tsx scripts/interop-generate-tokens.ts > <scratchpad>/interop-tokens.json` (Team 4C's real signer, throwaway key; file **not** copied here), then `INTEROP_TOKENS_FILE=… TEAM4C_JWKS_FILE=D:/Accion-Project/.work/config/service-jwt/team4c-jwks.json TEAM4C_SERVICE_JWT_ISSUER=<read in-process> pytest tests/test_service_auth_interop.py -v` → 4 passed (`pytest-interop-supplementary/`). No `.work` file was written |
| 12:35:29 IST (07:05:29) | Stack start | Scratchpad copy of `docs/evidence/history-restoration/tooling/start-verify.ps1 -Drafts false` (itself a copy of `.work/demo/start-demo.ps1`; the original was not modified). Backend :8001 (local Qdrant `data/qdrant`, all-minilm 384, llama3, YouTube on), frontend :3000 |
| ~07:06 | Smoke phase 1 (live E2E) | `npx playwright test --config <scratchpad>/pw.config.ts` with `PHASE=1` (`tooling/smoke.spec.ts`; traces off) |
| 07:07:30 | Contracts run 1 | `tsx --tsconfig tsconfig.json contracts.ts state.json out.json` (cwd `team4c`). Its 2 "failures" were a harness bug (one token reused → replay protection 401) |
| ~07:09 | Contracts run 2 | same script with a fresh token per request and an explicit replay check, `SKIP_DROP=1` |
| 07:10:21 | Smoke phase 2 | `PHASE=2` (restoration after session loss, deletion, conversation delete) |
| 07:12:20 | Isolated failure instances | `python reliability.py <jwks> <dir> <out>`: temporary backends on :8002 (demo / unreachable external storage, Ollama auto-start and auto-pull off). The 2 Ollama-down "failures" were an invalid design (nothing indexed, so the model was never called) |
| 07:13:43 | Model-outage attempt 1 | `python reliability2.py …` — ingest 503 caused by the Windows 260-character path limit under the long scratchpad path (`tooling/ingest_repro.py` isolated it) |
| 07:15:15 | Model-outage attempt 2 | same, `INGEST_DATA_DIR` under a short `%TEMP%\t6rel` folder (deleted afterwards); fault-injection proxy :8003 → 5/5 |
| ~07:16 | Smoke phase 3 + orphan check | `PHASE=3` (workspace delete), then a backend query for the deleted workspace (token minted in-process) |
| 07:17:39 | Stop | `stop-verify.ps1`; ports 3000, 8001, 8002 free; :8003 shows only a PID-0 kernel remnant, and nothing answers on it |

## Service availability

| Service | Status | Notes |
|---|---|---|
| MongoDB (local Windows service, 127.0.0.1:27017) | Available | Used by Team 4C only. Read-only lookup of one synthetic conversation's `ragSessionId`; no writes outside the app |
| Qdrant | Embedded local (`data/qdrant`) for the live stack; in-memory for pytest and the isolated instances | No Qdrant server or Docker |
| Redis | FakeRedis (in-process) in local/demo modes | A real external Redis was not available; the external-mode instance used an unreachable URL on purpose |
| Ollama (127.0.0.1:11434) | Available: `llama3:latest`, `all-minilm:latest` | Never stopped. Outages were simulated with a local proxy |
| YouTube | Reachable | Documented fixture `bSrm9RXwBaI`; unavailable-video probe `00000000000`; one request each |
| Laya / remote embedding API | Disabled / not configured | Out of scope |

## Not copied into this folder

Environment files, the interop token file, private keys, Playwright traces, session cookies, and unredacted logs.
