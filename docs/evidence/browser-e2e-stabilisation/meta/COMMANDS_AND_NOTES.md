# Task 7 — environment, commands and run history

## Environment

| Item | Value |
|---|---|
| OS | Windows 11 |
| Browser | Playwright 1.62.1, Chromium build 1234 (`chromium` / `chromium_headless_shell`), headless |
| Viewports | Desktop 1440×900 (all workflows); mobile 390×844 with `isMobile` + touch (U2); default 1280×720 for the project suite |
| Frontend | Team 4C Next.js dev server (`npm run dev -- -p 3000`), started by a scratchpad copy of `docs/evidence/history-restoration/tooling/start-verify.ps1` (itself a copy of `.work/demo/start-demo.ps1`; the original was not modified) |
| Backend | FastAPI `uvicorn app.main:app` on 127.0.0.1:8001, embedded Qdrant (`data/qdrant`), FakeRedis, Ollama `llama3:latest` + `all-minilm`, YouTube ingestion on |
| MongoDB | Local Windows service (never stopped) |
| Traces | Off in every config (no cookies in artefacts); screenshots only |
| Test data | Synthetic accounts `e2e-t7-…@example.test`; fictional PDFs (fixtures/); public lecture `bSrm9RXwBaI`; unavailable-video probe `00000000000` |

## Stack starts (all times UTC, 2026-11-19)

| Log prefix | Settings | Used for |
|---|---|---|
| `stack-run1-prefix` | drafts off, default limits | student runs 1–2 (pre-fix baseline) |
| `stack-run2-final-drafts-off` | drafts off, default limits, decline fixes 1–2 loaded | student run 3; accidental partial run |
| `stack-run3-drafts-on` | drafts **on** | focused G3 + G1b (draft streaming) |
| `stack-run4-project-e2e-prefix` | drafts off, `AUTH_SIGNUP_IP_LIMIT=200`, `AUTH_LOGIN_IP_LIMIT=200` (process env only; no `.env` change) | project suite run 1, logout-race reproduction, youtube-rag probe |
| `stack-run5-project-e2e-final` | as above, logout + a11y fixes | logout-race after fix, project suite runs 2–3, core-rag re-run, follow-up probe |
| `stack-run6-final-pre-hindi-token-rule` | drafts off, default limits, echo fix | student "final" run before the Hindi token rule |
| `stack-run7-final-build` | drafts off, default limits, **final build** | final student run, E3 probe |
| `stack-run8-cleanup` | drafts off, default limits | cleanup of synthetic workspaces |
| `stack-run9-b6-recheck` | drafts off, default limits, final build incl. switcher fix | B6 / switcher re-check |

The IP limits were raised only so the project's own specs (which create many accounts) are not blocked by the 10-per-IP-per-hour sign-up limit. The per-email limits used by checks A9/A11 stayed at their defaults in every run.

## Commands

| Step | Command (cwd `team4c` unless stated) |
|---|---|
| Student workflows | `T7_DRAFTS=false T7_OUT=<dir> T7_FIX=<fixtures> npx playwright test --config <scratchpad>/pw.config.ts` (`tooling/student.spec.ts`) |
| Focused G3 / G1b | `T7_OUT=<dir> T7_PREV=<student-results.json> npx playwright test --config pw.g3.config.ts` |
| Logout race probe | `… --config pw.race.config.ts` (`tooling/logout-race.spec.ts`; records cookie NAMES and statuses only) |
| Project E2E suite | `TEAM_A_API_URL=http://localhost:8001 TEAM_B_API_URL=http://localhost:8001 npx playwright test --config pw.project.config.ts` (testDir `team4c/tests/e2e`, 1 worker, traces off) |
| Model probes | `python -X utf8 tooling/draft_probe.py …`, `followup_probe.py`, `e3_probe.py` (cwd `integration`; service tokens minted in-process, nothing secret printed) |
| Backend suite | `.venv/Scripts/python.exe -m pytest -p no:cacheprovider -ra --junitxml=…` (cwd `integration`) |
| Frontend | `npx vitest run`; `npx tsc --noEmit -p tsconfig.json`; `npx eslint <changed files>` |
| Cleanup | `… --config pw.cleanup.config.ts` (`tooling/cleanup.spec.ts`: each Task 7 account deletes only its own workspaces through `DELETE /api/workspaces/{id}`) |
| Line endings | `tooling/eol_restore.py` restored the original LF style of two files that a Python edit script had re-written as CRLF (content unchanged; diffs in `diffs/` are now minimal) |

## Harness errors (recorded, not product results)

- Student run 1: native email validation and a duplicate workspace-name toast confused my selectors (fixed in the spec).
- An incorrect `sed` left the G3 config pointing at the student spec, so one **accidental partial student run** created 1 synthetic account + 2 empty workspaces (deleted in cleanup).
- My test runs exhausted the login IP limit once (the limit worked as designed), and the first credentials login after each cold start hits the known Auth.js `MissingCSRF`. The specs retry login once.
- The virtualised chat list made DOM row counts unreliable; checks use the messages API for counts.

## Not copied

Environment files, private keys, Playwright traces, cookies, the interop token file, unredacted logs, and the 51 MB `oversized.pdf` fixture (generated with: `%PDF-1.4\n` followed by 51 MiB of `0`).
