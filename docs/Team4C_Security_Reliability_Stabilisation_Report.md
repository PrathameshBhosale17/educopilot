# Team 4C — Task 8: Security, Reliability and Final Product Stabilisation

| Item | Detail |
|---|---|
| Date | 19 November 2026 |
| Branch | `integration/4c-contract` (unchanged; nothing staged, committed, pushed, stashed, reset or cleaned) |
| Method | Every defect was reproduced live (or at function level where live reproduction was impossible) **before** the change and re-tested **after**. Real Chromium + running stack; MongoDB outages simulated with a local TCP fault proxy (the user's MongoDB service was never stopped); offline prompt A/B against the same local model, with no change to Team 4AB code |
| Result | **7 verified defects fixed** (6 Team 4C, 1 shared integration). Task 7's logout-revocation and refusal-citation fixes were re-verified and hardened. AI answer-quality issues are root-caused, with tested proposals for their owners. No security regressions: isolation 82/82 probes + 13/13 checks, capability/backend 23/23 |
| Evidence | `docs/evidence/security-reliability-stabilisation/` (SHA-256 list in `meta/SHA256SUMS.txt`) |

## 1. Task 7 changes reviewed

- **Logout revocation:** re-tested live (`security/session-revocation/`). The Task 7 mechanism works for new sessions, but two gaps were found and fixed: tokens without a `sid` (§3 D2), and a fail-open check during a MongoDB outage (§3 D3).
- **Refusal citations:** the Task 7 rules (`canonical_query._declines` / `_echoes_question`) are unchanged in Task 8 (byte-identical to the pre-Task-8 copy). All 53 regression tests pass in the full suite, and refusals in the student regression run (E5–E7) carry no citations.
- **Remaining failed browser test (`core-rag.spec.ts`)**, investigated rather than dismissed:
  - The follow-up "Can you say more about that?" returns the previous answer word for word. The backend does this deterministically (3/3 in Task 7) and so does the offline replica (similarity 0.99).
  - The source PDF **does** contain more detail (the four OS types, the deadlock definition), so this is a real quality defect.
  - Root cause and fix proposal: §5. It is still the only failure in the project suite (13/14).

## 2. Security verification

| Area | Result | Evidence |
|---|---|---|
| Authentication / session lifecycle | **Passed** after fixes D1–D4: cold-start login, legacy tokens, outage behaviour, outage login message | §3 |
| Logout and revocation | **Passed**: plain logout, logout race (Task 7), stale copy during a MongoDB outage (after D3), legacy tokens (after D2) | `security/session-revocation/` |
| Expired / invalid sessions | **Passed**: invalid or legacy tokens → 401 + cookie cleared; revoked → 307 to login (Task 7 probe + D2) | `legacy-token-after.json` |
| JWT / service authentication | **Passed**: backend suite (service auth 50 tests, interop as in Task 6), no-token → 401, replay rejected (Task 6) | `regression/backend-*` |
| Workspace access control, cross-user files and conversations | **Passed**: Task 5 isolation regression 82/82 probes, 13/13 checks | `security/isolation-regression/` |
| File upload validation | **Passed**: type/size/MP4/fake-PDF (Task 7 regression run, C3–C7), dedupe (D5) | `regression/student-workflows/` |
| Signed download URLs and expiry | **Passed**: 16/16 capability checks (valid, wrong workspace/file, expired, tampered, `alg=none`, wrong audience/issuer, traversal, deleted) | `capability-backend-results.json` |
| Rate limiting / brute force | **Passed**: login per-email limit and sign-up limit (A9, A11 at default per-email limits); the CSRF retry happens before credential checking, so it adds no attempts | student run |
| CSRF and cookie settings | **Passed**: session and CSRF cookies are `HttpOnly`, `SameSite=Lax`, `Path=/` (Secure / `__Secure-` are applied by Auth.js on https only); the CSRF double-submit check is intact (D1 retries only after the server rejects) | `live-results.json` S1 |
| Input validation and injection | Login operator injection (`email[$ne]`) did not authenticate (302, no session); a workspace name with HTML renders as text (no script). **Defect D6 found and fixed:** sign-up with a JSON object as the email returned **500** (`TypeError`), now 400 | S3, S4 |
| Error messages / information exposure | **Passed**: fixed short messages, no stack traces, paths or connection strings (S5); headers: CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy, no `X-Powered-By` (S2) | S2, S5 |
| Development-server logs | **Risk (open):** the Next.js dev log records local-storage **capability tokens** in request URLs (7 and 29 in two runs). No passwords, session cookies, connection strings, secrets or keys appear in any log | `security/log-credential-scan.txt` |
| Team 4AB workbench routes | **Not exposed in any documented configuration:** every documented command binds the backend to 127.0.0.1; the compose file runs only Qdrant/Redis on 127.0.0.1; no backend Dockerfile exists. Live: `:8001` not reachable via this machine's 3 LAN addresses. The routes still have **no authentication in code**, so any `--host 0.0.0.0`, container or proxy deployment would expose them (§6) | report §2, Task 5 |
| Team 4C dev server exposure | **Risk (open):** `next dev` listens on all interfaces; `:3000` answered **200 from this machine's LAN addresses**. It's the authenticated app, but dev mode exposes dev tooling and error overlays to the network | report §2 |

## 3. Defects found and fixed (each reproduced before and after)

| # | Defect | Root cause | Owner | Fix | Before → after | Tests |
|---|---|---|---|---|---|---|
| **D1** | **First login after every dev-server restart failed** with "Invalid email or password." (correct password); new sign-ups were bounced to /login | On a first visit, several `/api/auth/session` requests run in parallel without a CSRF cookie and **each mints a new CSRF token cookie**. On a cold server they take ~3 s (route compile), so the last one overwrites the cookie after `signIn()` has read the previous token. Body token ≠ cookie token → Auth.js `MissingCSRF`, which the login page displayed as a wrong password. Proven with a cookie-level probe: cold attempt `MATCH=False`, `error=MissingCSRF`, 2 tokens issued; warm `MATCH=True` | Team 4C | `lib/credentialsSignIn.ts`: retry **once** on `MissingCSRF` (the cookie has settled by then; the server still validates; rejected before credentials, so no rate-limit cost). Login shows a neutral message if a CSRF failure persists. Used by login and sign-up | Cold: first POST `MissingCSRF` → automatic retry `MATCH=True` → dashboard (`csrf-probe-cold-after-fix.json`); sign-up lands on the dashboard (A0) | `auth-csrf-retry.test.tsx` (5; 3 fail without the fix) |
| **D2** | **Tokens without a session ID could never be revoked**: a stale pre-Task-7 cookie (e.g. resurrected by the logout race) stayed valid for its 30-day life | Task 7 kept `sid`-less tokens working to avoid forcing re-login | Team 4C | `lib/authCallbacks.ts`: reject tokens without `sid` (one-time re-login for old sessions) | API **200 → 401**, dashboard **200 → 307 /login**, cookie cleared (`legacy-token-*.json`) | `auth-session-revocation.test.ts` |
| **D3** | **Logout could leave a user authenticated during a MongoDB outage**: the revocation check failed open, so a stale copy of a logged-out cookie was "signed in" (`/api/auth/session` returned the user) | `isRevoked` returned false on database errors | Team 4C | `lib/sessionRevocation.ts`: every revocation is also kept in process memory until token expiry and consulted first; revocations that fail to persist still apply on this server; unknown sessions still fail open (no mass sign-out on a blip; data routes fail on their own) | Stale copy during outage: **authenticated → rejected (401, /login)**; valid sessions unaffected and recover automatically (`mongo-outage-*.json`) | `session-revocation-store.test.ts` (5) |
| **D4** | **Login during a database outage said "Invalid email or password."** | DB error escaped the authorizer and Auth.js reported it as a credentials failure | Team 4C | `ServiceUnavailableSignin` (`code=service_unavailable`), same for every email, no error detail; login page: "Sign-in is temporarily unavailable…" | Live: message corrected (`mongo-outage-after-fix.json`) | `credentials-authorize.test.ts` (+2), `auth-csrf-retry.test.tsx` (+1) |
| **D5** | **Duplicate uploads** created separate copies, duplicating chips and crowding retrieval (Task 7) | No content identity | Team 4C | SHA-256 of the bytes (computed after ownership and validation); `contentSha256` + **unique partial index `{workspaceId, contentSha256}`**; `resolveUploadedFile` reuses identical content in the **same workspace** (ready → returned; failed → retried on the same record; in progress → 409); a lost concurrent race resolves to the winner and deletes its own stored bytes; UI replaces rather than duplicates the card, with an "Already in this workspace" toast | Live: same content → same record 200 `reusedExisting` (D1), same name + different content → new (D2), other workspace → independent (D3), **3 simultaneous identical uploads → 1 record** (201/409/409, D4), UI toast and no extra card (D5), no duplicate citations (D6) | `upload-dedup.test.ts` (7; 4 fail without the fix) |
| **D6** | **Sign-up with non-string JSON fields → HTTP 500** (`TypeError: input.email?.trim is not a function`) | Validation called `.trim()` on any value | Team 4C | `validateSignupInput` treats non-strings as missing | Live: **500 → 400** with field errors | `signup-route.test.ts` (+3; fail without the fix) |
| **D7** | **YouTube network failures reported as "no captions"** (Task 4) | `fetch_youtube_transcript` classified by class **name**; `ProxyError`, `SSLError`, `ChunkedEncodingError` fell through to `no_text` | Shared integration (`app/api/ingest_v1.py`) | `_is_transport_failure()`: requests ConnectionError/Timeout/ChunkedEncodingError + OS socket errors → `fetch_failed`; the library's caption errors stay `no_text` | Function level: ProxyError/SSLError/ChunkedEncoding `no_text → fetch_failed`; **live:** YouTube unreachable → 502, "We couldn't fetch this video's captions… try again" (Task 4: "may be private… no captions") | `test_youtube_transport_classification.py` (17) |

Test adjustments made necessary by the new behaviour, each with intent kept:
- The `storage-canonical-integration.test.ts` mock gained `findOne → null`.
- The Task 7 student suite's duplicate checks now assert reuse.
- The Task 5 isolation spec's throwaway file now has its own content.

## 4. Reliability verification

| Item | Result |
|---|---|
| First login after restart | **Fixed** (D1); verified cold |
| MongoDB connection loss and recovery | Valid session during the outage: friendly "Something went wrong… Try again" page, API 500 with an empty body (no data). **Automatic recovery** when MongoDB returns, without a restart. Revoked copies rejected throughout (D3); login message corrected (D4) |
| Backend start/stop | Launcher start and stop clean in all 6 runs; ports freed (logs). Isolated start-up behaviours were verified in Task 6 |
| Ollama availability / status | Task 6 (503 `llm_unavailable` in 0.1 s; stream error event). The open low-severity item stands: `/api/v1/chat/status` says "starting" when Ollama is unreachable (Team 4AB) |
| Qdrant / Redis failures | Task 6: 503 `upstream_unavailable`, deletes report failure. Not re-run |
| Ingestion failure and retry | Student regression C6/C7/D5/D6 passed; YouTube unreachable now correct (D7) |
| Session restoration | Task 6/7 re-seed verified; student H3 passed |
| Streaming interruption | Task 6 abort, Task 7 G4 / G3 (Retry) passed |
| Duplicate requests | Idempotency key (Task 6) + content dedupe incl. concurrency (D5) |
| Concurrent ingestion | **Passed**: 3 different PDFs uploaded simultaneously all Ready (R1) |
| Conversation and file deletion | Student H6/I1/I3 passed; dedupe deletion semantics verified (one shared record) |
| Workspace switching | Student B4 passed |
| Browser reload during processing | **Passed**: reload 1.5 s into YouTube ingestion; the request completed server-side, one record, Ready after reload (R2) |

## 5. AI answer quality (ownership, root cause, proposals; nothing changed)

| Issue | Owner | Root cause (reproduced) | Proposed minimal fix (offline A/B, same model/options/schema/`_finalize`) |
|---|---|---|---|
| Follow-up "Can you say more about that?" repeats the previous answer (`core-rag`) | **Shared integration** (`canonical_query`, DF-01) | Generation runs at `temperature 0`; DF-01 widens only *retrieval* for vague follow-ups and passes the bare question to the model, so identical evidence + identical intent → identical answer. Adding a prompt sentence alone did **not** help (similarity 1.0) | When DF-01 detects a *"more detail"* follow-up ("say more", "tell me more", "elaborate", "और बताइए"), pass the generator an explicit question: "<follow-up> (Follow-up to the previous question "<previous question>". Give additional details from the evidence that the previous answer did not mention.)". A/B: similarity **0.99 → 0.66**, new facts (OS types, deadlock definition) appear, citations kept (`ai-quality/followup-ab.json`). Must not apply to format follow-ups ("summarise in 3 bullets"). **Not shipped:** AI behaviour change needing review and evaluation |
| Hindi lecture answers reproduce caption text | **Team 4AB** (`llm_generator.SYSTEM`, original) | Evidence is Hindi ASR captions; the prompt says "answer only from supplied evidence" with no paraphrase or language instruction, so llama3 copies fragments (62% / 53% of the answer verbatim). A first variant ("own words") cut copying but switched to **English** | Append: *"Reply in the same language and script as the question (for a Hindi question, Hindi in Devanagari). Write the answer in your own words, in complete sentences; evidence may be an automatic speech transcript, so do not copy it verbatim."* A/B: Hindi kept, verbatim share **0.62 → 0.38**, **0.53 → 0.31**, complete-sentence definitions (`ai-quality/hindi-ab.json`). Validate on the agreed evaluation set first (2 questions here) |
| Answers without citations are withheld | **Team 4AB** (`_finalize`, original Req 3.x / P8) | Intentional grounding rule: an empty or invalid `citations` list → standard refusal. Seen when llama3 returns a relevant answer with no labels (Task 7 youtube-rag) | **Keep the rule.** Reinforce in the prompt ("every statement taken from evidence must carry its label, such as [C1]"; in the A/B the answers carried citations, `prompt-ab-run1.json`), and (Team 4C/integration) consider a distinct UI message when retrieval found material but no cited answer was produced ("I found related material but couldn't produce a cited answer — try rephrasing") |

## 6. Open issues and ownership

| Issue | Owner | Recommendation |
|---|---|---|
| Follow-up repetition (`core-rag` failing, 13/14) | Shared integration | Implement the DF-01 explicit-follow-up rewrite above, with tests and an evaluation pass |
| Hindi caption copying; uncited answers | Team 4AB | Prompt additions above; evaluate before adopting |
| Workbench routes unauthenticated | Team 4AB (routes) + integration (wiring) | Keep the 127.0.0.1 binding; add an env flag to disable the legacy routes (or require the service token) whenever the backend serves Team 4C; never publish the port |
| Capability tokens in the dev log | Team 4C + integration (`source_fetch` contract) | Single-use capabilities (consumed on first successful fetch) or a header-carried token; `next start` does not log requests |
| Dev server reachable on the LAN | Team 4C (ops) | Run `next dev -H 127.0.0.1` for local verification; production via `next start` behind TLS |
| Unknown sessions fail open during a MongoDB outage | Team 4C (by design) | Acceptable: data routes fail on their own; alternatively fail closed at the cost of signing everyone out on a blip |
| `/api/v1/chat/status` "starting" when Ollama is down | Team 4AB | Report "unavailable" when auto-start is off and the endpoint is unreachable |
| YouTube links are not deduplicated by video ID | Team 4C (product) | Optional: same treatment as files, keyed by video ID |
| Production index | Team 4C (ops) | Ensure `workspace_content_sha256_unique` is created where Mongoose `autoIndex` is disabled |

## 7. Files changed in Task 8 (diffs in `diffs/`)

- **Shared integration:** `app/api/ingest_v1.py` (+15 −1); new `tests/test_youtube_transport_classification.py`.
- **Team 4C** (`team4c/`):
  - `app/(auth)/login/page.tsx`, `app/(auth)/signup/page.tsx`, `app/api/workspaces/[id]/files/route.ts`, `components/shared/workspace-files.tsx`;
  - `lib/credentialsAuthorize.ts`, `lib/authCallbacks.ts`, `lib/sessionRevocation.ts`, `lib/ingestion.ts`, `lib/validation.ts`, `models/File.ts`;
  - new `lib/credentialsSignIn.ts`;
  - tests: `tests/unit/{auth-session-revocation,credentials-authorize,signup-route,storage-canonical-integration}.test.ts` (edited); new `tests/component/auth-csrf-retry.test.tsx`, `tests/unit/{session-revocation-store,upload-dedup}.test.ts`.

All edits kept each file's existing line-ending style.

Not changed: models, retrieval and generation architecture, Team 4AB original code (`llm_generator`, workbench routes), `canonical_query.py`, `.env`/`.env.local`/`AUTH_SECRET`, `.work`, the backup.

## 8. Regression results (`regression/`)

| Suite | Result |
|---|---|
| Backend pytest (full) | **690 passed, 4 skipped, 0 failed** (673 + 17 new) |
| Frontend Vitest (full) | **88 files, 1,100 passed, 0 failed** (1,078 + 22 new). One earlier full run had a timing failure in the unchanged `mongodb.test.ts`; it passed alone 2/2 and in the full re-run |
| `tsc --noEmit` | clean |
| ESLint (18 changed files) | 0 errors |
| Isolation (live) | 82/82 probes, 13/13 checks |
| Capability + backend scope (live) | 23/23 |
| Task 7 student suite (live) | 57 Passed, 1 Failed (B6 timing artefact; focused B6 re-check **Passed**), 1 Observation, 2 Not supported |
| Task 8 live spec | 14/15 (S3 failed: defect D6). After the fix, S3's failing request was re-sent directly: **400** with field errors (`security/live-probes/S3-after-body.json`); the full spec was not re-run |
| Project E2E suite | **13/14** (core-rag: follow-up repetition, §5) |

## 9. Remaining risks

The open issues in §6, plus:
- The session lifetime is 30 days.
- Accounts cannot be deleted (no feature).
- Tests ran on a dev server. Not re-tested: production build, external Qdrant/Redis, multi-instance deployment (memory-first revocation is per process; MongoDB carries revocations between instances).
- The AI proposals rest on small offline samples.

## 10. Test data cleanup

Synthetic workspaces created by this task were deleted through the app after confirming ownership via each account's own session: **12 + 1 workspaces across 9 accounts** (`meta/cleanup-results*.json`). These remain:
- the accounts themselves (no deletion feature);
- data from the project's own specs (emails generated internally);
- the CSRF/outage probes' logins on Task 7 accounts (no data created);
- `revokedsessions` records (opaque IDs, TTL).

No existing or non-synthetic data was read or modified, apart from the read-only lookups of synthetic users.

## 11. Git status

`meta/git-status-before.txt` (45 entries) vs `meta/git-status-after.txt`. New entries: `?? tests/test_youtube_transport_classification.py` and this report. All other changes are inside already-modified or untracked paths (`app/api/ingest_v1.py`, `team4c/…`, `docs/evidence/…`). Same branch, no stash. Ports 3000, 8001, 27018 and 27019 are closed.
