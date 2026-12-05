# Team 4C — Task 9: Final Integration Regression and Production Readiness Verification

| Item | Detail |
|---|---|
| Date | 19 November 2026 (11:29–13:05 UTC) |
| Branch | `integration/4c-contract` @ `23f955e`. Nothing staged, committed, pushed, stashed, reset or cleaned. Same branch, no stash |
| Method | Real **production build** (`next build --webpack` + `next start`), started through a scratchpad copy of the documented production launcher. Integrated FastAPI backend on :8001, local MongoDB, embedded Qdrant, Ollama (`llama3:latest` answers, `all-minilm` embeddings), YouTube. Real Chromium (Playwright 1.62.1). Synthetic accounts and fictional documents only |
| Overall | **Integration is stable on the production build.** All security, isolation, database and journey checks pass. **1 new security defect** (session revocation across instances / restarts after a MongoDB outage) was found, fixed and verified live. Remaining failures are **AI answer quality** (follow-up repetition, Hindi caption copying), not integration defects. The follow-up rewrite was evaluated on the real pipeline and **not shipped** because it introduced a hallucination and a repetition regression |
| Evidence | `docs/evidence/final-integration-regression/` (SHA-256 list in `meta/SHA256SUMS.txt`). No credentials, cookies, tokens, signed URLs, keys or environment files |

## 1. Baseline and review of Tasks 1–8

- **Git.** `meta/git-status-before.txt` (47 entries) and `meta/git-status-before-all.txt` (734 paths). I recorded content hashes of all 728 modified and untracked files plus the tracked diff before starting. At the end, **726 of 728 are byte-identical**. The 2 that differ are the files I deliberately changed (§9).
- **Untouched** (verified by modification time and hash):
  - `.work` (0 files changed);
  - the backup `backups\integration-backup-20261119-005218` (0 files changed);
  - the original `team4c\.env` (last written 15 Sep);
  - `.env.local`, `AUTH_SECRET`, launchers and dependencies.
- **Reviewed:**
  - the Task 6 (backend), Task 7 (browser E2E), Task 8 (security/reliability), YouTube timestamp, workspace isolation and history restoration reports;
  - their diffs and evidence;
  - the documented launchers `.work\demo\start-demo.ps1` and `start-demo-prod.ps1` (read only).
- **Task 7/8 fixes re-checked in this task:**
  - logout revocation;
  - the refusal-citation rules (`canonical_query._declines` / `_echoes_question`, unchanged; 53 + 87 tests pass);
  - CSRF retry (D1), `sid`-less token rejection (D2), outage revocation (D3), the outage login message (D4);
  - content dedupe (D5), the sign-up 400 (D6) and YouTube transport classification (D7).

## 2. Production build and startup (priority)

