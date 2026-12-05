# Team 4C — Task 10: Production Deployment Hardening Report

| Item | Value |
|---|---|
| Date | 2026-11-20 |
| Branch | `integration/4c-contract` (local; nothing staged, committed, pushed, stashed or switched) |
| Scope | Production binding, legacy backend route protection, HTTPS/TLS/HSTS, MongoDB indexes, multi-instance session revocation, production environment validation, health checks, deployment documentation |
| Deployment guide | [`Team4C_Production_Deployment_Hardening.md`](./Team4C_Production_Deployment_Hardening.md) |
| Evidence | [`evidence/production-deployment-hardening/`](./evidence/production-deployment-hardening/) |

**Status legend**

| Label | Meaning |
|---|---|
| **Verified locally** | Implemented and executed on this Windows host (loopback, temporary MongoDB, throwaway secrets) |
| **Not verified in real hosting** | Implemented or documented, but not exercised behind a real TLS proxy, domain or host |
| **Requires external infrastructure** | Cannot be done or verified in the application or on this machine |
| **Not implemented** | Deliberately out of scope; documented as a limitation |

---

## 1. Executive summary

All 9 approved implementation steps are complete and verified locally. Here is where each original blocker stands:

| Original blocker | Status |
|---|---|
| Production frontend binds to all interfaces | **Fixed, verified locally** |
| Legacy backend workbench routes unauthenticated | **Fixed, verified locally** (production allowlist, fails closed) |
| TLS/HTTPS and HSTS not configured | **App-level settings implemented and verified locally**; TLS termination is a **hosting requirement, documented but not verified** |
| MongoDB production indexes lack an install/verify process | **Fixed, verified on a temporary MongoDB**; the **real project database (`edu-copilot-team-c`) has now passed a read-only check: 10/10 indexes OK** (§10.1) |
| Revocation not tested across separate deployment instances | **Verified across 3 separate processes on one host** sharing one MongoDB. **Not** a load balancer or separate hosts |

Three further problems were found and fixed during this task:
1. An unset `USE_MOCK_TEAM_A`/`USE_MOCK_TEAM_B` made production **silently use the mock services**.
2. A **clock-skew gap** in revocation expiry: MongoDB's TTL clock could delete a revocation record while a lagging instance still accepted the token.
3. An empty `LEGACY_WORKBENCH_ENABLED=` value, as written in `.env.example`, would have **crashed backend startup**. This was found and fixed during this task.

**Verdict:** ready for a **controlled single-host deployment** once the hosting requirements in §12 are completed and verified. **Not ready for unrestricted public production.** The real database index check, previously outstanding, has now passed (§10.1).

---

## 2. Initial architecture findings

### 2.1 Actual runtime architecture

```
Browser ──HTTP(S)──► Next.js 16 (team4c)  next start :3000
                       │  Auth.js v5 credentials, JWT session cookie; proxy.ts guards /dashboard, /workspace
                       │  Route handlers /api/* — all data access server-side
                       ├──► MongoDB (Mongoose): users, workspaces, conversations, messages, files, revokedsessions
                       ├──► local disk  team4c/.local-uploads  (STORAGE_PROVIDER unset; no object storage implemented)
                       └──ES256 service JWT──► FastAPI backend (app/)  uvicorn :8001
                                               ├─ /v1/ingest, /v1/documents/*, /v1/ingest/jobs/*   (token: team4a-ingestion)
                                               ├─ /api/v1/query[/stream], /sessions/{id}/seed|history|DELETE (token: team4b-query)
                                               ├─ embedded Qdrant (data/qdrant; one process only)
                                               ├─ FakeRedis in memory (STORAGE_MODE=local) for RAG session turns
                                               ├─ Ollama :11434 (LLM + embeddings); optional EMBED_API_URL / Groq / Gemini
                                               └─ fetches PDFs back from Next.js /api/local-storage
                                                  (capability URL; INGEST_ALLOWED_ORIGINS)
```

### 2.2 Key observations

| Area | Finding |
|---|---|
| Hosting assumption | `team4c/README.md` said "Vercel", but the code cannot run there. Uploads go to local disk, and the backend must be a single long-lived process (embedded Qdrant, in-memory replay cache and session store) plus Ollama. The only deployment that matches the code is a **single host**. |
| Production launcher | No launcher is committed in the repository. The documented launcher is `D:\Accion-Project\.work\demo\start-demo-prod.ps1` (outside the repo). It ran `npx next start -p 3000` with no `-H`. The Next.js 16 docs confirm the default host is **0.0.0.0**. |
| Backend launchers | Already bind to `127.0.0.1`. |
| CORS | No CORS middleware on either service (the browser never calls the backend). |
| Error handling | Canonical backend errors use a fixed safe envelope and never echo exception text. |
| Security headers | Present on both services (CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy; no `X-Powered-By`). No HSTS. |
| Forwarded headers | `AUTH_TRUSTED_PROXY_HOPS` controls `X-Forwarded-For` trust for rate limiting. Auth.js has `trustHost: true`; with `AUTH_URL` unset, it would trust `X-Forwarded-Host`/`-Proto`. |
| Service auth | Strict ES256 service JWTs. The backend holds only public keys (JWKS). |
| Cookies | Auth.js sets `Secure` cookies only when `AUTH_URL` is `https:` (correct behaviour). |
| Health checks | Backend `/api/v1/foundation` exposed internal configuration. The frontend had no health endpoint (`/api/network-check` is a network probe). |

