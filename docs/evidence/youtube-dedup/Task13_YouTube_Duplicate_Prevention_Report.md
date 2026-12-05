# Task 13 — YouTube Duplicate Prevention (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Summary

The same YouTube video can no longer be added to a workspace more than once. The video's canonical
11-character ID now identifies a YouTube material within a workspace. A **unique partial MongoDB index on
`{workspaceId, youtubeVideoId}`** enforces this, so concurrent submissions are safe. A duplicate
submission returns the existing material unchanged. The UI says the video is already in the workspace
and offers **Open existing video**.

The change follows the conventions of the Task 8 PDF content-hash dedup, which uses a unique partial
index, recovers from duplicate-key errors and returns a `reusedExisting` flag. It touches no Team 4AB
code, no backend contract and no live data.

## 2. Phase 1 audit (read-only) — findings

### 2.1 Flow and files involved

| Step | File / function |
|---|---|
| UI submission | `team4c/components/shared/workspace-files.tsx` → `handleSubmit` (YouTube branch, `fetch` POST with `type=youtube_url`, `youtubeUrl` and a fresh `uploadIdempotencyKey` for each submit) |
| URL validation (client and server) | `team4c/lib/validation.ts` → `validateYoutubeUrl` / private `youtubeVideoIdFrom` |
| Document creation | `team4c/app/api/workspaces/[id]/files/route.ts` → `POST` (YouTube branch) |
| Reuse / idempotency | `team4c/lib/ingestion.ts` → `resolveUploadedFile`, `resolveExistingAttempt` |
| Ingestion hand-off | `team4c/lib/ingestion.ts` → `handOffToTeamA` (`document_id` = File `_id`) |
| Ownership | `team4c/lib/ownership.ts` → `assertOwnership` (runs before any body parsing) |
| Schema / indexes | `team4c/models/File.ts`; `team4c/lib/requiredIndexes.ts`; `team4c/scripts/ensure-indexes.ts` |
| Retry / delete | `.../files/[fileId]/retry/route.ts` (failed files only); `.../files/[fileId]/route.ts` (hard delete) |

### 2.2 Schema and indexes before Task 13 (`files` collection)

`workspaceId_1`, `userId_1`, `uploadIdempotencyKey_1` (unique, sparse),
`workspace_content_sha256_unique` (`{workspaceId, contentSha256}`, unique, partial on string values;
Task 8, PDFs only). **No field held the YouTube video ID**: the URL was stored verbatim as
`storageUrl`/`originalName`.

### 2.3 Was duplication possible? — Yes, in every case tested

| Scenario | Before Task 13 |
|---|---|
| Same URL submitted twice | **Duplicate created.** The UI mints a new `uploadIdempotencyKey` for every submit, so the Stage 9 key check never matched. |
| `watch?v=ID`, `youtu.be/ID`, `&t=42s`, `?si=…`, extra parameters | **Duplicates.** Validation accepted all of them and nothing normalised them to one identity. |
| Concurrent submissions | **Duplicates.** No uniqueness constraint covered YouTube records. |
| Different users in the same workspace | Not applicable. A workspace has exactly one owner (`Workspace.userId`, enforced by `assertOwnership`), and the new constraint is per workspace whatever the uploader. |

The only YouTube duplicate protection was the Stage 9 idempotency key. It covers a retried request whose
response never arrived, not a resubmission of the same video. The PDF path was already protected (Task 8).

A side issue: the UI prepended the API response to the list without de-duplicating by `id`, so a reused
material would have shown up as a second card.

### 2.4 Ownership and contract

- Everything needed lives in Team 4C code: the Next.js route, the Mongoose `File` model, the index list
  and the UI. **No Team 4AB change and no shared-contract change is required.** The `/v1/ingest` wire body
  stays `{document_id, file_type, file_url}`. A duplicate is resolved before any ingestion call, so the
  backend never sees it.
- `File` is Team 4C's schema. Team 4A only ever conditionally updates `currentIngestionGeneration` on an
  existing File, and an extra optional field does not affect that.
- The backend's `app/services/source_fetch.py::youtube_video_id` also accepts `/embed/`, `/shorts/` and
  `/live/`. The Team 4C UI deliberately does not (Task 4), and this task adds no URL shapes.

## 3. Design

### 3.1 Identity

`extractYoutubeVideoId(url)` is a new export in `lib/validation.ts`. It wraps the existing validator's
parser, so **only URLs that `validateYoutubeUrl` accepts produce an ID**, and the ID is exactly what the
backend ingests. The ID is case-sensitive and never lowercased. Titles, display names and URL spelling are
never used as the identity.

### 3.2 Atomic constraint

- New optional field `File.youtubeVideoId`, set when a `youtube_url` File is created.
- New index `workspace_youtube_video_id_unique`: `{workspaceId: 1, youtubeVideoId: 1}`, `unique: true`,
  `partialFilterExpression: {youtubeVideoId: {$type: "string"}}`. Being partial, it constrains no PDF and
  no YouTube record created before this field existed, so **creating it can never fail on existing data**.
