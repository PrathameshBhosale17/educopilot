# Task 10 evidence — production deployment hardening (2026-11-20)

All runs used throwaway secrets generated in memory and a **temporary** MongoDB 8.0
(`127.0.0.1:27199`, scratch dbPath, shut down and deleted afterwards). The existing MongoDB service and project
data were not used. No cookie, token, secret or URI credential appears in these files.

| File | What it shows |
|---|---|
| `multi-process-revocation-results.json` | 13/13 scenarios (S1–S10) across 3 separate `next start` processes sharing one MongoDB behind a TCP fault proxy. **One host and no load balancer**; see the `topology` field |
| `multi-process-revocation-harness.mjs` | The harness that produced it (`node harness.mjs <build-dir> <out-dir>`) |
| `binding-check.mjs` | Starts the build with an npm script and reports reachability (loopback and LAN addresses), health responses, cookie attributes and headers |
| `backend-production-check.py` | Starts the real backend under uvicorn with `ENVIRONMENT=production` and probes it |

## Index script transcript (summary)

| Run | Database | Result |
|---|---|---|
| `--check` on empty database | `t10_idx` | 10 × MISSING, exit 1 |
| install (`--expect-db t10_idx`) | `t10_idx` | 10 × CREATED, exit 0 |
| install again | `t10_idx` | 10 × OK (idempotent), exit 0 |
| `--check` | `t10_idx` | 10 × OK, exit 0 |
| `--check --expect-db educopilot` | `t10_idx` | refused, exit 2 |
| unreachable URI with credentials | — | "Cannot connect…" (no URI printed), exit 2 |
| `MONGODB_URI` unset | — | clear message, exit 2 |
| install over a hostile database (non-unique `email_1`, TTL 3600 on `expiresAt_1`, duplicate `contentSha256` in one workspace, two hash-less files) | `t10_idx_bad` | `users.email_1` INCOMPATIBLE (left non-unique), `revokedsessions.expiresAt_1` INCOMPATIBLE (left at 3600), `files.workspace_content_sha256_unique` FAIL with "1 group(s) of duplicate documents" (hash-less files were correctly not counted), 7 × CREATED, exit 1. Document counts unchanged (users 2, files 4), nothing dropped |

## Binding (production webpack build, reachability from this host)

| Command | Loopback | LAN address #1 | LAN address #2 |
|---|---|---|---|
| `npm run start:prod` (`next start --hostname 127.0.0.1`) | reachable | **unreachable** | **unreachable** |
| `npm run start` (Next.js default, before-behaviour reference) | reachable | reachable | reachable |
| backend `uvicorn --host 127.0.0.1` with `ENVIRONMENT=production` | reachable | unreachable | unreachable |

`Get-NetTCPConnection`/`netstat` could not list these listeners from the sandboxed shell, so reachability was tested from every non-loopback IPv4 address instead (the same method as Task 9).

Note on `binding-check.mjs`: it stops the server with `taskkill /T` on the `cmd.exe` it started. During this
task, two `next start` grandchildren (spawned through `npm`) survived that and were found and stopped
afterwards by command line. When reusing the script, check for leftover `next start` processes afterwards.
