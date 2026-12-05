# EduCopilot — Final Deployment and Operations Handover

| Item | Value |
|---|---|
| Date | 2026-11-20 (Task 22) |
| Basis | [Task 21 final regression report](evidence/final-regression/Task21_Final_Integrated_Regression_and_Deployment_Report.md), [Task 10 deployment guide](Team4C_Production_Deployment_Hardening.md) and [Task 10 report](Team4C_Production_Deployment_Hardening_Report.md) |
| Scope | How to run and operate the system, what is ready and what is not. The detailed production procedures (TLS, proxy, indexes, revocation, rollback) remain in the Task 10 guide and are not repeated here |

---

## 1. Readiness summary

| Target | Status | Meaning |
|---|---|---|
| **Local demo** (one Windows machine, loopback only, the external launcher) | **Usable, with documented launcher conditions** (§3) | Both build modes build and start, the production fail-safes work, and every service is loopback-only (verified in Task 21) |
| **Public production** | **NOT READY** | The prerequisites in §4 have **not** been verified. Do not describe this system as production-ready until each item in §4 is completed and checked |

---

## 2. What was verified (Task 21, isolated environment)

| Check | Result |
|---|---|
| `npm run build` (Turbopack) and `npx next build --webpack` in `team4c` | Both exit 0 |
| `next start` smoke | `/api/health` 200, `/` 200, `/login` 200, `/signup` 200, `/dashboard` 307 to login, `/api/workspaces` 401 |
| Frontend production fail-safe | Unsafe settings → "refusing to start: unsafe production configuration", exit 1, names only |
| Backend in `ENVIRONMENT=production` (test instance, not the launcher) | `/healthz` 200; `/docs`, `/openapi.json`, `/api/v1/foundation`, legacy routes 404; protected routes 401 without a valid token |
| Network exposure | All services (demo and test) answer on loopback only; LAN addresses refused |
| Indexes | 12/12 on the **isolated** test database (verify-only mode) |
| Full student workflow in production mode | 30/30 desktop, 29/30 mobile (the failure is a backend decline) |

---

## 3. Local demo handover

### 3.1 Launcher

The demo is started by `D:\Accion-Project\.work\demo\start-demo-prod.ps1`. **This script is outside the repository** and holds real local secrets: do not commit it, copy it into evidence or print its contents. It:

- starts the backend: `uvicorn app.main:app --host 127.0.0.1 --port 8001`;
- builds the frontend with `npx next build --webpack`;
- starts it with `npx next start --hostname 127.0.0.1 -p 3000`;
- sets `AUTH_URL` and `INGEST_ALLOWED_ORIGINS` from the same `$FrontendUrl` (`http://localhost:3000`) — correct.

### 3.2 Launcher conditions (open, not changed in Tasks 21–22)

| ID | Condition | Effect | Correction (for the launcher owner) |
|---|---|---|---|
| **D-1** | The launcher starts the backend **without `ENVIRONMENT=production`** | The backend runs in development mode: API docs and legacy workbench routes are enabled, and the production startup checks are skipped. It is bound to 127.0.0.1, so it is not reachable from the network | Set `ENVIRONMENT=production` for the backend process |
| **D-2** | Its backend health check polls **`/api/v1/foundation`**, which returns **404 in production mode** | Fixing D-1 alone would make the launcher wait its full 180 s and report a failed health check | Change the health check to **`/healthz`** (returns `{"status":"ok"}` in production mode, verified) — together with D-1 |
| **D-3** | `AUTH_URL` and `INGEST_ALLOWED_ORIGINS` **must be the same origin** | A mismatch makes every ingest fail with `POST /v1/ingest 422`; uploads never reach Ready (reproduced in Task 21) | Already correct in the launcher; keep it that way |
| **D-4** | Use `http://localhost:<port>` (not `127.0.0.1`) as the local `AUTH_URL` | Next.js rewrites loopback hosts to `localhost`; with `127.0.0.1`, logout lands on `localhost` (harmless, already signed out) | Already correct in the launcher |

### 3.3 Operating the demo