---

## 3. Original production blockers and findings

### 3.1 Prioritised findings

| ID | Priority | Finding | Location | Ownership |
|---|---|---|---|---|
| F1 | **P0** | About 20 legacy workbench routes unauthenticated: chunk upsert/search/delete on any collection, `/api/v1/chat`, document/OKF/video/YouTube ingest, `/storage`, legacy sessions, `/api/v1/foundation` (internal config); `/docs`, `/redoc`, `/openapi.json` public. Safe only because of loopback binding. | `app/main.py`, `app/api/{ingestion,okf,videos,youtube}.py` | Team 4AB routes; Team 4C integration fix |
| F2 | **P1** | Production frontend binds to 0.0.0.0; no in-repo script pinned the host | `team4c/package.json` `start`; `.work` launcher | Team 4C ops |
| F3 | **P1** | No HSTS. With `AUTH_URL` unset, `trustHost: true` trusts forwarded host/proto headers | `next.config.ts`, `lib/auth.ts`, `@auth/core/lib/utils/env.js` | Team 4C / hosting |
| F4 | **P1** | No production environment validation. Unset `USE_MOCK_TEAM_A/B` silently used mocks. Missing `AUTH_URL` fell back to `http://localhost:3000`. Missing `MONGODB_URI`/`AUTH_SECRET` failed only per request. Backend with no JWKS ran and answered 503 | `services/team{A,B}/index.ts`, `services/storage.ts`, `app/core/auth.py` | Team 4C |
| F5 | **P1** | Indexes relied only on Mongoose `autoIndex`, which fails silently (e.g. existing duplicates). No install/verify procedure. `syncIndexes()` must not be used (it drops indexes) | `team4c/models/*.ts` | Team 4C |
| F6 | P2 | **Clock-skew defect:** the revocation record expired exactly at the token's `exp` (by MongoDB's TTL clock). An instance whose clock lags MongoDB's could accept a revoked cookie after the record was deleted | `lib/authCallbacks.ts` | Team 4C |
| F7 | P2 | Revocation edge (pre-existing, documented, kept): an unknown `sid` with MongoDB down fails open. A logout during an outage reaches other instances only after the logging-out instance flushes, and is lost if that instance stops first. Failing closed would sign everyone out on every blip, and data routes already fail without MongoDB | `lib/sessionRevocation.ts` | Team 4C (documented) |
| F8 | P2 | No safe health endpoints | — | Team 4C |
| F9 | P2 | Single-instance constraints: local-disk uploads, in-memory auth/chat rate limiters, backend in-memory replay cache and session store, embedded Qdrant | — | External infrastructure (documented, not fixed) |

### 3.2 Before and after

| Blocker | Before | After |
|---|---|---|
| Frontend binding | `next start` reachable from both LAN addresses | `npm run start:prod` and the launcher answer on loopback only; both LAN addresses unreachable |
| Legacy backend routes | About 20 unauthenticated routes, plus `/docs` and `/api/v1/foundation` (config exposure) | In production, everything not allowlisted returns **404** before any body is read or handler runs. Startup fails without valid service keys |
| TLS / HSTS | None | Proxy configs and HTTPS checklist documented; app-level HSTS opt-in, sent only with an https `AUTH_URL` |
| Indexes | Relied on silent `autoIndex` | Idempotent, non-destructive `npm run db:indexes` / `npm run db:indexes:check` |
| Multi-instance revocation | Tested with 2 processes | 3 processes plus a MongoDB fault proxy: 13/13 scenarios pass; clock-skew gap fixed |
| Environment validation | None at startup | `next start` and the backend refuse unsafe production configuration (exit 1), naming variables only |

### 3.3 Required MongoDB indexes identified