| Check | Result | Evidence |
|---|---|---|
| `next build --webpack` | **Passed**: exit 0, compiled in 13.7 s, TypeScript clean, 20 routes + proxy (33 s total). Rebuilt after the §5 fix: exit 0 (31 s) | `production/P1-build-and-smoke/frontend-build.log`, `production/P4-final-build.log` |
| `next start` | **Passed**: ready in 298 ms, **bound to 127.0.0.1** (`-H 127.0.0.1`) | `logs/P1-frontend.log` |
| Backend start and health | **Passed**: `/api/v1/foundation` 200 (qdrant + redis up, persistent local mode) | `logs/P*-backend.log` |
| Documented end-to-end check (`e2e_demo.py`, output to the scratchpad) | **Passed 7/7**: sign-up, login, workspace, PDF ingest (ready, 1.4 s), chat (15.3 s), citation to page 3 | `production/P1-build-and-smoke/e2e-demo/e2e-result.json` |
| Cold start, first credentials flow | **Passed**: a cold sign-up on a fresh `next start` reached the dashboard with **one** credentials POST. The dev-server `MissingCSRF` race (Task 8 D1) does not occur in production | `prod-smoke-results.json` P1/P1b |
| Session persistence, wrong password, logout | **Passed** (P5–P7) | same |
| Cookies (http://localhost) | **Passed**: `authjs.session-token` and `authjs.csrf-token` are `HttpOnly`, `SameSite=Lax`, `Path=/`; session lifetime 30 days. `Secure` / `__Secure-` are applied by Auth.js only on https | P2 |
| Security headers (pages, API, 404) | **Passed**: CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy, Permissions-Policy, no `X-Powered-By` | P3 |
| Error responses (404 page, unknown workspace, malformed chat body) | **Passed**: short fixed messages, no stack traces or paths | P4 |
| LAN exposure | **Passed** (with `-H 127.0.0.1`): ports 3000 and 8001 are unreachable from all 3 LAN addresses | console record in this report |
| HTTPS / TLS | **Blocked**: no local TLS configuration exists (no certificate, key, mkcert or `--experimental-https` anywhere in the project, `.work` or the launchers). None was introduced (§8, requirement R1) | — |
| PDF and YouTube ingestion, chat, streaming, citations, history, isolation, deletion, error handling | **Passed** on production: student suite, project suite, journey (§6, §7) | `regression/`, `journey/` |

**Production-mode issues** (kept separate from dev-mode issues):

| # | Issue | Severity / owner |
|---|---|---|
| PM1 | The documented `start-demo-prod.ps1` runs `npx next start -p 3000` **without `-H`**, so it listens on all interfaces (Next.js default; verified by code reading, not run). With `-H 127.0.0.1` it is not reachable from the LAN (verified) | Medium for shared networks / Team 4C ops: add `-H 127.0.0.1` |
| PM2 | No `Strict-Transport-Security` header and no TLS. Cookies are therefore not `Secure` | Deployment blocker / ops (§8) |
| PM3 | 148 `ERR_ABORTED` page requests (`/`, `/dashboard`, `/workspace/<id>`) in the student run are production **RSC prefetches** cancelled by the next navigation (dev mode does not prefetch) | Benign |
| PM4 | Server log noise: every failed login prints an Auth.js `CredentialsSignin` stack trace (server side only, no credentials); Mongoose warns that the `new:` option is deprecated | Low / Team 4C |
| PM5 | Positive: **no request log** in production. 0 capability tokens, JWTs, storage paths, connection strings or keys in any of 14 production logs (§4.4) | — |
| PM6 | Ops: once, the stop logic (my copy, which uses the same logic as `stop-demo.ps1`) left the backend running. The venv `python.exe` launcher stub spawns the base interpreter, which kept the embedded-Qdrant lock. The documented script itself was not tested | Low / ops: also match `uvicorn app.main:app` by command line |

Dev-mode issues from Tasks 7–8 (dev log tokens, the dev server on the LAN, cold-start CSRF before D1) are **not** present in production mode.

## 3. Database and index verification

Read-only checks against the real local database (`edu-copilot-team-c`, MongoDB 8.2.5). Only the database name was ever printed, never the URI.

| Check | Result | Evidence |
|---|---|---|
| Index exists | **Passed**: `workspace_content_sha256_unique`, key `{workspaceId:1, contentSha256:1}`, `unique: true`, `partialFilterExpression: {contentSha256: {$type: "string"}}`. Present before and after the task. Also present: `uploadIdempotencyKey_1` (unique, sparse) and the `revokedsessions` TTL index (`expiresAt`, 0 s) | `database/index-before.json`, `index-after.json` |
| Existing data compatible | **Passed**: 0 duplicate `(workspace, hash)` groups; 0 non-string hashes. Legacy records without a hash (199 before) are not constrained (one legacy name+size duplicate group exists from before Task 8; informational) | same |
| Uniqueness and partial filter semantics | **Passed 9/9** on a **throwaway database** (`t9_index_probe_<ts>`, created and dropped by the script) with the exact production spec. Duplicate → 11000; same hash in another workspace allowed; other hash allowed; missing hash ×2 allowed; `null` hash ×2 allowed; re-insert after delete allowed | `database/index-semantics-probe.json` |
| Repeated submissions | **Passed**: 3 sequential identical uploads (the 3rd under another name) → one record (201, 200, 200 `reusedExisting`); same idempotency key → 201 then 200 | `database/run1`, `run2` (DB1, DB2) |
| Concurrent identical uploads | **Passed**: 5 simultaneous uploads → exactly **one** record (`201, 409×4`, both runs); a later identical upload → 200 reuse | DB3, DB3b |
| Same filename, different content | **Passed**: a separate record (201) | DB4 |
| Identical content in different workspaces | **Passed**: independent records; database check confirms the same hash exists once in each workspace | DB5, `run2/db-verify-live.json` |
| Deletion and retry | **Passed**: delete → re-upload the same content creates a new Ready record; a second delete of the old ID → 404. A failed upload of identical bad content is retried on the **same** record (200) and stays Failed; explicit Retry → still one record | DB6, DB6b, DB7, DB7b |
| Live database cross-check | **Passed**: every record has a 64-hex `contentSha256`, at most 1 per hash per workspace. The workspace-delete cascade leaves 0 File records | `run2/db-verify-live.json`, `run1/db-verify-after-cleanup.json` |
| Note | The app's lookup `findOne({workspaceId, contentSha256})` is served by `workspaceId_1`; the planner does not pick the partial index for an equality on an unconstrained-type field. Uniqueness is still enforced on insert. Correct; fine at this scale | probe `explainUsesIndex: false` |

**Production index (when Mongoose `autoIndex` is disabled).** The index exists in this database (created by Mongoose). For an environment without it, use this safe, non-destructive and idempotent command:

```js
// 1) pre-check: must return [] (creation fails safely with E11000 if duplicates exist)
db.files.aggregate([{ $match: { contentSha256: { $type: "string" } } },
  { $group: { _id: { w: "$workspaceId", h: "$contentSha256" }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }])
// 2) create (no-op if an identical index already exists)
db.files.createIndex({ workspaceId: 1, contentSha256: 1 },
  { name: "workspace_content_sha256_unique", unique: true, partialFilterExpression: { contentSha256: { $type: "string" } } })
```

Do **not** use Mongoose `syncIndexes()` for this: it drops indexes that are not in the schema.

## 4. Authentication and security regression

| Area | Result | Evidence |
|---|---|---|
| Cold-start login and sign-up | **Passed** (production, §2); D1 retry not needed | `prod-smoke-results.json` |
| Sign-up / login validation, duplicate e-mail, friendly errors | **Passed** (student A1–A11) | `regression/student-workflows/` |
| CSRF | **Passed**: CSRF cookie `HttpOnly`; double-submit intact; operator injection (`email[$ne]`) does not authenticate (S3) | `task8-live` S1, S3 |
| Logout race (late data response; late `/api/auth/session` refresh) | **Passed 3/3**: API 401, workspace → `/login`, stale cookie cleared | `security/logout-race/` |
| Revocation of old vs new sessions | **Passed**: logging out one session leaves the user's other session working; a new login after logout works on both instances; the old session stays rejected on both | `security/revocation/run3-P4-after-fix` M2a–c |
| Revocation during a MongoDB outage, single process | **Passed**: a logout clicked during the outage is enforced on that instance (memory) during the outage and after recovery | M3a, M4a |
| Revocation across instances and restarts after an outage | **Failed → fixed → Passed** (defect T9-D1, §5) | M4b, M5 |
| Recovery after MongoDB reconnects | **Passed**: valid sessions recover without a restart; login message during an outage: "Sign-in is temporarily unavailable…" | `security/mongo-outage/mongo-outage-final.json` |
| Cross-user workspace isolation | **Passed**: **82/82 probes, 13/13 checks** (same as Task 8) | `security/isolation/` |
| Signed capability URLs | **Passed 23/23**: valid; wrong workspace/file; expired; malformed; tampered; other secret; `alg=none`; wrong audience/issuer; missing → 401; traversal; deleted file; backend scope incl. injected foreign `document_ids`; no token → 401 | `security/capability-backend-results.json` |
| Rate limits | **Passed**: login per-email (A9) and sign-up (A11) limits with friendly messages | student |
| Error messages, XSS, headers | **Passed** (S2, S4, S5, P3, P4) | `task8-live`, prod smoke |
| Legacy Team 4AB routes | **Passed with open risk**: canonical `/api/v1/query` and `/v1/ingest` → 401 without a token. Legacy routes still answer **unauthenticated** (storage, OKF, similarity, sessions) but expose no tenant data: storage lists `collections: []`, and the legacy session route returns `exists:false, 0 turns` for a **real** tenant session ID (separate `session:` vs `tenant_session:` namespaces). A probe created one empty legacy session in the in-memory FakeRedis store (gone at backend restart) | `security/legacy-routes/` |
| Network exposure | **Passed** with localhost binding (production); see PM1 for the documented launcher; dev-server exposure stays as in Task 8 | §2 |

### 4.1 Single-process vs multi-instance revocation (what was and was not proven)

- **Tested:** two production instances (:3000 and :3001) on one machine, sharing one `AUTH_SECRET` and one MongoDB, with the frontends' MongoDB traffic through the Task 8 TCP fault proxy. The user's MongoDB service was never stopped.
- **Proven (final build):**
  - revocations made while MongoDB is up are enforced on both instances and survive a restart;
  - revocations made **during** an outage are enforced on the instance that handled the logout, and, after the fix, are written to MongoDB on recovery, so the other instance and a restarted instance reject the session too.
- **By design (Observation M3b):** *during* an outage, another instance cannot know about a revocation held in the first instance's memory. It treats a stale copy as signed in, but every data route fails (500, no data).
- **Not proven:** separate hosts behind a real load balancer; MongoDB replica-set failover; a process that stops **before** MongoDB recovers (its queued revocation is lost; documented limit).

### 4.2 Capability tokens and logs

- **Production:** no exposure. `next start` writes no request log (0 tokens in 14 logs covering hundreds of capability fetches), and the backend logs only a path hash (`source_fetch`).
- **Development:** the Task 8 risk stands (`next dev` logs request URLs including `?capability=`).
- **Residual property:** a capability is a bearer URL, reusable for its 10-minute lifetime (no consumption state in `verifyLocalStorageCapabilityToken`). It applies only to the local storage mock; a real `STORAGE_PROVIDER` never mints one.
- **Recommendation** (not implemented; preserves the frozen `file_url` contract):
  1. **Single-use capabilities:** add a `jti`, record it on the first successful 200 fetch (a MongoDB collection with TTL), reject reuse. `handOffToTeamA` already mints a fresh URL for every hand-off and retry, so retries keep working.
  2. Shorten the TTL to the ingest timeout (about 2–5 min).
  3. A header-carried token (`Authorization: Bearer` on the server-to-server fetch) would remove the token from URLs entirely, but needs a contract change with the integration backend (`source_fetch`). Use it if the contract is reopened.
  4. In dev, run `next dev -H 127.0.0.1` and treat dev logs as sensitive.

## 5. Defect found and fixed in Task 9

| # | Defect | Root cause | Owner | Fix | Before → after | Tests |
|---|---|---|---|---|---|---|
| **T9-D1** | **A logout made during a MongoDB outage was never persisted.** After recovery, another instance accepted the logged-out session with full data access (API 200), and so did the same instance after a restart | `lib/sessionRevocation.ts` (Task 8 D3) kept such revocations only in process memory, with no later write | Team 4C | Queue revocations that failed to persist. Write them as soon as MongoDB is reachable: on the next successful logout, or in the background on the next session check (at most once per 15 s, never blocking a request). Expired entries are dropped; size is capped. Remaining limit: a queue lost if the process stops before recovery | Live, two production instances: **M4b** (other instance after recovery) and **M5** (restart): authenticated + API 200 → **401 / 307 /login**. Control M5b passes in both builds. Log: 1 failed write at logout, 3 throttled retries during the outage, then written | `tests/unit/session-revocation-store.test.ts` +4. **3 of the 4 fail against the original implementation** (`security/revocation/revocation-tests-without-fix.txt`) |

Harness errors were found and discarded rather than reported as product results:
- revocation run 1: the logout helper opened `/dashboard` during the outage (a 500 page), so the sign-out was never sent; the log showed 0 "could not record" messages;
- student attempt 1: fixtures missing from the copied evidence;
- logout-race attempt 1: missing output folder;
- production build attempt 1: cross-drive junction (`production/P1-build-and-smoke/attempt1-crossdrive-harness-NOTE.md`);
- two traced-backend attempts: Qdrant lock held by an orphaned process.

The P2 suites were served by P1's still-running backend process (P2's own backend failed to start on the Qdrant lock). Its settings and key pair were identical, so the results stand; its log is `logs/P1-backend.log`.

