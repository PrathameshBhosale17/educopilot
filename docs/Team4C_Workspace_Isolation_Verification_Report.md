# Team 4C — Task 5: Workspace Isolation and Cross-User Access Verification

| Item | Detail |
|---|---|
| Date | 19 November 2026 |
| Branch | `integration/4c-contract` (unchanged; nothing staged, committed, pushed, stashed, reset or cleaned) |
| Method | Live tests against the running stack (Team 4C Next.js on :3000, integrated FastAPI backend on :8001, local MongoDB, embedded Qdrant, Ollama), two synthetic users in separate browser contexts. Code inspection is reported separately (§1) and is not counted as verification |
| Outcome | **118 of 118 live checks passed** (82 HTTP probes, 13 behavioural checks, 16 capability checks, 7 backend-scope checks) plus 7 legacy-route probes. **No isolation defect found**, so no code was changed |
| Evidence | `docs/evidence/workspace-isolation/` (no cookies, tokens, capability values or secrets; Playwright traces disabled) |

## 1. Architecture and ownership (code inspection)

Ownership follows the integration handover (§3.1, §8.4), as in Tasks 3 and 4.

| # | Step | Route / function (file) | Ownership check | Owner |
|---|---|---|---|---|
| 1 | Authentication | Auth.js credentials (`team4c/lib/auth.ts`, `lib/credentialsAuthorize.ts`), signup `POST /api/auth/signup` | bcrypt, rate limit | Team 4C |
| 2 | Session | `auth()` in every route. `proxy.ts` redirects unauthenticated `/dashboard/*` and `/workspace/*` to `/login` | `session.user.id` is the only identity used | Team 4C |
| 3 | Workspace create | `POST /api/workspaces` (`app/api/workspaces/route.ts`) | `userId` taken from the session; never read from the body | Team 4C |
| 4 | Workspace list / read / delete | `GET /api/workspaces` (filtered by `userId`); `GET`/`DELETE /api/workspaces/[id]`; page `workspace/[id]/page.tsx` | `assertOwnership(workspaceId, userId)` (`lib/ownership.ts`): valid ObjectId and `workspace.userId === session user`, otherwise `OwnershipError` → 404 / `notFound()` | Team 4C |
| 5 | Files | `GET`/`POST /api/workspaces/[id]/files`; `DELETE …/files/[fileId]`; `POST …/files/[fileId]/retry` | `assertOwnership`, plus `file.workspaceId === workspaceId` for file routes | Team 4C |
| 6 | Conversations | `GET`/`POST /api/workspaces/[id]/conversations`; `DELETE /api/conversations/[id]?workspaceId=`; `GET`/`PATCH /api/conversations/[id]/scope` | `assertConversationOwnership` (`lib/conversationAuth.ts`): workspace owned and `conversation.workspaceId === workspaceId`. The scope routes derive the workspace from the conversation, then call `assertOwnership` | Team 4C |
| 7 | Messages | `GET /api/conversations/[id]/messages?workspaceId=` | `assertConversationOwnership` | Team 4C |
| 8 | Citations | `POST /api/chat` (`app/api/chat/route.ts`): `assertConversationOwnership`; scope re-validated with `resolveEffectiveDocumentIds` (`lib/sourceScope.ts`, ready files of *this* workspace only); citations filtered with `filterWorkspaceReferences` against the workspace's own files. Restored citations: messages route. Opening a citation: PDFs via `/api/local-storage` (session + ownership) | as listed | Team 4C |
| 9 | Ingestion | `handOffToTeamA` (`lib/ingestion.ts`) mints an ES256 service JWT (`lib/serviceJwt.ts`) with `workspace_id` from the ownership-checked workspace. The backend (`app/core/auth.py`, `app/api/ingest_v1.py`) takes the workspace **only from the token**. The backend fetches PDF bytes through a capability URL (`lib/localStorageCapability.ts`: HS256, claims `{workspaceId, publicId}`, issuer and audience fixed, 10-minute TTL) | token signature, audience, scope, replay | Team 4C (client) / shared integration backend |
| 10 | Retrieval | `app/api/canonical_query.py` → `RetrievalScope(workspace_from_token, document_ids)` → `hybrid_retriever.retrieve_scoped` / `vector_store.search_tenant` (tenant collection, typed filters). `document_ids` can only narrow results within the workspace | workspace from the verified token | Shared integration backend on the Team 4AB engine |
| 11 | Deletion | Workspace delete cascades to files, conversations and messages; file delete calls `DELETE /v1/documents/{id}` (workspace from the token) before removing the record | `assertOwnership` + file/workspace match; token workspace | Team 4C / shared |
| — | Legacy workbench routes (`/api/v1/collections/*`, `/api/v1/chat`, `/api/v1/documents/*`, sessions) | `app/main.py`, `app/api/ingestion.py` | **No authentication** (original Team 4AB design). Local-only (127.0.0.1). `vector_store._refuse_tenant_target` blocks `tenant_*` collections; Team 4C sessions use a separate `tenant_session:` key namespace | Team 4AB |

All denials use the same body, `{"error":"Not found."}`, whether the resource is foreign or nonexistent, so a denial reveals nothing about whether the resource exists.

