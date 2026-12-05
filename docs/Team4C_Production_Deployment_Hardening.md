# EduCopilot — Production Deployment Hardening (Team 4C, Task 10)

Status: implemented and verified **locally** (single Windows host, loopback, temporary MongoDB). TLS, the
real reverse proxy, the real hosting platform and a real load balancer have **not** been verified. See
§13 before calling any deployment "production".

This document covers deployment only. It is not the final project handover.

---

## 1. Production architecture (current target)

The code supports exactly one shape: **one host**, both services on loopback, with a TLS reverse proxy in front.

```
Internet ──HTTPS:443──► TLS reverse proxy (Caddy / nginx)   ← certificate, HTTP→HTTPS redirect, HSTS
                           │  proxies to http://127.0.0.1:3000 only
                           ▼
                        Next.js 16 (team4c)  `npm run start:prod`  → 127.0.0.1:3000
                           │  Auth.js JWT session cookie (__Secure- when AUTH_URL is https)
                           ├──► MongoDB (users, workspaces, conversations, messages, files, revokedsessions)
                           ├──► local disk  team4c/.local-uploads   (uploaded PDFs)
                           └──ES256 service JWT──► FastAPI backend  uvicorn → 127.0.0.1:8001   ENVIRONMENT=production
                                                      ├─ embedded Qdrant on disk (one process only)
                                                      ├─ Ollama 127.0.0.1:11434 (answers + embeddings)
                                                      └─ fetches uploaded PDFs back from Next.js
                                                         (capability URL; INGEST_ALLOWED_ORIGINS)
```

Why not Vercel, serverless or several app instances?
- Uploads live on the frontend host's local disk. No object-storage provider is implemented.
- The backend runs as one long-lived process. It holds embedded Qdrant, an in-memory replay cache and an in-memory RAG session store.

The browser never talks to the backend. Only the Next.js server calls it, with a short-lived ES256 token.

If a platform requires the frontend to listen on a non-loopback interface, start it with `npx next start --hostname <address>` instead of `start:prod`. Then make sure the platform's network rules allow only the proxy or load balancer to reach that port. The backend must stay on loopback or a private network.

## 2. Required environment variables (names only)

### Frontend (`team4c`, process environment or `.env.local`)

| Variable | Production rule (enforced at start by `lib/productionEnv.ts`) |
|---|---|
| `NODE_ENV` | `production` (set by `next start`) |
| `MONGODB_URI` | required; `mongodb://` or `mongodb+srv://` |
| `AUTH_SECRET` | required; at least 32 characters (`npx auth secret`) |
| `AUTH_URL` | required; the public **https** origin, origin only. Plain http is allowed only for loopback (local production smoke runs) |
| `AUTH_TRUST_HOST` | `true`. Harmless once `AUTH_URL` is set, because Auth.js then builds every URL from `AUTH_URL` and ignores `X-Forwarded-Host` and `X-Forwarded-Proto` |
| `USE_MOCK_TEAM_A`, `USE_MOCK_TEAM_B` | must be exactly `false` (before Task 10, an unset value silently used the mocks) |
| `TEAM_A_API_URL`, `TEAM_B_API_URL` | required; https, or http to loopback (e.g. `http://127.0.0.1:8001`) |
| `SERVICE_JWT_PRIVATE_KEY` | required; PKCS8 PEM ES256 key (checked by importing it) |
| `SERVICE_JWT_KID`, `SERVICE_JWT_ISSUER` | required; must match the backend's JWKS `kid` and `SERVICE_JWT_ISSUER` |
| `SERVICE_JWT_TTL_SECONDS` | optional; 30–300 |
| `STORAGE_PROVIDER` | must be **unset**. No provider is implemented. A warning reminds you that uploads are on local disk |
| `HSTS_MAX_AGE` | optional; see §5. If set, `AUTH_URL` must be https |
| `AUTH_TRUSTED_PROXY_HOPS` | `1` behind one reverse proxy that appends `X-Forwarded-For`, otherwise `0` |
| `AUTH_*_LIMIT`, `CHAT_RATE_LIMIT_PER_MINUTE`, `NETWORK_CHECK_*` | optional rate limits (per process) |

When a rule fails, the server prints `[startup] refusing to start: unsafe production configuration` with a list of variable **names** and exits with code 1. It never prints values. Tests confirm this with canary values, and so did a real `next start` run.

### Backend (repository root, process environment or `.env`)