## 6. AI answer quality (models and architecture unchanged)

The evaluation used the **real integrated pipeline** (hybrid retrieval → existing generator → citation verification) on two isolated in-memory backend instances started by `tooling/ai/ai_eval.py`:
- the **baseline** runs unmodified code;
- the **candidate** has the rewrite applied at the generator call site by `ai_eval_server.py --patched`.

Both use the same models, settings and documents (the `core-rag` PDF, two fictional PDFs and the Hindi lecture `bSrm9RXwBaI`, 1,479 Hindi caption segments). Every case ran twice. Results: `ai-quality/ai-eval.json`.

### 6.1 Follow-up repetition (`core-rag`): evaluation and decision

- Candidate (`tooling/ai/followup_rewrite.py`): for a DF-01 follow-up that asks for more detail ("say more", "explain further", "give more details", "tell me more", "elaborate", "और बताइए", "विस्तार से") **and** has a previous turn, the generator receives:
  `<follow-up>\n(Follow-up to the previous question "<anchor>". Give additional details from the evidence that the previous answer did not mention.)`
- Summaries, formats, translations, simplification, examples, subject changes and first messages are untouched; trigger unit tests: 20/20.

| Case (type) | Baseline: similarity to previous answer | Candidate | Assessment |
|---|---|---|---|
| F1 "Can you say more about that?" (core-rag) | **1.00 / 1.00** (verbatim repeat) | **0.49 / 0.49**, adds the four OS types + the deadlock definition, cited | **Improved** (2/2) |
| F2 "Explain that further." | 1.00 / 1.00 | 1.00 / 1.00 | **No effect** |
| F3 "Give more details." | 0.29 / 0.29 | 0.22 / 0.22 | Both add facts |
| F4 "Tell me more about it." | 0.83 / 0.39 | 0.29 (only the new fact) / *503 (excluded)* | Neutral |
| F5 Hindi follow-up, English PDF | 1.00 / *503 (excluded)* | 0.38 / 0.38, **adds "competing for limited resources, such as locks or semaphores…"**, which is not in the PDF, and keeps a citation | **Regression: hallucination** (2/2) |
| F6 Hindi follow-up, Hindi lecture | 0.37 / 0.37 | **1.00 / 1.00** (repeats the previous answer) | **Regression: repetition** (2/2) |
| F7 English follow-up, Hindi lecture | refused / refused | near-repeat of the first answer (1.00) | Mixed |
| F8 summarise, F9 bullets, F10/F11 subject change, F12 no previous answer, F13 after a refusal | identical across arms except model noise (F11 0.14 vs 0.13; F12 rep 1 refusal vs answer with **identical inputs**) | — | No unintended change |