## 2. Test accounts and resources (synthetic)

| | User A | User B |
|---|---|---|
| Account | `e2e-isoa-1795071043140-twz7ak@example.test` | `e2e-isob-1795071043140-twz7ak@example.test` |
| Workspace | `ISO-A-…` `6afe9c4707644f9e9d99d814` | `ISO-B-…` `6afe9c5007644f9e9d99d818` |
| File | `isolation-alpha-notes.pdf` `6afe9c4b07644f9e9d99d815` | `isolation-bravo-notes.pdf` `6afe9c5207644f9e9d99d81a` |
| Conversation | `6afe9c4c07644f9e9d99d816` (4 messages) | `6afe9c5107644f9e9d99d819` (4 messages) |
| Unique content | "Zephyrin Kestrel protocol", `ZEPHYRIN-KESTREL-4471`, Marlowe Institute, Orvanne, copper lanterns | "Quillon Marsh doctrine", `QUILLON-MARSH-8826`, Tessaly Guild, Brennoch, silver bells |

The PDFs are fictional and generated for this test (`fixtures/`). Their text was confirmed with the backend's own extractor. B also uploaded and then deleted a throwaway copy (`bravo-throwaway.pdf`). Leak detection searched every response body for the *other* user's unique content, workspace name, email, file name and IDs.

## 3. Normal access (live)

| Check | Result |
|---|---|
| Each user's workspace list contains only their own workspace | **Passed** (A, B) |
| Own workspace, files, conversations, messages, scope, PDF download → 200 | **Passed** (14/14) |
| Own-topic question: answer from own PDF, citations only to own file (pages 1 and 2) | **Passed** (A, B) |
| Stored citations reference only the own file | **Passed** (A, B) |
| Reload, then reopen the conversation from the sidebar: chips show only the own file; no foreign marker in the page | **Passed** (A, B) |

## 4. Cross-user access (live, both directions, actual IDs)

The same 22 probes were run as A against B and as B against A. **All 44 returned 404** with `{"error":"Not found."}` (or the Next.js 404 page) and **no protected data** in the body. Full records (route, actor, owner, status, body preview, leak scan): `live/isolation-results.json`.

| Probe | A→B | B→A |
|---|---|---|
| `GET /api/workspaces/{other}` | 404 | 404 |
| `GET …/{other}/files` | 404 | 404 |
| `GET` / `POST …/{other}/conversations` | 404 / 404 | 404 / 404 |
| Direct file retrieval: owner's `/api/local-storage/{ws}/{publicId}` with own session | 404 | 404 |
| `GET /api/conversations/{other}/messages` with owner's ws / own ws / no ws | 404 ×3 | 404 ×3 |
| `GET` / `PATCH /api/conversations/{other}/scope` | 404 / 404 | 404 / 404 |
| `POST /api/chat`: (other ws, other conv) / (own ws, other conv) / (other ws, own conv) | 404 ×3 | 404 ×3 |
| Upload PDF to other's workspace / attach YouTube link | 404 / 404 | 404 / 404 |
| Retry / delete other's file | 404 / 404 | 404 / 404 |
| Delete other's conversation (owner's ws / own ws) | 404 / 404 | 404 / 404 |
| Delete other's workspace | 404 | 404 |
| Open owner's `/workspace/{id}` page URL in own session | 404, no data | 404, no data |

Afterwards both owners' data was confirmed intact: workspace 200, the single file still `ready`, 4 messages, scope unchanged. **Passed.** Anonymous requests to all six APIs got 401, and the workspace page redirected (307) to `/login`. **Passed** (7/7).

## 5. Identifier and ownership edge cases (live, actor A)

| Case | Result |
|---|---|
| Random valid-format workspace ID (details, files); malformed workspace ID | 404 ×3 — **Passed** |
| Random / malformed conversation ID; random conversation scope | 404 ×3 — **Passed** |
| Own conversation ID + B's workspace ID | 404 — **Passed** |
| B's file ID + own workspace ID (delete, retry) | 404 ×2 — **Passed** |
| Missing workspace ID: conversation delete → 400 "workspaceId is required."; chat → 404; storage path without publicId → 404 | **Passed** |
| Substituting another user's resource ID in scope: A's own scope `PATCH document_ids:[B's file]` → 200 `{"document_ids":[]}` (silently dropped), then reset to `null` | **Passed** |
| Storage path traversal `/api/local-storage/{A}/..%2F{B}%2F{publicId}`; B's publicId under A's path | 404 ×2 — **Passed** |
| Reusing another user's resource URL (workspace page, storage URL) | §4 — **Passed** |

No error response contained protected information.

## 6. Ingestion isolation (live)