- Added to `REQUIRED_INDEXES`, so `npm run db:indexes:check` / `npm run db:indexes` cover it. The existing
  drift test keeps the list and schema in sync.

### 3.3 Request handling (`resolveUploadedFile`, generalised)

The fourth parameter is now `string | DuplicateIdentity`. A bare string still means the Task 8 content
hash, so the PDF call site is unchanged. The order is:

1. Stage 9 idempotency-key lookup (unchanged).
2. Duplicate lookup by identity: `{workspaceId, contentSha256}` for PDFs, or `findExistingYoutubeFile` for
   YouTube. The latter queries `{workspaceId, youtubeVideoId}` first, then falls back to the workspace's
   older YouTube records that lack the field, re-deriving their ID from the stored URL. That fallback is
   read-only and never back-fills.
3. `create()`. If two requests race past step 2, **the unique index rejects every insert but one**
   (E11000). The losers re-run the identity lookup and resolve to the winner. Any other database error
   still propagates.

### 3.4 Responses for a YouTube duplicate

| Existing File state | Response | Side effects |
|---|---|---|
| `ready` | `200` + serialised existing File + `reusedExisting: true` | none |
| `failed` | `200` + existing File (status `failed`, its `processingError`) + `reusedExisting: true` | **not** re-ingested; the user can use the card's Retry |
| `uploading` / `processing` | `409` `{error, duplicate: true, existingFile}` | none |
| no duplicate | `201` (new File, handed off to ingestion) — unchanged | — |

An existing record is never deleted, re-ingested, re-registered or saved. Its `_id`, which serves as the
citation `document_id`, its status, ingestion ID and stored URL stay exactly as they were.

### 3.5 Frontend

When a 2xx response carries `reusedExisting`, or a 409 carries `duplicate` and `existingFile`, the dialog
stays open and shows an inline `role="status"` notice: *"This video is already in this workspace. It was
added as "…", so it was not added again."* The rest depends on the existing material's live status:

- `ready`: an **Open existing video** button selects it in the player (the existing `setActiveMedia`
  mechanism) and closes the dialog.
- `processing`: "still being processed and will be available shortly".
- `failed`: "use Retry on its card".

The existing material is upserted by `id`, so there is never a second card. There is no misleading
"Material added" toast. Editing the URL or switching tabs clears the notice. All other outcomes behave as
before.

## 4. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `lib/validation.ts` | `extractYoutubeVideoId()` export |
| `models/File.ts` | `youtubeVideoId` field and unique partial index |
| `lib/requiredIndexes.ts` | new required index entry |
| `lib/ingestion.ts` | `DuplicateIdentity`, `findExistingYoutubeFile()`, generalised `resolveUploadedFile`, `reusedByVideoId` |
| `app/api/workspaces/[id]/files/route.ts` | YouTube branch: computes the ID, stores it, passes the identity, returns the duplicate responses |
| `components/shared/workspace-files.tsx` | duplicate notice, Open existing video, upsert by id |
| `tests/unit/youtube-dedup.test.ts` | **new**, 30 tests (route-level) |
| `tests/component/workspace-files-youtube-duplicate.test.tsx` | **new**, 8 tests (UI) |
| `tests/unit/material-validation.test.ts` | +3 tests for `extractYoutubeVideoId` |
| `tests/unit/required-indexes.test.ts` | +1 test for the new index |
| `tests/unit/files-api.test.ts` | one Stage 9 assertion narrowed (see §6) |

Not touched: the root `app/` backend, Team 4AB code, `.env`, the live database, stored uploads and the
backup. No Git operations were performed.

## 5. Database / index implications

- **Deployment step:** run `npm run db:indexes:check`, then `npm run db:indexes`. The script only creates
  missing indexes and never drops or modifies one. Because the index is partial and no existing record
  has `youtubeVideoId`, the pre-creation duplicate scan finds nothing and creation cannot fail.
  - In development, Mongoose `autoIndex` (on by default in `lib/mongodb.ts`) also creates the index the
    first time the `File` model is used.
  - **This was not run against the real database** during this task.
- Older YouTube records keep working. A new submission of a video one of them holds is matched through
  the read-only fallback and reused. If a workspace already holds duplicate older records, they stay as
  they are, and new submissions reuse the oldest. An optional, separately authorised back-fill could set
  `youtubeVideoId` on older records, but it would first need to resolve any older duplicates, and it was
  not performed.
- Deleting a material hard-deletes the File, which frees the index entry, so the video can be added again.

## 6. Tests and results

Isolated only. An in-memory `FileModel` reproduces the three unique constraints at insert time, throws a
real `code: 11000` error, and yields to the event loop on every lookup so concurrent requests genuinely
interleave. **No MongoDB connection was opened and nothing was written to the user's database.**

### Coverage (`tests/unit/youtube-dedup.test.ts`, `tests/component/workspace-files-youtube-duplicate.test.tsx`)