- **Decision: not shipped.** The rewrite fixes the `core-rag` case but adds a hallucination when the evidence has nothing more (F5) and a repetition on the Hindi lecture (F6). That meets the task's "regressions appear" condition. `core-rag.spec.ts` therefore still fails (12/14 and 13/14, §7).
- **Also observed in the baseline** (Team 4AB generation):
  - format follow-ups are ignored ("Format that as bullet points" → the same paragraph, 1.00; "Summarise" → 0.90);
  - Hindi follow-ups on English material are answered in English;
  - the journey's "Can you say more about that?" after a two-PDF answer was refused;
  - llama3 at temperature 0 is **not run-to-run deterministic** here (F12), so single runs cannot decide prompt changes.
- **Recommendation** (shared integration + Team 4AB, coordinated):
  1. Only rewrite when the retrieved evidence contains material the previous answer did not use (a novelty check in `canonical_query`); otherwise answer "The materials don't contain more detail on this."
  2. Team 4AB prompt: "If the evidence adds nothing beyond the previous answer, say so; never repeat an earlier answer verbatim; follow formatting requests."
  3. Re-run this evaluation set (≥3 repetitions) before adopting either.

### 6.2 Hindi answer quality (Team 4AB model and prompt unchanged)

Reproducible set H1–H7 (the two repetitions were identical for all 7):

