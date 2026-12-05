# Task 9 — environment, stacks and commands

Date 2026-11-19 (UTC 11:29–13:05). Branch `integration/4c-contract` @ 23f955e. Windows 11, Python 3.11.0 (.venv),
Node / Next.js 16.3.5 (webpack build), Playwright 1.62.1 Chromium (traces off everywhere), MongoDB 8.2.5 (local service,
never stopped), Ollama `llama3:latest` + `all-minilm` (384 dims). Synthetic accounts `e2e-t9*/e2e-t7/e2e-t8/e2e-isoa/isob…@example.test`.

## Stacks (production mode; logs in `logs/`)

All started with `tooling/start-t9-prod.ps1`, a scratchpad copy of `.work\demo\start-demo-prod.ps1` with the same backend
settings and secret handling (MONGODB_URI / AUTH_SECRET read from the original `team4c\.env` into the process only; the
backend gets a public JWKS). Differences: outputs go to the scratchpad (nothing under `.work` is written); `next start -H 127.0.0.1`;
the production copy lives in `D:\t9prod\…` (same drive as the `node_modules` junction, as the documented launcher's
`.work\prod`; removed at the end).

| Stack | Build | Options | Used for |
|---|---|---|---|
| P1 | build #1 (`D:\t9prod\team4c`) | defaults | cold-start smoke (`t9prod`), `e2e_demo.py`, LAN check, legacy route probes, log scan |
| P2 | build #1 | `AUTH_*_IP_LIMIT=200` (process env) | dedupe ×2, student suite, logout race, isolation, capability, Task 8 live, project E2E, youtube-rag investigation. **Note:** P2's own backend failed on the embedded-Qdrant lock; P1's backend (identical settings/keys) kept serving :8001 — see `logs/P1-backend.log` |
| P3 | build #1 + 2nd instance :3001 | frontends' MongoDB via fault proxy 127.0.0.1:27018 | revocation runs 1 (invalid harness) and 2 (before fix) |
| P4 | **build #2** (`D:\t9prod\team4c-final`, after the T9-D1 fix) + :3001 | fault proxy | revocation run 3 (after fix), MongoDB outage spec |
| P5 | build #2 | `AUTH_*_IP_LIMIT=200` | full journey, project E2E (final), cleanup |
| AI eval | isolated in-memory instances :8012 (baseline) / :8013 (candidate), sources on :8014 | demo storage | `tooling/ai/ai_eval.py`; youtube-rag trace :8015 and a traced :8001 (diagnostics only) |

## Commands

| Step | Command |
|---|---|
| Backend | `.venv/Scripts/python.exe -m pytest -p no:cacheprovider -q --junitxml=…` |
| Frontend | `npx vitest run`; `npx tsc --noEmit -p tsconfig.json`; `npx eslint .`; `npx eslint <changed files>` |
| Scratchpad specs | `T9_SPEC=<name> … npx playwright test --config tooling/e2e/pw.config.ts` (cwd `team4c`) |
| Project suite | `TEAM_A_API_URL=http://localhost:8001 TEAM_B_API_URL=http://localhost:8001 npx playwright test --config tooling/e2e/pw.project.config.ts` |
| Index check (read only) | `node tooling/e2e/db_index_check.cjs`; `db_verify.cjs <ws.json>`; `index_semantics_probe.cjs` (throwaway DB, dropped) |
| Capability | `npx tsx --tsconfig tsconfig.json tooling/e2e/capability_and_backend.ts <ids.json> <out.json>` |
| AI evaluation | `python -X utf8 tooling/ai/ai_eval.py <jwks> <workdir> <out.json> 2 <fixtures>` |
| youtube-rag | `yt_withheld_probe.py` (live), `tooling/ai/yt_trace.py` (isolated), `start-traced-backend.ps1` (live store, traced) |

## Harness notes (not product results)

- Production build attempt 1 failed (cross-drive junction) — `production/P1-build-and-smoke/attempt1-crossdrive-harness-NOTE.md`.
- Student attempt 1 stopped at C3: fixtures not copied into Task 8 evidence (`notes.txt`, `clip.mp4`, `not-really.pdf`, 51 MB PDF); restored/regenerated synthetically and re-run.
- Logout race attempt 1: output folder missing; re-run passed.
- Revocation run 1 invalid: logout helper navigated to `/dashboard` during the outage (500 page), so no sign-out was sent (0 "could not record" log lines). Fixed to click Log out on a page loaded before the outage.
- The automated :3000 restart in revocation run 1 failed (shell quoting); restarted manually. Later runs used `restart-3000.ps1`.
- Two traced-backend attempts hit the embedded-Qdrant lock (orphaned venv child process); stopped by command line and re-run.
- AI evaluation: 2 of 52 follow-up rows returned 503 (transient generation unavailability) and are excluded; the decision rests on cases reproduced 2/2.
- Full Vitest under heavy load: `mongodb.test.ts` timed out once (2.2 s > 2 s); passes alone 3/3 and in two idle full runs.
- P5 attempt 1: port 3000 held by a PID-0 kernel remnant for a few seconds after the previous stop.

## Not copied

Environment files, keys, the public JWKS, PID files, cookies, Playwright output folders, the 51 MB fixture.