| Collection | Name | Key | Options | Why required | Auto-created before? | Migration? |
|---|---|---|---|---|---|---|
| users | `email_1` | `{email:1}` | unique | one account per email (signup race) | via `autoIndex` only | install via script |
| workspaces | `userId_1` | `{userId:1}` | — | list a user's workspaces; ownership | via `autoIndex` only | install via script |
| conversations | `workspaceId_1` | `{workspaceId:1}` | — | workspace-scoped queries and cascade deletes | via `autoIndex` only | install via script |
| conversations | `ragSessionId_1` | `{ragSessionId:1}` | unique, sparse | a RAG session belongs to exactly one conversation | via `autoIndex` only | install via script |
| messages | `conversationId_1` | `{conversationId:1}` | — | history and cascade deletes | via `autoIndex` only | install via script |
| files | `workspaceId_1` | `{workspaceId:1}` | — | workspace-scoped file queries | via `autoIndex` only | install via script |
| files | `userId_1` | `{userId:1}` | — | owner lookups | via `autoIndex` only | install via script |
| files | `uploadIdempotencyKey_1` | `{uploadIdempotencyKey:1}` | unique, sparse | retried upload reuses one File | via `autoIndex` only | install via script |
| files | `workspace_content_sha256_unique` | `{workspaceId:1, contentSha256:1}` | unique, partial `{contentSha256:{$type:"string"}}` | duplicate-upload prevention per workspace | via `autoIndex` only | install via script (duplicate pre-check) |
| revokedsessions | `expiresAt_1` | `{expiresAt:1}` | `expireAfterSeconds: 0` | TTL removal of expired revocations | via `autoIndex` only | install via script |

---

## 4. Changes implemented

| Step | Change | Status |
|---|---|---|
| 1 | **Backend production route allowlist** (`app/core/production.py`, wired into `app/main.py`). With `ENVIRONMENT=production`, only Team 4C's service-token routes and `/healthz` are served; everything else returns 404 before body read (fails closed). `GET /api/v1/sessions/{id}/history` is allowed only **with** an `Authorization` header (still token-verified). Docs and OpenAPI are disabled. Production refuses to start without a valid JWKS and issuer, or with `STORAGE_MODE=demo`. Development is unchanged; `LEGACY_WORKBENCH_ENABLED=false` can hide the workbench in development and is ignored in production. No shared password added; no Team 4AB AI/RAG logic changed | Verified locally |
| 2 | **Frontend binding:** `npm run start:prod` = `next start --hostname 127.0.0.1`. External launcher changed to `next start --hostname 127.0.0.1 -p 3000` | Verified locally (script); launcher edit **not executed end to end** |
| 3 | **Frontend production env validation** (`instrumentation.ts` → `lib/productionEnv.ts`). Runs at server start on the Node runtime only, never during build. Requires `MONGODB_URI`, `AUTH_SECRET` (at least 32 chars), https `AUTH_URL` (loopback http allowed), `USE_MOCK_TEAM_A/B="false"`, `TEAM_A/B_API_URL` (https, or http to loopback), and `SERVICE_JWT_*` (private key import-checked; TTL 30–300). Rejects a set `STORAGE_PROVIDER`. Warns about local-disk uploads. Exits with code 1; prints names, never values | Verified locally |
| 4 | **HSTS / TLS.** Primary: at the TLS proxy (Caddy and nginx templates documented). Optional app-level `HSTS_MAX_AGE` (1–63072000), read at **build time**, sent only with an https `AUTH_URL`. No `includeSubDomains` or `preload`. Ramp 300 → 86400 → 31536000 | App-level verified locally; proxy/TLS **not verified in real hosting** |
| 5 | **MongoDB index script** (`lib/requiredIndexes.ts`, `scripts/ensure-indexes.ts`). `--check` verifies only; default installs missing indexes then verifies. Compares key order and options. Reports incompatible indexes without dropping them. Pre-checks for duplicates before creating unique indexes. Never drops, modifies, deletes or updates. No `syncIndexes()`; models not imported. Reads `MONGODB_URI` from the process environment only; optional `--expect-db` guard | Verified on temporary MongoDB |
| 6 | **Revocation TTL margin:** records live until token `exp` **+ 1 hour** (`REVOCATION_RETENTION_MARGIN_SECONDS`) | Verified locally (unit test and stored value) |
| 7 | **Health endpoints:** backend `GET /healthz` → `{"status":"ok"}`; frontend `GET /api/health` (liveness) and `GET /api/health?ready=1` (MongoDB ping, cached 5 s, 503 `{"status":"unavailable"}`) | Verified locally |
| 8 | **Multi-process revocation verification:** 3 `next start` processes, shared temporary MongoDB, TCP fault proxy | Verified locally (one host) |
| 9 | **Deployment documentation** (`docs/Team4C_Production_Deployment_Hardening.md`) plus evidence folder | Complete |

### 4.1 Backend production allowlist

| Method | Path | Authentication |
|---|---|---|
| GET | `/healthz` | none (returns only `{"status":"ok"}`) |
| POST | `/v1/ingest` | `team4a-ingestion` service token |
| GET | `/v1/ingest/jobs/{id}` | `team4a-ingestion` service token |
| DELETE | `/v1/documents/{id}` | `team4a-ingestion` service token |
| POST | `/api/v1/query` | `team4b-query` service token |
| POST | `/api/v1/query/stream` | `team4b-query` service token |
| POST | `/api/v1/sessions/{id}/seed` | `team4b-query` service token |
| DELETE | `/api/v1/sessions/{id}` | `team4b-query` service token |
| GET | `/api/v1/sessions/{id}/history` | only with an `Authorization` header (verified Team 4C history); header-less legacy form blocked |