| Task | How |
|---|---|
| Start | Run the launcher. Backend first, then frontend |
| Check health | `curl http://127.0.0.1:8001/healthz` (production mode) or `/api/v1/foundation` (current development mode); `curl http://localhost:3000/api/health` |
| Stop | Stop the frontend, then the backend. On Windows, match the `uvicorn app.main:app` command line: the venv launcher stub starts a child interpreter that holds the Qdrant lock |
| Data locations | MongoDB (as configured by the launcher), `team4c/.local-uploads` (PDF bytes), `data/qdrant` and `data/ingest` (backend). Back these up together |
| Run backend tests while the demo is running | Do **not** run pytest from the repository root: the demo holds the `data/qdrant` lock (71 errors). Run it from an empty working directory with `PYTHONPATH` set to the repository (Task 21 §3.2), or stop the demo first |
| Run browser tests | Use a separate stack on other ports and a separate database (as in Task 21). The repository's `playwright.config.ts` targets `localhost:3000` and would reuse the running demo |
| Logs | Frontend stdout (startup validation, local-disk warning); backend uvicorn log. Backend `logger.info` diagnostics are not written to the uvicorn log |

---

## 4. Public production prerequisites (all **not verified**)

| # | Prerequisite | Status | Where the procedure is |
|---|---|---|---|
| P-1 | HTTPS and reverse proxy (certificate, HTTP→HTTPS, HSTS, forwarded headers, body limit, unbuffered streaming) | **Not verified** (templates only) | Task 10 guide §5–§6 |
| P-2 | Production secret management (`AUTH_SECRET`, `SERVICE_JWT_PRIVATE_KEY`, MongoDB URI; storage and rotation) | **Not verified** | Task 10 guide §3 step 4 |
| P-3 | Managed MongoDB with backup and restore procedures | **Not verified** | Task 10 guide §13 |
| P-4 | **Live database index check** for the current 12 required indexes | **Not performed in Task 21.** Task 10 checked the real database read-only and found 10/10, but that was **before** Tasks 13 and 19 added `workspace_youtube_video_id_unique` and `conversation_client_message_unique` | Task 10 guide §4. The source of truth is `team4c/lib/requiredIndexes.ts` (12 indexes) |
| P-5 | Multi-instance operation and shared file storage | **Not verified, and not supported by the code:** uploads are on local disk, rate limiters and the backend session store are in memory, and Qdrant is embedded (one process) | Task 10 guide §13 |
| P-6 | Production-mode backend and a complete production launcher or service-manager setup | **Not verified.** The current launcher has D-1/D-2 | Task 10 guide §10 |
| P-7 | Monitoring, log retention, alerting | **Not set up** | — |
| P-8 | Team 4AB answer-quality findings | **Open** | Team 4AB final handover |

**Corrections to the Task 10 guide (read it with these in mind):**
- §4 lists 10 indexes. There are now **12**: add `files.workspace_youtube_video_id_unique` (`{workspaceId:1, youtubeVideoId:1}`, unique, partial on string `youtubeVideoId`, Task 13) and `messages.conversation_client_message_unique` (`{conversationId:1, clientMessageId:1}`, unique, partial on string `clientMessageId`, Task 19). `npm run db:indexes:check` already checks all 12.
- §13 says the Turbopack build was not run. **Task 21 ran it successfully** (`npm run build`, exit 0); the failure seen earlier was only caused by the junctioned `node_modules`.

---

## 5. Production deployment checklist (to be executed on the real host)

1. Complete P-1 to P-3 and P-6.
2. `npm run db:indexes:check -- --expect-db <db>` against the **real** database. Create missing indexes with `npm run db:indexes` only after approval (it never drops or rebuilds; never use `syncIndexes()`).
3. Start the backend with `ENVIRONMENT=production`, one worker. Confirm `/healthz` 200, `/api/v1/foundation` 404, `POST /api/v1/query` 401.
4. Start the frontend with `npm run start:prod`. Confirm "production configuration validated".
5. Run the HTTPS checklist (Task 10 guide §5) and the smoke test (Task 10 guide §11).
6. Confirm from another machine that only 443 (and 80 → redirect) are reachable.
7. Set up backups of MongoDB, `.local-uploads`, `data/qdrant` and `data/ingest`, and test a restore.

Until every step is recorded as passed, the deployment status remains **NOT READY**.