| Criterion | Result |
|---|---|
| Hindi answer language / Devanagari | **Passed**: H1–H4 are 100% Devanagari |
| Paraphrasing rather than copying | **Failed**: verbatim share vs captions **1.00, 1.00, 0.29, 0.57**. Answers are caption fragments, often not meaningful ("कॉपी कंस्ट्रक्टर सी प्लस प्लस है कौन से पाया") |
| Correct timestamp citations | **Partial**: all timestamps are valid (in range, end ≥ start), but only **5/8** cite captions containing the asked term. H2 (when is the copy constructor called) 0/2; H4 (default constructor) 0/1, although a caption near 15:46 explains it (`ai-quality/hindi-timestamp-topicality.json`) |
| Grounded refusal | **Passed**: out-of-scope H5 (capital of India) and H6 (2011 World Cup) are refused with **no citations** |
| English question on the Hindi lecture (H7) | **Failed** (quality): answered with a Hindi caption fragment, not in English |

- **Owner:** Team 4AB (`llm_generator.SYSTEM`, original).
- **Recommendation** (from Task 8, still untested on this set): add a language/script and paraphrase instruction; adopt only after this set passes. Captions are ASR text, so paraphrase quality is bounded by llama3's Hindi.

### 6.3 Citation integrity

| Check | Result |
|---|---|
| PDF page citations | **Passed**: E1/E2/journey 7 and 9 cite the right PDFs and pages; chips open the PDF at `#page=N` via the browser-session URL (no capability in the link) |
| YouTube timestamp citations | **Passed**: journey 8 cites 13:47–14:35 (the copy-constructor section); the chip plays at the cited time (14:35 → 0:14:36). Topicality limits in §6.2 |
| Refusals carry no citations | **Passed**: E5–E7, F3, H5/H6, journey 14; Task 7 refusal-citation fix intact (53 + 87 backend tests) |
| Missing / invalid labels | **Passed** (unit level; cannot be forced live): an unknown label fails closed (`test_p8_…unknown_citation_fails_closed`), an invented label stays withheld (`test_an_invented_evidence_label_stays_withheld`), malformed output → insufficient context. In the live evaluation every citation of every answer was valid and in scope |
| Restored conversation citations | **Passed**: H3, journey 12 (4 questions + 4 answers, citations shown after reload). After a file is deleted, its restored citation is kept but disabled server-side (journey 14b, by design, requirement 3.5) |
| **`youtube-rag` flakiness (root cause found)** | The answer is **not** uncited (correcting Tasks 7–8). A traced replay shows 8 valid labels accepted by `_finalize`, then `canonical_query._build_response` withholds it: **support 0.14 < MIN_SUPPORT**, because the live answer adds an expansion of "NCERT" that the captions do not contain. A fresh store gives a supported "sin² + cos² = 1" answer (passes). Withholding is correct fail-closed behaviour; the variability is generation (Team 4AB). Passed in the final run (`regression/youtube-rag-investigation/`) |