---

## 5. Files modified and why

### 5.1 Backend (repository root)

| File | Status | Why |
|---|---|---|
| `app/core/production.py` | new | Production route allowlist, blocked-route response, startup validation |
| `app/main.py` | modified (Team 4AB file already carrying Team 4C changes) | About 25 lines: call startup validation, disable docs in production, register the allowlist middleware (outermost), add `/healthz`. No AI/RAG logic changed |
| `app/core/config.py` | modified | `legacy_workbench_enabled` setting, plus a validator so an empty value means "unset" |
| `.env.example` | modified | Documents `ENVIRONMENT` production behaviour and `LEGACY_WORKBENCH_ENABLED` |
| `tests/test_production_hardening.py` | new | Negative tests for every legacy route, startup validation, development behaviour, flag parsing |

### 5.2 Frontend (`team4c/`)

| File | Status | Why |
|---|---|---|
| `instrumentation.ts` | new | Runs production env validation once at server start (Node runtime only) |
| `lib/productionEnv.ts` | new | Production env rules; exits the process on unsafe config; never prints values |
| `lib/requiredIndexes.ts` | new | Required index list and pure, non-destructive comparison logic |
| `scripts/ensure-indexes.ts` | new | Index verify/install CLI |
| `app/api/health/route.ts` | new | Minimal liveness/readiness endpoint |
| `lib/authCallbacks.ts` | modified | 1-hour revocation retention margin (clock-skew fix) |
| `next.config.ts` | modified | Opt-in, build-time HSTS header (https `AUTH_URL` only) |
| `package.json` | modified | `start:prod`, `db:indexes`, `db:indexes:check` scripts |
| `README.md` | modified | Corrected deployment and storage rows; documented new commands |
| `.env.example` | modified | Production rules and `HSTS_MAX_AGE` |
| `tests/unit/production-env.test.ts` | new | Env validation, exit behaviour, no value leakage |
| `tests/unit/health-api.test.ts` | new | Health endpoint responses and caching |
| `tests/unit/required-indexes.test.ts` | new | Index comparison logic, plus a drift check against the Mongoose schemas |
| `tests/unit/auth-session-revocation.test.ts` | modified | Expiry assertions updated for the new margin (they encoded the old exact-`exp` behaviour); clock-skew test added |

### 5.3 Documentation and evidence

| File | Status |
|---|---|
| `docs/Team4C_Production_Deployment_Hardening.md` | new — deployment guide (13 sections) |
| `docs/evidence/production-deployment-hardening/README.md` | new — evidence summary, index transcript, binding table |
| `docs/evidence/production-deployment-hardening/multi-process-revocation-results.json` | new — 13/13 scenario results (no secrets) |
| `docs/evidence/production-deployment-hardening/multi-process-revocation-harness.mjs` | new — revocation harness |
| `docs/evidence/production-deployment-hardening/binding-check.mjs` | new — binding, health, cookie and header probe |
| `docs/evidence/production-deployment-hardening/backend-production-check.py` | new — real uvicorn production probe |

### 5.4 Outside the repository

| File | Change |
|---|---|
| `D:\Accion-Project\.work\demo\start-demo-prod.ps1` | One line: `npx next start -p 3000` → `npx next start --hostname 127.0.0.1 -p 3000`. UTF-8 BOM and line endings preserved |
| `D:\Accion-Project\.work\demo\backup-task10-20261120-014256\start-demo-prod.ps1` | Unmodified original. SHA-256 matched at copy time: `62ACB738631FA75E8B8C9A948D915DD0C6D185850F85E77460494292CB5436BD` |

---

## 6. Security improvements

| Improvement | Effect |
|---|---|
| Fail-closed backend allowlist | Legacy workbench routes cannot expose data or internal resources in production, even with a valid token. New routes are unreachable until listed |
| Blocked before body read | Blocked requests cost nothing (a 32 MiB body returns 404, not 413) |
| Docs and OpenAPI disabled in production | No schema disclosure |
| Backend startup validation | No running-but-503 backend without keys; no in-memory `demo` storage in production |
| No silent mocks | `USE_MOCK_TEAM_A/B` must be `"false"` in production |
| https `AUTH_URL` required | Auth.js builds URLs from `AUTH_URL` and ignores `X-Forwarded-Host`/`-Proto`; cookies become `__Secure-`/`__Host-` with `Secure` |
| Strong `AUTH_SECRET` required | At least 32 characters |
| No secret leakage at startup | Messages name variables only (canary tests on both services) |
| Minimal health endpoints | Only `ok`/`unavailable`; the config-exposing `/api/v1/foundation` is not served in production |
| Clock-skew-safe revocation | Records outlive tokens by 1 hour |
| Loopback binding | Frontend and backend unreachable from the LAN |
| Opt-in HSTS | Only with an https `AUTH_URL`; no `includeSubDomains` or `preload` |
| Non-destructive index tooling | No `syncIndexes()`, drops or document changes; incompatibilities reported for human review |