| Variable | Production rule (enforced at start by `app/core/production.py`) |
|---|---|
| `ENVIRONMENT` | `production`: enables the route allowlist (§7) and disables `/docs`, `/redoc` and `/openapi.json` |
| `SERVICE_JWT_JWKS_FILE`, `SERVICE_JWT_ISSUER` | required. A public-only JWKS file and the issuer. Startup fails if missing or invalid |
| `STORAGE_MODE` | `local` (embedded Qdrant on disk, one worker) or `external`. `demo` is refused |
| `QDRANT_LOCAL_PATH`, `INGEST_DATA_DIR` | persistent, backed-up directories |
| `INGEST_ALLOWED_ORIGINS` | the origin the backend uses to fetch uploads (the frontend's `AUTH_URL`) |
| `OLLAMA_URL`, `OLLAMA_MODEL`, `EMBEDDING_MODEL`, `VECTOR_SIZE`, … | Team 4AB AI configuration (unchanged) |
| `LEGACY_WORKBENCH_ENABLED` | development only (`false` hides the workbench). Ignored in production |

## 3. Production installation

1. Install Node.js 20+, Python 3.11, MongoDB access, Ollama with the chosen models, and a reverse proxy.
2. Frontend: `cd team4c && npm ci && npx next build --webpack`. This is the build used and verified here; Turbopack's `npm run build` was not run in this task (see §13).
   - If you use app-level HSTS, set `HSTS_MAX_AGE` and `AUTH_URL` **for the build** as well (§5).
3. Backend: create the venv and install `requirements.txt`.
4. Put secrets in the host's secret mechanism or protected env files. Never commit them. The backend receives only the **public** JWKS.
5. Install and verify the MongoDB indexes (§4) **before** opening traffic.

## 4. MongoDB index installation and verification

Required indexes, defined in `team4c/lib/requiredIndexes.ts`. A unit test fails if this list and the Mongoose schemas ever differ.

| Collection | Name | Key | Options | Why |
|---|---|---|---|---|
| users | `email_1` | `{email:1}` | unique | one account per email (signup race) |
| workspaces | `userId_1` | `{userId:1}` | — | list a user's workspaces |
| conversations | `workspaceId_1` | `{workspaceId:1}` | — | workspace-scoped queries and cascade deletes |
| conversations | `ragSessionId_1` | `{ragSessionId:1}` | unique, sparse | a RAG session belongs to one conversation |
| messages | `conversationId_1` | `{conversationId:1}` | — | history and cascade deletes |
| files | `workspaceId_1` | `{workspaceId:1}` | — | workspace-scoped queries |
| files | `userId_1` | `{userId:1}` | — | owner lookups |
| files | `uploadIdempotencyKey_1` | `{uploadIdempotencyKey:1}` | unique, sparse | retried upload reuses its File |
| files | `workspace_content_sha256_unique` | `{workspaceId:1, contentSha256:1}` | unique, partial `{contentSha256:{$type:"string"}}` | duplicate-upload prevention |
| revokedsessions | `expiresAt_1` | `{expiresAt:1}` | `expireAfterSeconds: 0` | TTL removal of expired revocations |

Mongoose `autoIndex` may create these in the background, but it fails **silently** (for example, when duplicates exist). Do not rely on it. Use the script:

```bash
cd team4c
# MONGODB_URI must be in the process environment; the script does not read .env files.
npm run db:indexes:check -- --expect-db <database-name>   # verify only, changes nothing
npm run db:indexes       -- --expect-db <database-name>   # create MISSING indexes, then verify
```

- Exit codes: `0` means all present and compatible. `1` means something is missing, incompatible or failed. `2` means it cannot run (no URI, unreachable, or wrong `--expect-db`).
- It never drops, rebuilds or modifies an index, and never deletes or updates a document. It does not use `syncIndexes()`.
- If an existing index has the same key with different options (or the same name with a different key), it is reported as **INCOMPATIBLE** and left alone. Resolve it manually, during a maintenance window.
- Before creating a unique index, it counts duplicate groups and refuses with a clear message. It prints no document values.
- It is idempotent: a second run reports `OK` for everything.

## 5. HTTPS / TLS and HSTS

**TLS terminates at the reverse proxy.** The application cannot obtain or serve a certificate itself.

**Caddy (automatic certificates):**
```caddy
educopilot.example.org {
    encode zstd gzip
    header Strict-Transport-Security "max-age=300"      # raise to 31536000 after verification
    reverse_proxy 127.0.0.1:3000
    request_body { max_size 60MB }
}
```
Caddy redirects HTTP to HTTPS automatically. It also sets `X-Forwarded-For` and `X-Forwarded-Proto`, replacing any values the client sent.

**nginx:**
```nginx
server { listen 80; server_name educopilot.example.org; return 301 https://$host$request_uri; }
server {
    listen 443 ssl http2;
    server_name educopilot.example.org;
    ssl_certificate     /etc/letsencrypt/live/educopilot.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/educopilot.example.org/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=300" always;   # raise after verification
    client_max_body_size 60m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;        # overwrite, never append client values
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;                                  # streamed chat answers
        proxy_read_timeout 300s;
    }
}
```
Do **not** proxy the backend (`:8001`) publicly.

**Forwarded headers.**
- Auth.js ignores `X-Forwarded-Host`/`-Proto` because `AUTH_URL` is set and validated.
- The rate limiters use `X-Forwarded-For` only as described by `AUTH_TRUSTED_PROXY_HOPS`. Set it to `1` behind one proxy.
- The backend trusts no forwarded headers.

**Cookies.** With an https `AUTH_URL`, Auth.js uses `__Secure-`/`__Host-` cookies with `Secure; HttpOnly; SameSite=Lax`. This was verified on `next start`. With loopback http, the cookies are not `Secure`, which is expected for local smoke runs only.

**HSTS.**
- The primary place for HSTS is the proxy.
- An optional app-level header: set `HSTS_MAX_AGE` (1–63072000) **at build time** with an https `AUTH_URL`. Next.js compiles headers into the build, so the build-time values decide whether the header is sent. Browsers ignore HSTS received over plain http.
- No `includeSubDomains` and no `preload` until every subdomain has been verified for HTTPS.
- Ramp: `300` → verify → `86400` → `31536000`.

**HTTPS verification checklist (on the real host):**
1. `curl -I http://<domain>/` returns 301/308 to `https://`.
2. `curl -I https://<domain>/login` has a valid certificate chain and exactly one `Strict-Transport-Security` header with the intended max-age.
3. After login, browser devtools show the session cookie as `__Secure-authjs.session-token` with `Secure`, `HttpOnly` and `SameSite=Lax`.
4. `https://<domain>:3000` and `:8001` are not reachable from outside the host.
5. `https://<domain>/api/health` returns `{"status":"ok"}`.
6. SSL Labs (or similar) rates the configuration A or better, with no TLS 1.0/1.1.

## 6. Reverse proxy configuration

See §5. Requirements:
- The proxy targets only `127.0.0.1:3000`.
- It overwrites `X-Forwarded-For` rather than appending client values.
- The body limit is at least the 50 MB PDF limit.
- Response buffering is off for streamed answers.
- The read timeout is at least the generation timeout.

## 7. Backend route protection

With `ENVIRONMENT=production`, the backend serves **only** these routes (`app/core/production.py`):

| Method | Path | Auth |
|---|---|---|
| GET | `/healthz` | none (returns only `{"status":"ok"}`) |
| POST | `/v1/ingest` | `team4a-ingestion` service token |
| GET | `/v1/ingest/jobs/{id}` | `team4a-ingestion` service token |
| DELETE | `/v1/documents/{id}` | `team4a-ingestion` service token |
| POST | `/api/v1/query`, `/api/v1/query/stream` | `team4b-query` service token |
| POST | `/api/v1/sessions/{id}/seed` | `team4b-query` service token |
| DELETE | `/api/v1/sessions/{id}` | `team4b-query` service token |
| GET | `/api/v1/sessions/{id}/history` | only **with** an `Authorization` header (verified Team 4C history); the header-less legacy form is blocked |

Everything else returns `404 {"error":{"code":"not_found",…}}` **before** any body is read or any handler runs. That covers the workbench UI, chunk upsert/search/delete, `/api/v1/chat`, document/OKF/video/YouTube ingest, legacy sessions, `/api/v1/foundation` and the API docs. Because it's an allowlist, it fails closed: a new route stays unreachable until it's listed. Development keeps the workbench. In production it cannot be re-enabled by configuration.

The backend has no CORS middleware (the browser never calls it). No shared password exists. Service tokens are ES256, last at most 300 s and are single-use, and the backend holds only public keys.

## 8. Session revocation architecture

- Each sign-in gets a random `sid` in its JWT. Logout records the `sid` in MongoDB `revokedsessions`, shared by every instance.
- The JWT callback rejects revoked or `sid`-less tokens on every instance.
- **Task 10:** records now live until the token's `exp` **plus 1 hour**. MongoDB's TTL monitor uses the database clock, while each instance checks `exp` with its own clock. The margin stops an instance whose clock runs behind from accepting a logged-out token after its record was deleted.
- If MongoDB is unreachable during logout, the logging-out instance rejects the session from memory, queues the write, and writes it once MongoDB is reachable again.
- Known limits:
  - While MongoDB is down, *other* instances cannot read the revocation. `/api/auth/session` still reports the user, but no data is served (data routes need MongoDB and return 500).
  - If the instance that queued a revocation **stops before MongoDB recovers**, the revocation is lost. The stale cookie copy then works until the token expires (default 30 days).
- Keep host clocks NTP-synchronised.

## 9. Health checks

| Endpoint | Meaning | Body |
|---|---|---|
| frontend `GET /api/health` | liveness | `{"status":"ok"}` |
| frontend `GET /api/health?ready=1` | readiness (MongoDB ping, cached 5 s) | `{"status":"ok"}` / 503 `{"status":"unavailable"}` |
| backend `GET /healthz` | liveness | `{"status":"ok"}` |

None of them reveal versions, configuration, hostnames or errors. `/api/v1/foundation`, which exposed configuration, is not served in production.

## 10. Startup and shutdown

Start the backend first, then the frontend, from a service manager (systemd, NSSM or Windows Task Scheduler) with restart-on-failure:

```bash
# backend (repository root); ONE worker only (embedded Qdrant, in-memory replay cache)
ENVIRONMENT=production .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8001 --workers 1
# frontend
cd team4c && PORT=3000 npm run start:prod        # = next start --hostname 127.0.0.1
```

- **Shutdown:** stop the proxy (or drain it), then the frontend, then the backend. On Windows, stop the backend by matching the `uvicorn app.main:app` command line. The venv launcher stub spawns a child interpreter that holds the Qdrant lock (Task 9 PM6).
- **Local demo:** `.work\demo\start-demo-prod.ps1` now runs `next start --hostname 127.0.0.1 -p 3000`. Its backend still runs in development mode on loopback, because the launcher waits for `/api/v1/foundation`, which is not served in production.

## 11. Deployment verification

1. `npm run db:indexes:check -- --expect-db <db>` → exit 0.
2. Frontend logs show `[startup] production configuration validated` (and the local-disk warning).
3. `curl http://127.0.0.1:8001/healthz` → `{"status":"ok"}`. `curl http://127.0.0.1:8001/api/v1/foundation` → 404. `curl -X POST http://127.0.0.1:8001/api/v1/query` → 401.
4. From another machine, ports 3000 and 8001 are unreachable. Only 443 (and 80, which redirects) are open.
5. Run the HTTPS checklist in §5.
6. Smoke test: sign up, log in, upload a PDF, ask a question and get a cited answer, then log out. A copy of the old cookie must be rejected (`/api/workspaces` → 401).

## 12. Rollback

- Code: redeploy the previous build or commit. Every Task 10 change is additive and has no data migration.
- Indexes created by `db:indexes` are the ones the schemas already declare, so leaving them in place is safe. If one must be removed, drop that one index by name, deliberately; the script never does this.
- Revocation records with the extra hour simply expire one hour later.
- To quickly roll back the frontend's environment validation, run the previous build. Do not work around the validator by setting mock services in production.

## 13. Known limitations (not verified in this task)

- **TLS, the reverse proxy, the real domain and certificate: not verified** (no infrastructure available). The configurations in §5 are templates.
- **Load balancer and separate hosts: not verified.** Revocation was verified with 3 separate `next start` processes on one host sharing one MongoDB behind a fault proxy. That is not a load balancer, not separate machines and not a replica-set failover test.
- **Single instance only.** Local-disk uploads, in-memory rate limiters (auth/chat/network-check), the backend's in-memory replay cache and RAG session store, and embedded Qdrant all block horizontal scaling.
- **Revocation edge cases:** see §8.
- **The Turbopack production build** (`npm run build`) was not run in this task. Turbopack refuses the junctioned `node_modules` used to keep the development `.next` intact. The webpack build (`next build --webpack`) used by the documented launcher passed.
- **Backups** of MongoDB, `.local-uploads`, `data/qdrant` and `data/ingest` are a hosting responsibility and have not been set up.