## 7. Complete regression results

| Suite | Task 6 | Task 7 | Task 8 | **Task 9** | Status |
|---|---|---|---|---|---|
| Backend pytest (full) | 620 / 4 skipped | 673 / 4 | 690 / 4 | **690 passed, 4 skipped, 0 failed** (start and end) | Passed |
| Frontend Vitest (full) | 1,057 | 1,078 | 1,100 | **1,104 / 1,104** (88 files; ×2 idle runs). One run under heavy load had a 2.2 s timeout in `mongodb.test.ts` (2 s limit, cold `import()`); it passes alone 3/3 and in both full idle runs. Same flake as Task 8, unrelated to the change | Passed |
| `tsc --noEmit` | clean | clean | clean | **clean** | Passed |
| ESLint, changed files | — | 0 errors | 0 errors | **0** | Passed |
| ESLint, full project (first time run) | — | — | — | **9 errors, 3 warnings**: `no-explicit-any` in 2 test files, plus unused-variable/compiler warnings. All files byte-identical to the pre-Task-6 backup → **pre-existing** | Failed (pre-existing, low) |
| Production build | — | — | — | **exit 0** (twice) | Passed |
| Production smoke (`t9prod`) + `e2e_demo` | — | — | — | **8 Passed + 1 Observation (HSTS); 7/7** | Passed |
| Student browser workflows (production) | — | 55 P / 1 F | 57 P / 1 F | **57 Passed, 0 Failed, 2 Observations, 2 Not supported** (stop, rename) | Passed |
| Task 8 live spec (dedupe, reliability, security) | — | — | 14/15 | **14/14** | Passed |
| Project Playwright E2E (production) | — | 13/14 | 13/14 | **12/14** (P2: core-rag, youtube-rag) and **13/14** on the final build (core-rag) | Failed (AI quality, §6) |
| Isolation (live) | 82/82 (T5) | — | 82/82 + 13/13 | **82/82 + 13/13** | Passed |
| Capability + backend scope | — | — | 23/23 | **23/23** | Passed |
| Logout race | — | Passed | Passed | **3/3** | Passed |
| Session revocation, 2 instances + outage | — | — | — | before fix 11 P / 2 F / 1 Obs → **after fix 13 P / 0 F / 1 Obs** | Passed (after fix) |
| MongoDB outage spec | — | — | Passed | **as Task 8 after-fix** | Passed |
| Database / dedupe | — | — | D1–D6 | **11/11 ×2, cascade 0, semantics 9/9** | Passed |
| Full student journey | — | — | — | **20 Passed, 1 Observation** | Passed |
| HTTPS | — | — | — | — | **Blocked** (no TLS configuration) |