---

## 7. Backend test results

| Command / check | Result |
|---|---|
| `.venv/Scripts/python.exe -m pytest tests/test_production_hardening.py -q` (first run) | **81 passed, 1 skipped** |
| Same file after adding flag-parsing tests (total) | **85 passed, 1 skipped**. The skip is intentional: the header-bearing history form is the allowlisted Team 4C route |
| `.venv/Scripts/python.exe -m pytest -q` (full suite) | **798 passed, 5 skipped, 8 xfailed, 0 failed**, 1 warning (anyio deprecation), 154.96 s. One skip is the intentional one above; the xfails were not added in this task. For reference, Task 9 recorded 690 passed, 4 skipped |

### 7.1 Real backend under uvicorn (`ENVIRONMENT=production`, throwaway JWKS, scratch data dirs)

| Check | Result |
|---|---|
| Start without service keys | Exit **1**; `ProductionConfigError: unsafe production configuration: SERVICE_JWT_JWKS_FILE and SERVICE_JWT_ISSUER must name a valid public JWKS and issuer` (no values) |
| Reachability | loopback: reachable; LAN #1: unreachable; LAN #2: unreachable |
| `GET /healthz` | 200 `{"status":"ok"}` |
| `GET /api/v1/foundation`, `GET /docs`, `GET /openapi.json`, `GET /`, `POST /api/v1/chat`, `GET /api/v1/documents/storage`, `POST /api/v1/sessions` | 404 `{"error":{"code":"not_found",…}}` |
| `POST /api/v1/query`, `POST /v1/ingest` (no token) | 401 `{"error":{"code":"unauthorized",…}}` |
| Repository `data/` | Not used (scratch directories only) |

---

## 8. Frontend test results

| Command | Result |
|---|---|
| `npx vitest run tests/unit/production-env.test.ts tests/unit/health-api.test.ts tests/unit/auth-session-revocation.test.ts` | 3 files, **42 passed** |
| `npx vitest run tests/unit/required-indexes.test.ts` | **10 passed** (includes the schema drift check) |
| `npx vitest run` (full suite) | **91 files passed, 1,147/1,147 tests passed** (Task 9: 1,104) |
| `npx tsc --noEmit` | exit 0 |
| `npx eslint` on all changed/new frontend files | exit 0 (clean) |
| `npm run lint` (whole project) | 12 problems (9 errors, 3 warnings), **all pre-existing in files not touched by Task 10**: `tests/unit/m5-conversations-route.test.ts` (3 × no-explicit-any), `tests/unit/m5-ragSession.test.ts` (6 × no-explicit-any), `components/chat/ChatPanel.tsx`, `services/teamA/client.ts`, `tests/unit/useSourceScope.test.tsx` (warnings) |

---

## 9. Production build result

Builds ran in a copy at `D:\Accion-Project\.work\prod\team4c-t10` with a `node_modules` junction, so the development `.next` stayed untouched. The copy was removed afterwards.

| Build / run | Result |
|---|---|
| `npx next build --webpack` (the build used by the documented launcher and Task 9) | **exit 0**; compiled, TypeScript passed, 10/10 static pages; `/api/health` present |
| `HSTS_MAX_AGE=300 AUTH_URL=https://educopilot.example.org npx next build --webpack` | **exit 0** |
| `npm run build` (Turbopack) | **Not verified.** Turbopack refused the junctioned `node_modules` ("Symlink … points out of the filesystem root"). This is a limit of the copy method, not a code failure |
| `next start` with unsafe env, no requests sent | Exited at boot with **code 1**; listed 10 problems by variable name; canary value absent from output |
| `next start` with valid throwaway config | Logged `[startup] production configuration validated` and the local-disk warning |
| `GET /api/health` / `GET /api/health?ready=1` | 200 `{"status":"ok"}` / 200 `{"status":"ok"}` |
| Headers, default build | No `Strict-Transport-Security`; CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy present; no `X-Powered-By` |
| Headers, HSTS build | `Strict-Transport-Security: max-age=300` (no `includeSubDomains` or `preload`) |
| Cookies, https `AUTH_URL` | `__Host-authjs.csrf-token` and `__Secure-authjs.callback-url`: `Path, HttpOnly, Secure, SameSite` |
| Cookies, loopback http `AUTH_URL` | `authjs.csrf-token` and `authjs.callback-url`: `Path, HttpOnly, SameSite` (no `Secure`; expected for local runs) |

### 9.1 Listening-interface verification

`Get-NetTCPConnection` and `netstat` could not list these listeners from the sandboxed shell, so reachability was tested from every non-loopback IPv4 address (the same method as Task 9).