| Required case | Test(s) |
|---|---|
| Same video, same workspace, same URL | "same URL submitted twice…" |
| Different URL formats | "every accepted URL form…" (7 forms) |
| Different workspaces | "the same video in a different workspace…" |
| Different IDs, identical titles/metadata | "different video ids stay separate…", "…differing only in letter case…" |
| Repeated submissions | "repeated submissions (10x)…" |
| Concurrent submissions | "concurrent submissions…create exactly one record" (6 parallel, 1×201 + 5×409, ingestion called once) |
| Duplicate-key / race handling | "database race: a duplicate-key error…", "an unexpected database error…still propagates" |
| Existing doc still opens and keeps its citations | "a ready existing video is returned as-is…" (byte-identical record, same id and URL, no save or ingest); UI: "'Open existing video' selects…" |
| No automatic re-ingest | "a FAILED existing video is not automatically re-ingested…", "an in-progress existing video answers 409…" |
| Older records | "a YouTube record added before Task 13…" |
| Invalid URL / malformed ID | 10 parameterised rejections (400, nothing created, no lookup) plus `extractYoutubeVideoId` unit tests |
| Workspace isolation | "another user's workspace answers 404 before any duplicate lookup…", "a duplicate response only ever returns a File from the requested workspace" |
| PDF regression | 3 route-level Task 8 tests in this file, plus the unchanged `upload-dedup.test.ts` (7) |
| Frontend notification and navigation | 8 component tests (ready, open, not previously listed, processing 409, failed, notice cleared, new video unchanged, plain 409 unchanged) |

**Mutation check:** I temporarily removed `youtubeVideoId` from the insert. The concurrency, race and
same-URL tests failed (3 failures), which confirms they depend on the constraint. The file was then
restored.

**Narrowed assertion:** the Stage 9 test "creates a new File exactly as before when no
uploadIdempotencyKey is sent" asserted `findOne` was never called. It now asserts that no
idempotency-key lookup happens and that the only lookup is the workspace-scoped video-ID check, which
Task 13 requires with or without a key. Its intent, keyless creation still working, is unchanged.

### Exact results (run from `team4c/`)

| Command | Result |
|---|---|
| Focused: the 9 related files (`youtube-dedup` 30, `workspace-files-youtube-duplicate` 8, `material-validation` 44, `required-indexes` 11, `upload-dedup` 7, `files-api` 29, `workspace-files-youtube-status` 3, `workspace-files-upload` 21, `workspace-files` 3) | **156 / 156 passed** |
| `npx vitest run` (full suite) | **94 files, 1207 / 1207 tests passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint <all changed files>` | **exit 0** |
| `npx eslint .` (whole project) | exit 1: 9 errors and 3 warnings, all **pre-existing** in files this task did not touch (`components/chat/ChatPanel.tsx`, `services/teamA/client.ts`, `tests/unit/m5-conversations-route.test.ts`, `tests/unit/m5-ragSession.test.ts`, `tests/unit/useSourceScope.test.tsx`) |

Not run, by instruction: the demo launcher, Playwright E2E and any flow that writes to the database.
Python backend tests were not re-run because no backend file changed.

## 7. Security and workspace isolation

- `assertOwnership` still runs before the form body is read. A foreign or non-existent workspace answers
  the same `404 Not found.`, and a test asserts that no duplicate lookup runs in that case. The duplicate
  answer therefore cannot reveal which videos another user's workspace holds.
- Every lookup filters on the already-authorised `workspaceId`, and the unique key includes `workspaceId`,
  so the same video in another workspace is independent and is never returned.
- The `existingFile` in a 409 is the same `serializeFile` shape the owner already receives from `GET`,
  with no new fields exposed. Error strings are fixed text.
- The video ID comes only from the strict validator. No user-controlled operator reaches a query: the ID
  matches `[A-Za-z0-9_-]{11}`.

## 8. Limitations and remaining risks

1. Older duplicates that already exist are not merged or removed, by design (no deletion). New submissions
   reuse the oldest. Optional future work, which needs separate authorisation, is a back-fill of
   `youtubeVideoId` plus resolution of older duplicates.
2. The read-only fallback for older records is not covered by the unique index. It is still safe against
   races, because an older record already exists before either concurrent request begins. Its cost is one
   extra indexed query of the workspace's older YouTube records, which only happens when the indexed
   lookup misses.
3. Until `npm run db:indexes` has run in production (and `autoIndex` is off there), only the preliminary
   lookup protects YouTube. Sequential duplicates are still prevented, but concurrent ones are not
   guaranteed. Run the index step on deployment.
4. A failed duplicate is intentionally not re-ingested on resubmission. The user retries from the card.
5. The `/embed/`, `/shorts/` and `/live/` URL forms remain refused by Team 4C validation (unchanged from
   Task 4).

## 9. Compatibility confirmation

- **PDF:** the Task 8 path, its index and its responses are unchanged. Its tests and three new route-level
  PDF regressions pass, and a PDF can never collide with a YouTube record.
- **YouTube ingestion:** a new video is created, handed off and answers `201` exactly as before. The
  Stage 9 idempotency-key retry behaviour is unchanged and tested. Validation messages are unchanged.
- **Citations and history:** no existing File is mutated or re-created, so `document_id` (File `_id`),
  `storageUrl` (used for timestamp playback), conversations and messages are unaffected.
- **Retry and delete routes:** unchanged.