**Not tested:**
- a real external Qdrant/Redis;
- multi-host deployment / a load balancer;
- concurrent multi-user load;
- Ollama and YouTube outages (Tasks 6 and 8; not re-run);
- MP4 ingestion (feature unsupported);
- account deletion, stream stop and conversation rename (features absent).

## 8. Final student journey (production, final build): **Passed**

1. Open the landing page.
2. Sign up a synthetic account.
3. Create a workspace.
4. Upload 2 PDFs.
5. Add the YouTube lecture.
6. All 3 materials Ready (API and UI).
7. PDF question → correct, cites velmora p1.
8. YouTube question → 3 timestamp citations (13:47–14:35).
9. Multi-material question → both facts, cites both PDFs.
10. PDF chip opens `#page=1`; YouTube chip seeks to 0:14:36; chips match citations.
11. Follow-up → clean refusal (see §6.1).
12. Reload restores 4+4 messages with citations.
13. Second workspace: the first workspace's files are not listed, retrieved or cited; its conversation → 404; switching back does not cite the other PDF.
14. A deleted PDF is no longer listed, retrieved or cited.
15. Both workspaces deleted → 404, conversation 404.
16. Logout → `/dashboard` 307 `/login`, API 401, **and a copy of the pre-logout cookie is rejected** (server-side revocation).

0 console errors (`journey/journey-results.json`, screenshots).

## 9. Files changed in Task 9

| File | Change | Reason |
|---|---|---|
| `team4c/lib/sessionRevocation.ts` | +59 −0 | T9-D1 fix (§5) |
| `team4c/tests/unit/session-revocation-store.test.ts` | +48 −1 | 4 regression tests |
| `docs/Team4C_Final_Integration_Regression_Report.md` | new | this report |
| `docs/evidence/final-integration-regression/` | new | evidence |

Diffs are in `diffs/`; LF line endings kept.

**Not changed:**
- backend code, including `canonical_query.py` (the follow-up rewrite was not shipped; the candidate and its draft tests are kept only as evidence in `ai-quality/` and `tooling/ai/`);
- Team 4AB code and prompts, models, architecture;
- `.env`, `.env.local`, `AUTH_SECRET`, `.work`, the launchers, the backup, dependencies (nothing installed or upgraded).

The production builds ran in temporary copies under `D:\t9prod`. Their `node_modules` / `.local-uploads` junctions were unlinked first, and the real folders were verified unchanged (554 dirs, 65 files) before the copies were removed.

## 10. Unresolved defects and ownership

| # | Issue | Owner | Severity | Recommendation |
|---|---|---|---|---|
| 1 | Follow-up repetition (`core-rag` fails), format follow-ups ignored | Shared integration + Team 4AB | Medium (quality) | §6.1: novelty-gated rewrite and/or prompt change, evaluated on this set |
| 2 | Hindi answers copy ASR captions; weak timestamp topicality; English questions answered in Hindi fragments | Team 4AB | Medium (quality) | §6.2 |
| 3 | `youtube-rag` flaky: supported-answer check withholds over-generalised answers | Team 4AB (generation) | Low | Keep the check; the prompt should not expand acronyms or add facts absent from the evidence |
| 4 | No TLS / HSTS; cookies not `Secure` | Ops / Team 4C | **Deployment blocker** | §11 R1 |
| 5 | Legacy unauthenticated workbench routes | Team 4AB + integration | **Blocker if the backend is ever exposed**; fine on 127.0.0.1 | Disable them (env flag) or require the service token when serving Team 4C |
| 6 | Documented prod launcher binds all interfaces (PM1) | Team 4C ops | Medium | `next start -p 3000 -H 127.0.0.1` |
| 7 | Revocation unknown to other instances *during* an outage (M3b); a queue lost if the process stops before recovery | Team 4C | Low | Acceptable (no data during the outage); a fail-closed option exists at the cost of signing everyone out on a blip |
| 8 | Capability URLs reusable for 10 min; dev logs record them | Team 4C + integration | Low (dev/local storage only) | §4.2 |
| 9 | ESLint full-project errors in 2 test files | Team 4C | Low | Type the mocks |
| 10 | Log noise (PM4); stop-script orphan risk (PM6) | Team 4C / ops | Low | as stated |
| 11 | Carried over, not re-tested: `/api/v1/chat/status` "starting" when Ollama is down; YouTube links not deduplicated by video ID; 30-day sessions; no account deletion | Team 4AB / Team 4C | Low | as in Task 8 |