| Command | Loopback | LAN address #1 | LAN address #2 |
|---|---|---|---|
| `npm run start:prod` (`next start --hostname 127.0.0.1`) | reachable (200) | **unreachable** | **unreachable** |
| `npm run start` (Next.js default; before-behaviour reference) | reachable (200) | reachable (200) | reachable (200) |
| Backend `uvicorn --host 127.0.0.1`, `ENVIRONMENT=production` | reachable | unreachable | unreachable |

---

## 10. MongoDB index verification

This section covers two separate activities:
- **Install and behaviour tests on a temporary MongoDB** (table below). These exercised every mode of the script, including index creation and the hostile-database cases, on throwaway databases.
- **A read-only verification of the real EduCopilot database** (§10.1). This ran in verification-only mode and changed nothing.

All runs in the table below used a **temporary** MongoDB 8.0 instance. Before testing it was verified to be on port `27199`, bind IP `127.0.0.1`, with dbPath in the session scratch directory and only system databases present. The existing MongoDB service and project data were never used. The instance was shut down cleanly (exit code 0, "mongod shutdown complete"), and only its scratch data was deleted afterwards.

| Run | Database | Result |
|---|---|---|
| `npx tsx scripts/ensure-indexes.ts --check` on empty database | `t10_idx` | 10 × MISSING, exit 1 |
| install (`--expect-db t10_idx`) | `t10_idx` | 10 × CREATED, exit 0 |
| install again | `t10_idx` | 10 × OK (idempotent), exit 0 |
| `--check` | `t10_idx` | 10 × OK, exit 0 |
| `--check --expect-db educopilot` | `t10_idx` | refused, exit 2 |
| unreachable URI containing credentials | — | "Cannot connect to MongoDB with MONGODB_URI…" (no URI printed), exit 2 |
| `MONGODB_URI` unset | — | clear message, exit 2 |
| install over a hostile database | `t10_idx_bad` | see below; exit 1 |

**Hostile database setup:** non-unique `users.email_1` with duplicate emails; `revokedsessions.expiresAt_1` with TTL 3600; two files with the same `contentSha256` in one workspace; two files with no hash.

**Outcome:**
- `users.email_1`: **INCOMPATIBLE** ("same key, different unique"), left non-unique.
- `revokedsessions.expiresAt_1`: **INCOMPATIBLE** ("same key, different expireAfterSeconds"), left at 3600.
- `files.workspace_content_sha256_unique`: **FAIL** ("1 group(s) of duplicate documents exist; resolve them first (nothing was changed)"). The hash-less files were correctly not counted.
- The other 7 indexes: CREATED.
- Document counts unchanged before and after (users 2, files 4). Nothing dropped.

**Schema drift check:** `tests/unit/required-indexes.test.ts` confirms `REQUIRED_INDEXES` exactly matches the indexes declared by the six Mongoose schemas.

The temporary-MongoDB runs above did not touch the real project database. That database was checked separately, read-only, as described in §10.1.

### 10.1 Real EduCopilot database: read-only index verification

**Verification target**

| Item | Value |
|---|---|
| Database | `edu-copilot-team-c` |
| Host | `localhost` |
| Configuration source | `MONGODB_URI` in `D:\Accion-Project\team4c\.env`, read into memory only |
| Working directory | `D:\Accion-Project\integration\team4c` |

The URI and credentials were never printed or exposed. Before the command ran, the URI was parsed locally to confirm the scheme was `mongodb://`, the only host was `localhost` and the database name was exactly `edu-copilot-team-c`. The value was then set temporarily as `$env:MONGODB_URI` for the npm child process.

**Command executed successfully**

```powershell
npm run db:indexes:check '--' --expect-db edu-copilot-team-c
```

- npm echoed `tsx scripts/ensure-indexes.ts --check --expect-db edu-copilot-team-c`, so the quoted `--` passed `--expect-db` through to the script. In Windows PowerShell 5.1, an unquoted `--` is removed before npm runs, and npm then treats `--expect-db` as its own option. An earlier attempt with the unquoted form ran without the script's guard; only the local pre-check protected that run.
- The script's database-name guard passed. The script exits with code 2 and "Refusing to run…" on a mismatch; it did not refuse.
- Verification-only mode was used. The script printed `mode: verify only (no changes)`.
- Exit code: **0** (`result: all required indexes present`).

**Actual results: 10/10 indexes OK**

| # | Index | Result |
|---|---|---|
| 1 | `users.email_1` | OK |
| 2 | `workspaces.userId_1` | OK |
| 3 | `conversations.workspaceId_1` | OK |
| 4 | `conversations.ragSessionId_1` | OK |
| 5 | `messages.conversationId_1` | OK |
| 6 | `files.workspaceId_1` | OK |
| 7 | `files.userId_1` | OK |
| 8 | `files.uploadIdempotencyKey_1` | OK |
| 9 | `files.workspace_content_sha256_unique` | OK |
| 10 | `revokedsessions.expiresAt_1` | OK |

No missing or incompatible indexes were found, so no install run (`npm run db:indexes`) is needed. In verification-only mode the script only lists existing indexes and compares their keys and options. **It does not run the duplicate-document pre-check**, which belongs to the install path, so no duplicate-document check was performed on the real database.

