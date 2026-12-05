# Task 8 — environment, runs and commands

Date 2026-11-19 (UTC). Branch `integration/4c-contract`. Chromium via Playwright 1.62.1 (desktop 1440×900); traces off in every config. Synthetic accounts only (`e2e-t8-…`, `e2e-isoa/isob-…`, `e2e-t7-…`, `e2e-t4fail-…` @example.test).

## Stack starts (logs in `logs/`)

| Prefix | Settings | Used for |
|---|---|---|
| `stack1` | cold, pre-fix code | CSRF probe v1 (cold + warm) |
| `stack2` | cold, pre-fix code | CSRF probe v2 (real Cookie header) cold + warm; legacy-token probe (before) |
| `stack3` | frontend's MongoDB traffic via the local fault proxy (`tooling/mongo_fault_proxy.py`, 127.0.0.1:27018 → 27017; control :27019), Task 7 revocation code | MongoDB outage spec (before) |
| `stack4` | via fault proxy, **all Task 8 fixes**, cold | CSRF probe (after), legacy-token probe (after), outage spec (after), live dedupe/reliability/security spec, sign-up 400 check |
| `stack5` | normal launcher, `AUTH_SIGNUP_IP_LIMIT=200`, `AUTH_LOGIN_IP_LIMIT=200` (process env only; per-email limits default) | isolation regression, capability/backend script, student suite, focused B6, project E2E suite, cleanup |
| `stack6` | `HTTPS_PROXY=http://127.0.0.1:9`, `NO_PROXY=localhost,127.0.0.1` (process env only) | live YouTube-unreachable check after the fix; cleanup of that account |

`tooling/start-verify-mongoproxy.ps1` is a scratchpad variant of the documented launcher copy: it rewrites the frontend's `MONGODB_URI` host:port **in memory** to the proxy and prints only "redirected". `.env`, `.env.local`, `AUTH_SECRET` and `.work` were not modified; the user's MongoDB service was never stopped.

## Commands

| Step | Command |
|---|---|
| Playwright (scratchpad specs) | `T8_SPEC=<name> … npx playwright test --config pw.config.ts` (cwd `team4c`); specs in `tooling/` |
| CSRF probe | `T8_SPEC=csrf-probe T8_LABEL=cold|warm` — records cookie NAMES, Set-Cookie names/attributes, and whether the body CSRF token equals the cookie token (compared in memory) |
| Legacy token probe | `tsx --tsconfig tsconfig.json tooling/legacy_token_probe.ts` — mints a no-`sid` token exactly as Auth.js does (secret in memory only) |
| YouTube classification | `python tooling/yt_classify_repro.py` (requests.Session.send patched; no YouTube traffic) |
| Prompt A/B (offline) | `python -X utf8 tooling/prompt_ab.py …`, `followup_ab.py`, `hindi_ab.py` — same model/options/schema/_finalize as production; no project code modified |
| Backend suite | `.venv/Scripts/python.exe -m pytest -p no:cacheprovider -ra --junitxml=…` |
| Frontend | `npx vitest run`; `npx tsc --noEmit -p tsconfig.json`; `npx eslint <changed files>` |
| Project suite | `TEAM_A_API_URL=http://localhost:8001 TEAM_B_API_URL=http://localhost:8001 npx playwright test --config pw.project.config.ts` |

## Harness notes (not product results)

- Isolation regression run 1 failed one check because its "throwaway" file reused B's exact bytes; with the new dedupe it was correctly reused, so deleting the "throwaway" deleted the shared record. The spec now uses a throwaway with its own content (`fixtures/bravo-throwaway.pdf`). Run 2 was my unpatched re-run; run 3 is the valid result.
- One shell command of mine waited on stdin (stopped, nothing ran) and another created an empty `team4c/tests/unit/signup-validation.test.ts`; that 0-byte file was removed immediately.
- `mongodb.test.ts` failed once on timing under full-suite load (2,997 ms); passed alone 2/2 and in the full re-run.

## Not copied

Environment files, keys, traces, cookies, unredacted logs, the 51 MB oversized fixture.