## 11. Deployment blockers and requirements

- **R1 TLS:**
  - Terminate HTTPS in front of `next start` (reverse proxy with a real certificate).
  - Set `AUTH_URL=https://…`; Auth.js then issues `__Secure-` / `Secure` cookies.
  - Add `Strict-Transport-Security` at the proxy, and keep `AUTH_TRUST_HOST` only behind a trusted proxy.
  - No certificate was created here.
- **R2 Bind privately:** frontend `-H 127.0.0.1` behind the proxy; backend stays on 127.0.0.1 (or a private network) while the legacy routes are unauthenticated.
- **R3 Database:** ensure `workspace_content_sha256_unique` exists (§3 command) and the `revokedsessions` TTL index exists.
- **R4 Multi-instance:** a shared MongoDB is required for revocation. Verified for 2 instances on one host; validate behind the real load balancer before scaling out.

## 12. Test data and cleanup

Synthetic workspaces created by this task were deleted **through the app** after logging in as each owning account:
- **10 workspaces across 5 accounts**; all **21** synthetic accounts verified at 0 workspaces (`meta/cleanup-results.json`);
- the journey and database specs deleted their own workspaces;
- the AI evaluation used in-memory instances (nothing persisted);
- the one-off index probe database was dropped.

These remain:
- the accounts themselves (no deletion feature);
- workspaces created by the project's own E2E specs and by the documented `e2e_demo.py`, whose credentials are generated internally and never recorded (as in Tasks 7–8);
- `revokedsessions` entries (opaque IDs, TTL; 15 → 37);
- the synthetic documents those remaining workspaces hold.

No existing or non-synthetic data was read or modified. All database access was read-only lookups of synthetic records, aggregate counts and the index specification.

## 13. Git status

`meta/git-status-after.txt` vs `meta/git-status-before.txt`:
- the only new entry is `?? docs/Team4C_Final_Integration_Regression_Report.md`;
- the evidence sits inside the already-untracked `docs/evidence/`;
- the two changed files are inside the already-untracked `team4c/`.

Branch `integration/4c-contract`, HEAD `23f955e`, no stash. All servers stopped; ports 3000, 3001, 8001, 8012–8015, 27018 and 27019 are free.

## 14. Final assessment

1. **Overall integration status: stable.** Every integration, security, isolation, database and end-to-end check passes on the production build. One new security defect was fixed and verified.
2. **Production build and runtime: Passed.** The build succeeds, `next start` runs on localhost, and the documented end-to-end check passes. HTTPS is **Blocked** (no TLS configuration).
3. **Test counts:**
   - backend 690 passed / 4 skipped / 0 failed;
   - Vitest 1,104 / 1,104;
   - tsc clean;
   - ESLint 0 errors on changed files (9 pre-existing in 2 test files project-wide);
   - student 57 / 0 failed;
   - project E2E 13/14 on the final build;
   - isolation 82/82 + 13/13; capability 23/23; Task 8 live 14/14; database 11/11 ×2; revocation 13 Passed + 1 Observation; journey 20/20 + 1 Observation.
4. **Security: good for a localhost demonstration.** Revocation (now including outage recovery across instances and restarts), isolation, capability URLs, CSRF, headers and errors all pass. Open: TLS, the legacy-route exposure risk if the backend is ever published, and PM1.
5. **AI answer quality: not yet acceptable for Hindi lectures and vague follow-ups** (§6). Grounding and citation integrity hold: refusals carry no citations and unsupported answers are withheld.
6. **Remaining defects and owners:** §10.
7. **Deployment blockers:** TLS/HSTS (R1); never expose the backend while its legacy routes are unauthenticated (R2); production index (R3) and multi-instance validation (R4).
8. **Ready for final handover preparation: yes, with conditions.** The application is ready for demonstration and handover preparation on localhost. Production deployment needs R1–R4. The AI quality items (§6) should be handed to Team 4AB / shared integration with this evaluation set as the acceptance test.

Task 10 was not started.