**Safety and cleanup**
- MongoDB was already running and reachable. It was not started or restarted.
- No indexes or documents were created, modified or deleted.
- The temporary `$env:MONGODB_URI` value was removed afterwards, and its removal was confirmed.
- No application files or database configuration were changed during verification.
- No Git operations were performed.

---

## 11. Multi-instance session revocation verification

**Topology:** 3 separate `next start` processes (production webpack build) on one Windows host at `127.0.0.1:3101`, `:3102` and `:3103`. One shared public origin (`AUTH_URL=http://localhost:3100`). One shared temporary MongoDB 8.0 (`127.0.0.1:27199`) behind a toggleable TCP fault proxy (`127.0.0.1:27299`). Throwaway secrets generated in memory. **This is not a load balancer, not separate hosts and not a replica-set failover test.**

**Result: 13/13 scenarios passed.**

| ID | Scenario | Result |
|---|---|---|
| S1 | Instance A issues a session | PASS — `sessionUser: true`, `/api/workspaces` 200 |
| S2 | Instance B accepts A's valid session | PASS — true / 200 |
| S3 | Instance A logs out (revocation written to shared MongoDB) | PASS — 302, cookie cleared |
| S4 | Instance B rejects the logged-out session (stale cookie copy replayed) | PASS — false / 401 |
| S5 | Instance A restarts: B still rejects; restarted A (empty memory) rejects | PASS — both false / 401 |
| S6a | Second session valid on B before the outage | PASS — true / 200 |
| S6b | Logout on A while MongoDB is unreachable still completes | PASS — 302, cookie cleared, about 5.0 s |
| S6c | During the outage, A (which handled the logout) rejects the stale copy | PASS — false / 401 |
| S6d | During the outage, B cannot read the revocation; no data is served | PASS — `/api/workspaces` 500 (**known limit:** B's `/api/auth/session` still reported a user) |
| S7 | After MongoDB recovers, A's queued revocation is written and B rejects | PASS — false / 401 |
| S8 | A newly started instance C rejects both logged-out sessions | PASS — false / 401 for both |
| S9 | Control: an unrelated, not-logged-out session stays valid on A, B and C | PASS — true / 200 on all three |
| S10 | Documented limit: logout during an outage on an instance that stops before recovery | PASS as a limit confirmation — **revocation lost; B accepted the stale copy (true / 200)** |

**Additional checks:**
- Stored `revokedsessions` records expire at about 720.98 h from check time, i.e. the 30-day token lifetime plus the 1-hour margin, minus elapsed time. The TTL index is `expiresAt_1` with `expireAfterSeconds: 0`.
- Only 2 revocation records existed after the run (S3 and S7). The S10 revocation was lost, as expected.
- An instance-log leak scan for JWT, session-cookie, CSRF, private-key, MongoDB-URI and synthetic-email patterns found **0 matches** in all 4 logs.

**Three-process revocation limitations (confirmed):**
1. While MongoDB is unreachable, **other** instances cannot read a new revocation. `/api/auth/session` still reports the user (it fails open for a `sid` it cannot check). Data routes fail because they need MongoDB.
2. If the instance that queued a revocation **stops before MongoDB recovers**, the revocation is lost. The stale cookie copy then works until the token expires (default 30 days).
3. All processes ran on one host, so clock skew between hosts was **not** exercised live. The 1-hour margin is covered by a unit test.

---

## 12. Hosting configuration still required

These are **not verified**. They require the real hosting environment.

| Requirement | Category |
|---|---|
| Real domain and TLS certificate | Requires external infrastructure |
| TLS reverse proxy (Caddy or nginx templates in the deployment guide §5) targeting only `127.0.0.1:3000` | Requires external infrastructure |
| HTTP → HTTPS redirect | Requires external infrastructure |
| Firewall: only 80/443 public; 3000 and 8001 never exposed | Requires external infrastructure |
| HSTS at the proxy, ramp `300` → `86400` → `31536000`; no `includeSubDomains`/`preload` until every subdomain is verified | Not verified in real hosting |
| `AUTH_URL` set to the public https origin; `AUTH_TRUSTED_PROXY_HOPS=1` behind one proxy | Not verified in real hosting |
| NTP clock synchronisation on the host(s) | Requires external infrastructure |
| Service manager (systemd, NSSM or Task Scheduler) with restart-on-failure | Requires external infrastructure |
| Backups of MongoDB, `team4c/.local-uploads`, `data/qdrant`, `data/ingest` | Requires external infrastructure |
| Index check on the real database (`npm run db:indexes:check '--' --expect-db edu-copilot-team-c`) | **Done:** 10/10 OK, exit 0, read-only (§10.1). Install (`npm run db:indexes`) not needed. Re-run the check on any new or migrated production database |
| The HTTPS verification checklist (deployment guide §5) | Not yet run |

---

## 13. Known limitations

- **Single instance only.** Local-disk uploads, in-memory rate limiters (auth, chat, network-check), the backend's in-memory replay cache and RAG session store, and embedded Qdrant all block horizontal scaling.
- **Revocation edge cases** (§11): fails open for unknown `sid`s during a MongoDB outage; a queued revocation is lost if its instance stops before recovery.
- **Demo launcher backend still runs in development mode** on loopback. The launcher waits for `/api/v1/foundation`, which production no longer serves, so switching it needs two more launcher edits. These were not made, to respect the "minimal change" condition.
- **Edited launcher not run end to end,** because it targets the real MongoDB and Ollama. Only true/false checks were run, confirming its existing secrets satisfy the new validator (`AUTH_SECRET` present and at least 32 characters, `MONGODB_URI` scheme valid, service key is PKCS8 ES256). No values were printed.
- **HSTS is set at build time.** The build-time and runtime `AUTH_URL` must match. Browsers ignore HSTS received over plain http.
- **Turbopack production build** (`npm run build`) not verified (§9).
- **No object storage provider** is implemented; production refuses a set `STORAGE_PROVIDER`.

---

## 14. Remaining risks

| Risk | Severity | Mitigation / owner |
|---|---|---|
| TLS/proxy misconfiguration on the real host | High until verified | Run the HTTPS checklist; Team 4C ops |
| Revocation lost if an instance stops during a MongoDB outage | Medium | Documented; keep MongoDB highly available; Team 4C |
| Session appears valid on other instances during an outage (no data served) | Low–Medium | Documented; data routes fail without MongoDB |
| Scale-out attempted despite single-instance constraints | High if attempted | Run one instance per service; object storage and shared stores needed first |
| Real database has duplicates or incompatible indexes | Low: read-only check passed on `edu-copilot-team-c` with 10/10 OK and no incompatibilities (§10.1). The unique indexes being present means MongoDB is enforcing uniqueness on that database | Re-run `db:indexes:check` (read-only) on any other or migrated database; resolve manually |
| Demo launcher backend in development mode | Low (loopback only) | Switch to production mode in a follow-up |
| Pre-existing project lint errors | Low | Out of Task 10 scope |
| Turbopack build path unverified | Low | Use the verified `next build --webpack`, or verify Turbopack in place |

---

## 15. Production readiness verdict

| Category | Items |
|---|---|
| **Implemented and verified locally** | Backend production allowlist and startup validation; loopback frontend binding (`start:prod`); frontend production env validation; health endpoints; index verify/install script (temporary MongoDB); real project database index check (`edu-copilot-team-c`, read-only, 10/10 OK, §10.1); revocation TTL margin; 3-process revocation behaviour; app-level HSTS and secure cookies with an https `AUTH_URL` |
| **Implemented but not verified in real hosting** | HSTS and TLS behaviour behind a real proxy and domain; the external launcher change (not executed end to end) |
| **Requires external infrastructure** | TLS certificate, reverse proxy, firewall, real load balancer or multi-host deployment, MongoDB high availability, backups, object storage for scale-out |
| **Not implemented** | Shared (cross-instance) rate limiting; fail-closed revocation during MongoDB outages; object storage provider |

**Verdict:** EduCopilot is **ready for a controlled, single-host deployment** once the hosting requirements in §12 are completed and verified. It is **not ready for unrestricted public production**: TLS, the real hosting platform and genuine load-balancer behaviour remain unverified. The real project database's index check has now passed (10/10 OK, read-only, §10.1), so indexes are no longer an open item for this database.

---

## 16. Recommended next Team 4C task

**Staging deployment on the real target host:**
1. Install the TLS reverse proxy and certificate; run the HTTPS verification checklist.
2. ~~Run `npm run db:indexes:check` (read-only) on the real database~~. **Done** for `edu-copilot-team-c`: 10/10 OK (§10.1). If the target host uses a different or migrated database, run `npm run db:indexes:check '--' --expect-db <db>` there first, resolve any issues, then `npm run db:indexes`.
3. Run the deployment smoke test (sign up, log in, upload, cited answer, logout, stale-cookie rejection).
4. Switch the demo launcher's backend to `ENVIRONMENT=production` (readiness check on `/healthz`).

The **final overall project documentation and handover remains the last major project task.**

---

### Appendix — cleanup performed

| Resource | Outcome |
|---|---|
| Temporary `mongod` (127.0.0.1:27199) | Clean shutdown (exit 0); scratch data deleted after confirming the process stopped |
| Existing MongoDB service | Untouched; confirmed `RUNNING` |
| Build copy `.work\prod\team4c-t10` | Junction removed first (target verified intact), then copy deleted |
| Test servers | Two orphaned `next start` processes from the binding check (spawned through `npm`, survived `taskkill` of `cmd.exe`) were identified by command line and stopped; a port sweep of all test ports found none open |
| Git | No staging, commits, pushes, stashes, resets or branch switches |