| Check | Result |
|---|---|
| A cannot attach a PDF or YouTube link to B's workspace (and vice versa) | **Passed**: 404 before any storage or backend call; B's file list unchanged |
| A conversation cannot retrieve another workspace's content | **Passed**: A asking about B's topic → "The available documents do not provide enough context…", 0 citations, no B words (and vice versa) |
| Hybrid retrieval stays scoped, tested directly on the backend with service JWTs minted by Team 4C's real `mintServiceJwt` | **Passed**: workspace-A token + B's marker text → no B citation; workspace-A token + `document_ids:[B's file]` → 0 citations; control → only A's file |
| Wrong-workspace delete: `DELETE /v1/documents/{B's file}` with a workspace-A token | **Passed**: 200 (idempotent no-op); B still retrieves and cites its file |
| Deleted document is not retrievable, even by its owner | **Passed**: 0 citations |
| Backend query without a service token | **Passed**: 401 |
| Legacy unauthenticated routes cannot reach tenant data: `tenant_*` search / upsert / delete → 422; unscoped similarity, storage listing, legacy chat → no tenant data | **Passed** (7 probes, `legacy-backend-routes/`) |

## 7. Citation and conversation isolation

Every live citation (2 per user on the own-topic question, pages 1 and 2, plus the same 2 restored after reload) referenced only the owner's file and was `disabled:false`. Questions about the other user's material returned no citations. Conversation messages, scope, deletion and chat could not be reached across users (§4). **Passed.**

## 8. Local-storage capability security (live)

Capabilities were minted in-process by a script that loads `AUTH_SECRET` the same way the launcher does. No value was printed or stored, and no session cookie was sent.

| Case | Expected | Observed |
|---|---|---|
| Valid capability, correct workspace and file | 200 + PDF | 200, `%PDF-` — **Passed** |
| A's capability with B's workspace / B's file / another file ID in A's workspace | 404 | 404 ×3 — **Passed** |
| B's capability on A's file | 404 | 404 — **Passed** |
| Expired (correct claims, `exp` 60 s ago) | 404 | 404 — **Passed** |
| Malformed; tampered signature; different secret; `alg=none`; wrong audience; wrong issuer | 404 | 404 ×6 — **Passed** |
| Missing or empty capability, no session | 401 | 401 ×2 — **Passed** |
| Validly signed capability whose publicId traverses (`../{B}/…`) | 404 | 404 — **Passed** (path confinement holds even if a token were signed) |
| Capability for a file its owner deleted | 404 | 404 — **Passed** (bytes removed) |

## 9. Files changed

**None in application or test code.** No defect was found, and nothing was changed to make a test pass. Added: this report and `docs/evidence/workspace-isolation/` (results, screenshots, synthetic fixture PDFs, the scratchpad specs and scripts, and logs with capabilities and JWTs redacted).

## 10. Tests executed

| Suite | Result |
|---|---|
| Backend: `test_workspace_isolation`, `test_service_auth`, `test_canonical_query`, `test_canonical_sessions`, `test_document_delete` | 176 passed |
| Frontend unit: ownership, local-storage route, scope route, sourceScope, storage traversal, conversation messages/delete, conversations route, files API | 118 passed |
| Live Playwright two-user spec (`tooling/isolation.spec.ts`) | 1 passed: 82/82 probes, 13/13 checks |
| Live capability + backend-scope script (`tooling/capability_and_backend.ts`) | 23/23 |
| Live legacy-route probes (curl, localhost) | 7/7 no tenant access |

`tsc` and ESLint were not run, since no TypeScript changed (the Task 4 runs were clean).

## 11. Shared-backend / Team 4AB items

No isolation defect. For the owners' awareness:
- **Legacy workbench routes have no authentication** (Team 4AB original design, `app/main.py`, `app/api/ingestion.py`). They can't reach tenant data (verified), but any local process can read and write the legacy `embedded_*` collection and legacy sessions. **Recommendation:** disable them (or require a token) whenever the backend serves Team 4C, and keep the 127.0.0.1 binding.

## 12. Remaining risks and limitations

1. **Capability values appear in the Next.js dev-server request log** (`GET /api/local-storage/…?capability=… 200`). They are bearer tokens, valid for 10 minutes and reusable until then. This is dev-only (`next start` doesn't log requests) and the TTL limits it. Moving the token to a request header would fix it, but that changes the shared `source_fetch` contract, so it was not done here.
2. A capability is a bearer credential with no session binding (by design, for the backend fetch). Anyone who obtains one can read that single file until it expires.
3. Signup answers 409 for an existing email (account enumeration). This is not workspace isolation and was not changed.
4. Timing side channels (foreign vs nonexistent IDs) were not measured; status codes and bodies are identical.
5. Auth.js `MissingCSRF` on the first post-signup auto-login after a cold start happened once more here (user A). The account was created, logging in worked, and isolation was not affected.
6. Only two users and one workspace each were tested. Concurrency and high-volume enumeration were not tested, and neither were sessions shared across browser profiles beyond separate contexts.
7. Synthetic data was left in place (2 accounts, 2 workspaces, 2 conversations, 2 ingested PDFs; B's throwaway file deleted through the app), as in earlier reports. No real or existing data was read or modified.

## 13. Git status

`git status --short` was **identical** before and after the live work (`meta/git-status-before.txt`; 41 entries). The only change since then is this report file. Same branch, no stash. Ports 3000 and 8001 were freed with the launcher's stop script. `.env`, `.env.local`, `AUTH_SECRET`, `.work` launchers and the verified backup were not touched, and no dependencies were installed.
