# Task 18 — Recover Files Stuck in Processing After Application Restart (Team 4C)

Date: 2026-11-20 · Branch: `integration/4c-contract` · Scope: `team4c/` only

## 1. Root cause and architecture findings (inspected before editing)

| Area | Finding |
|---|---|
| Lifecycle | `POST /api/workspaces/[id]/files` creates the File as `uploading`, then calls `handOffToTeamA` (`lib/ingestion.ts`) **inside the same HTTP request**. That mints a retrieval URL, calls Team A `POST /v1/ingest` (which is **synchronous**: it answers only when the whole pipeline has finished), sets `processing` with the ingestion ID, calls `checkStatus` (which always answers `ready` in the real client), then saves `ready` or `failed`. The retry route (`…/files/[fileId]/retry`) runs the same hand-off, but only for `failed` files. Delete is a hard delete. |
| Job execution | No queue, no worker, no job table, no lease, no heartbeat, no worker identity. The "job" is the in-flight request inside one Next.js process. |
| Startup / schedulers | `instrumentation.ts` only enforces production environment settings. There is no recovery or scheduled task. |
| Frontend | `workspace-files.tsx` polls `GET …/files` every 4 s while any material is `uploading` or `processing`, and stops when none is. `MaterialCard` shows `Retry` and `processingError` for `failed`. |
| Duplicate prevention | Task 8 (`contentSha256`) and Task 13 (`youtubeVideoId`) unique partial indexes. `resolveExistingAttempt` answers **409** for an existing `uploading`/`processing` match. |
| Indexes | `workspaceId_1`, `userId_1`, `uploadIdempotencyKey_1`, the two dedup indexes, and the operator script `scripts/ensure-indexes.ts`. |

**Root cause.** If the Next.js process dies or restarts mid-request (deploy, crash, OOM, machine
restart), nothing ever writes the final status, so the File stays `uploading` or `processing` forever.
The consequences compound:

- The UI polls indefinitely.
- Retry is refused, because retry only accepts `failed`.
- **Re-uploading the same PDF or video is refused permanently with 409**, because the dedup logic
  treats the stuck record as "in progress".

**Why a timestamp is not enough.** A legitimate CPU-only ingestion can take many minutes, and nothing
in the record proved whether a process was still working on it. Recovering by age would risk failing
live jobs.

## 2. How active and abandoned processing are distinguished

Each hand-off attempt now holds a **processing lease** on its File, stored in two new optional fields,
`processingLeaseOwner` and `processingLeaseExpiresAt`.

1. **Acquire, atomically.** At the start of `handOffToTeamA` the attempt saves `status: "processing"`,
   a random owner token and `expiresAt = now + 5 min` (originally 2 min; see §10). The save is conditional (Mongoose `doc.$where`)
   on the **status and owner it observed**. If another attempt got there first (double retry, or a
   re-upload during a retry), the save matches nothing (`DocumentNotFoundError`). The attempt then
   returns the current record **without submitting anything**.
2. **Heartbeat while alive.** Every **30 s** the attempt renews `expiresAt` with
   `updateOne({_id, processingLeaseOwner: owner, status ∈ {uploading, processing}})`. The timer is
   `unref`'d and stopped in `finally`. Renewal can never revive a file the attempt no longer owns, a
   completed file or a deleted one.
3. **Owned writes.** Every later status write of the attempt is a save conditional on still owning the
   lease. On completion the lease expiry is removed.
4. **Abandoned means the lease expired.** A process that dies stops renewing. Only when
   `processingLeaseExpiresAt < now`, i.e. **no renewal for 5 minutes (about 9 missed heartbeats; originally 2 min, see §10)**, is the
   record abandoned.

However long an ingestion runs, a live attempt keeps its lease; a test runs a 20-minute ingestion with
recovery attempted every minute. **Records without a lease** (created before this change) never match
`$lt`, so they are **never recovered automatically**, because there is no evidence about them (§5).

## 3. Recovery design and concurrency guarantees

`recoverAbandonedProcessing({workspaceId})` in `lib/processingRecovery.ts` is **one `updateMany`**:

```
filter: { workspaceId, status: {$in: ["uploading","processing"]}, processingLeaseExpiresAt: {$lt: now} }
update: { $set: { status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE },
          $unset: { processingLeaseExpiresAt: "" } }
```

**Message:** "Processing was interrupted because the server restarted before it finished. Please use
Retry to process this file again."

**Where it runs.** Recovery is lazy and **scoped to the already-authorized workspace**, after
`assertOwnership`:

- `GET …/files`: the list the UI polls while anything is pending, so a stuck card turns into Failed
  within at most about 5 min plus one poll after a crash (§10).
- `POST …/files`: an abandoned duplicate no longer blocks the upload with 409; it is reused through the
  existing Task 8 / Task 13 handling.
- `POST …/files/[fileId]/retry`: an abandoned file becomes retryable.

**Failures never break the caller.** Errors are caught and logged by error class name only. I chose not
to add a boot-time sweep: it would add a startup database dependency, and right after a crash the dead
process's leases have not expired yet anyway.

**Guarantees:**

- **Atomic per document.** MongoDB re-evaluates the filter for each document at write time. A heartbeat
  that lands first, a completion (`ready`/`failed`) or a delete means the document no longer matches,
  so recovery never overwrites a newer status or a completed job.
- **Two instances at once.** Each document is modified by exactly one of them; the other's filter no
  longer matches (tested: 6 files, 2 concurrent recoveries, 6 modifications in total).
- **Late completion of the same attempt.** If an attempt was recovered while actually still alive (e.g.
  heartbeats blocked by a long database outage), it still holds the owner token, so its real outcome is
  recorded. The truth wins, and there is no second ingestion.
- **Superseded attempt.** Once a retry has taken the lease, the old attempt's first write fails the
  ownership check. It writes nothing: no status and no ingestion ID (tested).
- **Retry concurrency.** Two simultaneous retries produce **one** `/v1/ingest` submission (tested).
- **No record is created or deleted.** `save()` of an existing document never upserts, so a file
  deleted mid-ingestion stays deleted (tested). Recovery only changes `status`, `processingError` and
  the lease expiry. Ownership, metadata, `contentSha256`/`youtubeVideoId`, the stored bytes and
  `processingLeaseOwner` are preserved (tested field by field).
- **Isolation.** Every route-triggered recovery carries `workspaceId`, and runs only after the ownership
  check (tested: workspace A never touches B; a foreign workspace gets a 404 and nothing is touched).
- **Duplicates.** No new identity and no new index. The dedup indexes are unchanged.

**Automatic re-ingestion was deliberately not added.** The existing design has no safe resumption point,
and the Task 13 policy is "do not re-ingest automatically". The recovered file waits for the user's
Retry (or a re-upload of the same PDF, which Task 8 already re-hands off).

## 4. Frontend behaviour

No component change was needed. The existing poll picks up the recovered state.

**Component tests confirm:**

- The card switches from "Processing…" to **Failed**, with the interrupted message and the existing
  **Retry** button.
- Polling **stops** once nothing is pending, so there's no refresh loop.
- No toast is raised for a background change.
- A genuinely processing file keeps polling.
- Retry calls the existing endpoint.

## 5. Legacy records (created before leases)

`scripts/recover-legacy-stuck-files.ts` (operator tool, **read-only by default**):

- **Dry run:** `npx tsx scripts/recover-legacy-stuck-files.ts --older-than-hours 6` prints counts per
  status only (no IDs, names or content).
- **Apply:** requires both `--apply` and `--confirm-no-pre-lease-instances`, after confirming that every
  instance running the old code has stopped. The filter matches in-progress records with no lease
  fields, older than the cut-off, re-evaluated atomically. The outcome is the same as automatic
  recovery: `failed` plus the message, with nothing deleted.
- `MONGODB_URI` comes from the environment (no `.env` is read). `--expect-db` guards against the wrong
  database.
- **I did not run it against the real database.**

## 6. Files changed (all under `team4c/`)

| File | Change |
|---|---|
| `models/File.ts` | optional `processingLeaseOwner` (String) and `processingLeaseExpiresAt` (Date); no index or migration |
| `lib/processingRecovery.ts` | **new**: lease constants, owner tokens, `recoverAbandonedProcessing`, `startLeaseHeartbeat`, `isLeaseLostError`, `abandonedFilter`, `legacyStuckFilter`, the message |
| `lib/ingestion.ts` | `handOffToTeamA`: conditional lease acquisition, heartbeat, owned writes, lease release, `currentStateOf()` when the lease is lost. The status during the Team A call is now `processing`; previously it stayed `uploading` until the call returned. |
| `app/api/workspaces/[id]/files/route.ts` | scoped recovery before listing and before upload resolution; **creation-time lease** (§10) |
| `app/api/workspaces/[id]/files/[fileId]/retry/route.ts` | scoped recovery before the status check |
| `scripts/recover-legacy-stuck-files.ts` | **new**: dry-run-default operator tool (§5) |
| `tests/unit/processing-recovery.test.ts` | **new**, 25 tests |
| `tests/component/workspace-files-recovered-processing.test.tsx` | **new**, 4 tests |

No existing test was modified. There are no backend (Python), Team 4AB, auth, environment or frontend
component changes.

## 7. Tests and results

### Required cases → tests (`processing-recovery.test.ts` unless noted)

| # | Case | Test |
|---|---|---|
| 1 | Abandoned `uploading` recovered | "an abandoned 'uploading' record …" (record, ownership and upload preserved) |
| 2 | Abandoned `processing` recovered | "an abandoned 'processing' record is recovered" |
| 3 | Recently active job not recovered | "an ACTIVE job (lease still valid) …" (24 h old); "expires exactly now"; 20-minute live ingestion |
| 4 | Completed file not modified | "completed (ready) and already-failed files are not modified …" |
| 5 | Failed file not modified | same test (byte-identical records) |
| 6 | Deleted file not recreated | "a file deleted while its ingestion runs is not recreated …" |
| 7 | Two instances simultaneously | "two instances recovering at the same time …"; "two simultaneous retries … only once" |
| 8 | Completion during recovery not overwritten | "a job that completes before recovery's write …"; "an attempt still alive after being recovered …"; "a superseded attempt … cannot overwrite …" |
| 9 | Workspace isolation | "recovery triggered from workspace A never touches workspace B …"; the filter test |
| 10 | Recovered file uses the retry flow | "a recovered file can be retried …" (same File, same `document_id`); a live file still gets 409 |
| 11 | PDF dedup intact | abandoned duplicate → reused (200, `reusedExisting`, no second record or stored copy); live duplicate → 409 |
| 12 | YouTube dedup intact | abandoned duplicate → existing recovered file returned, not re-ingested; live → 409 with `existingFile` |
| 13 | Frontend displays the recovered status | `workspace-files-recovered-processing.test.tsx` (4 tests) |

Also covered: legacy lease-less records are never auto-recovered; a recovery database error doesn't
break listing; a new upload is leased while ingesting and released afterwards; the heartbeat stops after
completion; the heartbeat never revives a file it doesn't own; the legacy operator filter.

### Mutation checks (files restored byte-identical, verified with `cmp`)

| Mutation | Result |
|---|---|
| Recovery ignores the lease (status alone) | **9 failed** |
| No heartbeat | **1 failed** (20-minute live ingestion) |
| Lease acquisition not conditional | **1 failed** (double retry) |
| Attempt writes not owner-conditional | **1 failed** (superseded attempt) |
| Heartbeat not owner-conditional | **1 failed** (heartbeat revives) |

### Exact results (run from `team4c/`)

| Step | Result |
|---|---|
| Focused Task 18 (`processing-recovery` 25, `workspace-files-recovered-processing` 4) | **29 / 29 passed** |
| Ingestion, file API and dedup: `files-api`, `files-api-mp4`, `ingestion`, `upload-dedup`, `youtube-dedup`, `storage-canonical-integration`, `integration-audit-fixes`, `models`, `required-indexes`, `migrate-ingestion-generation`, `session-contract`, `teamA-mock`, `contract-freeze` | **13 files, 175 / 175 passed** |
| Frontend files and polling: `workspace-files*` (6), `MaterialCard-a11y`, `UploadTracker`, `workspace-dashboard*` | **9 files, 74 / 74 passed** |
| `npx vitest run` (full suite) | **110 files, 1510 / 1510 passed** |
| `npx tsc --noEmit` | **exit 0**. The first run failed on a type cast in the new test; fixed, then re-run. |
| `npx eslint` on all 8 changed/new files | **exit 0** |
| Backend (Python) tests | **Not run:** no backend file was changed. |

Playwright and the demo launcher were not run. There were no live database reads or writes; every test
uses in-memory mocks.

## 8. Limitations, deployment requirements, remaining risks

1. **Deployment:** none required. The new fields are optional, and there is no index or migration.
   `npm run db:indexes:check` is unaffected (the drift test passes).
2. **Pre-existing stuck records** are not recovered automatically (no lease). Use the operator script
   (§5) after all old instances are stopped: dry run first, then apply.
3. **Detection delay:** an abandoned file is recovered at most about 5 minutes after its process died (§10),
   on the next list, upload or retry in that workspace. There is no background sweep, so a workspace
   nobody opens keeps the stale state until someone does. That is harmless, since nothing else reads it.
4. **Database unreachable for 5+ minutes during a live ingestion** (§10) can let recovery mark a still-running
   attempt as failed. Its real outcome is still recorded when it finishes (same owner), unless the user
   has retried in between, in which case the newer attempt wins. No duplicate record is ever created.
5. **Clock skew:** lease expiry uses application server time, both for writing and for comparing. With
   several hosts, the clocks must agree to well within the 5-minute lease (NTP).
6. **A hung Team A call (pre-existing):** `fetch` to `/v1/ingest` has no explicit timeout. Node's
   default header timeout eventually fails it; until then the live process keeps the lease, which is
   correct, because it *is* still waiting.
7. **Visible change:** a file now shows `processing` during the Team A call, where it used to stay
   `uploading` until the call returned. This is more accurate, and no test or component depended on it.

## 9. Confirmations

- **Tasks 1–17 were not reimplemented.** Task 8 / Task 13 dedup, the Stage 9 idempotency key, the
  retry route and the polling UI are reused unchanged. The only changes are the lease added to the
  existing hand-off and the scoped recovery calls.
- **No Git operations:** the tracked-file `git status` is unchanged and the stash list is empty.
- **No backup, `.env`, credential or authentication-lifetime changes.**
- **No Team 4AB or AI/RAG modifications.** No uploads or records were deleted.
- **Work stopped at Task 18;** Task 19 was not started.


## 10. Final verification: crash window and lease safety (supersedes the corresponding parts above)

Both review briefs were checked against the **actual source**, not against this report.

### 10.1 Findings

| Issue | Finding in the source | Status |
|---|---|---|
| **Crash window** between creating the File and acquiring the lease | **Confirmed.** Both `FileModel.create` calls (`files/route.ts`, PDF and YouTube) inserted `status: "uploading"` with **no lease**; the lease was acquired only later, inside `handOffToTeamA`. A crash in between left a lease-less record, which automatic recovery deliberately excludes, so it would be stuck forever. | **Fixed (10.2)** |
| **Lease gap after a late intermediate write** (found during this verification) | After `submit` returned, the owned save set `status = "processing"` **without renewing `processingLeaseExpiresAt`**. If recovery had removed the expiry (presumed-dead attempt) and the original attempt then wrote that intermediate status, a crash right after left an in-progress record with no expiry: unrecoverable. | **Fixed (10.2)** |
| Heartbeat failure / delayed event loop | A failed renewal was only logged and retried on the next tick (correct). But with a 2-minute lease, only about 90 s of database failures or event-loop stall were tolerated, and a heartbeat that had lost its lease kept running. | **Hardened (10.2)** |
| Entry points | The only creators of in-progress Files are the two route `create` calls; `scripts/seed.ts` creates `ready` only. The only transitions into `processing` are inside `handOffToTeamA`, called by upload (new and reused-failed) and retry. | **All covered** |

### 10.2 Fixes (exact source, `team4c/`)

**File creation**: the lease is part of the insert (`app/api/workspaces/[id]/files/route.ts`; the PDF branch is identical, at line 218):

```ts
const leaseOwner = newLeaseOwner();                 // generated BEFORE the File exists
const resolved = await resolveUploadedFile(workspaceId, idempotencyKey, async () => {
  const stored = referenceYoutubeUrl(trimmedUrl);
  return FileModel.create({
    workspaceId, userId: session.user.id, originalName: trimmedUrl, type: "youtube_url",
    storageUrl: stored.storageUrl, storageProvider: stored.storageProvider,
    status: "uploading", uploadIdempotencyKey: idempotencyKey, youtubeVideoId,
    ...initialLease(leaseOwner),                     // { processingLeaseOwner, processingLeaseExpiresAt: now + 5 min }
  });
}, { youtubeVideoId });
...
const finished = resolved.alreadyReady
  ? resolved.file
  : await handOffToTeamA(resolved.file, session.user.id, resolved.reused ? undefined : leaseOwner);
```

**Lease acquisition or confirmation** (`lib/ingestion.ts` `handOffToTeamA`):

```ts
const inheritsCreationLease =
  createdWithLeaseOwner !== undefined && file.processingLeaseOwner === createdWithLeaseOwner;
const owner = inheritsCreationLease ? createdWithLeaseOwner : newLeaseOwner();
file.$where = inheritsCreationLease
  ? { processingLeaseOwner: owner, status: { $in: [...IN_PROGRESS_STATUSES] } }   // still ours, still in progress
  : { status: file.status, processingLeaseOwner: file.processingLeaseOwner ?? null }; // exactly what we observed
file.status = "processing"; file.processingError = null;
file.processingLeaseOwner = owner; file.processingLeaseExpiresAt = leaseExpiry();
try { await file.save(); }                          // conditional: 0 matches -> DocumentNotFoundError
catch (error) { file.$where = {}; if (isLeaseLostError(error)) return currentStateOf(file); throw error; }
```

- **New upload:** the creation lease is **not acquired again**. This save atomically **confirms** that the
  attempt still owns it and the file is still in progress, *before* anything is submitted to Team A,
  and renews it.
- **Retry or a reused failed file:** a **fresh** owner, acquired only from the exact status and owner the
  request observed.

**Owned writes and late-result protection** (`lib/ingestion.ts`):

```ts
file.$where = { processingLeaseOwner: owner };      // every later save is conditional on owning the lease
const stopHeartbeat = startLeaseHeartbeat(file._id, owner);
...
file.ingestionId = ingestionId;
file.status = "processing";
file.processingLeaseExpiresAt = leaseExpiry();      // NEW: an in-progress write always carries a live expiry
await saveOwned();                                  // lease lost -> leaseLost = true -> return currentStateOf(file)
```

**Heartbeat** (`lib/processingRecovery.ts`):

```ts
export const LEASE_TTL_MS = 5 * 60 * 1000;          // was 2 min
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;
export function heartbeatFilter(fileId, owner) {
  return { _id: fileId, processingLeaseOwner: owner, status: { $in: [...IN_PROGRESS_STATUSES] } };
}
// every 30 s: FileModel.updateOne(heartbeatFilter(fileId, owner), { $set: { processingLeaseExpiresAt: leaseExpiry() } })
//   .then(r => { if (r.matchedCount === 0) stop() })   // NEW: lease gone for good -> heartbeat stops itself
//   .catch(log)                                         // transient failure: retried on the next tick
```

**Recovery** (unchanged): one `updateMany` whose filter MongoDB re-evaluates per document:

```ts
{ workspaceId, status: { $in: ["uploading", "processing"] }, processingLeaseExpiresAt: { $lt: now } }
-> { $set: { status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE }, $unset: { processingLeaseExpiresAt: "" } }
```

**Why there is no unprotected interval:** every in-progress File now carries
`processingLeaseExpiresAt` from the instant it exists (the same insert). It keeps one through every
later in-progress write: the acquisition or confirmation save, the intermediate save and every
heartbeat. Expiry is removed only on a terminal write (`ready`/`failed`) or by recovery itself. So a
crash at **any** point leaves either a terminal record or an in-progress record with an expiry, which
automatic recovery handles once it passes. **Legacy lease-less records are unchanged:** still excluded,
still manual-only (§5).

### 10.3 Actual safety guarantees and their limits

- **A lease is not proof of worker death.** It is evidence that no successful renewal happened for 5
  minutes. A genuinely live attempt can be recovered, but only if **every** heartbeat fails for over
  5 minutes (database unreachable from that process) or its event loop is blocked for over about 4.5
  minutes. Shorter outages and stalls are absorbed: renewals compute the expiry when written, so the
  first successful beat restores the full lease (tested).
- **If a live attempt *was* recovered:**
  - **Old attempt returns after recovery but before any retry:** it still holds the owner token, so it
    records its **real outcome** (the document really was ingested). Its intermediate write puts the
    record back to `processing` **with a fresh expiry**, so a crash at that moment is still recoverable
    (tested). A retry clicked **after that intermediate write** gets a 409. **Correction (§10.7):** a
    retry clicked *before* the old call returns was **accepted**, and two Team A requests could be in
    flight for the same File. This was measured, and is now prevented by the request deadline in §10.7.
    The truth winning over the presumed interruption remains intended.
  - **Old attempt returns after a retry took the lease:** its first write fails the ownership check
    (`$where: { processingLeaseOwner: owner }` no longer matches). It writes **nothing**: no status, no
    ingestion ID, no `checkStatus` call. The new attempt finishes normally (tested).
  - **Old heartbeat after losing the lease:** it can't renew (the filter requires owner *and*
    in-progress), and it stops itself on the first non-match (tested).
- **Duplicates:** a duplicate upload hitting an in-progress record gets 409 and never writes to it, so
  the lease owner and expiry are byte-unchanged (tested for PDF and YouTube). Two concurrent new
  uploads: the unique index lets one insert win, and the loser's lease is never written (tested). Two
  concurrent retries: one acquisition wins, one submission (tested).
- **Two recovering instances:** per-document atomic filter, each file modified once (tested).
- **Trade-off:** recovery after a real crash now takes up to about 5 minutes (was 2) in exchange for
  much better tolerance of database blips and stalls.

### 10.4 Regression tests added (`tests/unit/processing-recovery.test.ts`, now 40 tests)

The test double was also corrected to behave like Mongoose: `save()` writes only **modified paths**.
Before this correction, the double re-wrote stale in-memory values and **masked** the
intermediate-write expiry defect. A mutation check exposed that the test passed with the fix removed;
it now fails as it should.

| Required test | Test |
|---|---|
| PDF creation includes a lease | "a new PDF File is INSERTED with status uploading AND its lease in the same create call; the hand-off keeps that owner" (asserts the durable state at the moment of insert) |
| YouTube creation includes a lease | "a new YouTube File is inserted with its lease too, and keeps that owner" |
| Crash immediately after creation | "PDF/YouTube: the process dies immediately after creation … recovered once the lease expires, never before" (2 cases) |
| Expired creation lease not resumed | "a creation lease that already expired and was recovered is NOT resumed by its (slow) original request" (no submit) |
| Duplicate cannot steal an active lease | 2 cases (PDF, YouTube): 409, owner and expiry unchanged; plus concurrent new uploads → one record, winner's lease |
| Retry gets a new lease owner | "retry of a recovered file acquires a NEW lease owner" |
| Late old attempt can't overwrite a retried attempt | "outage/stall LONGER than the lease, then recovery, then a RETRY, then the old Team A call returns" (status, owner and ingestion ID preserved) |
| Late result after recovery, before retry | "… its real outcome is recorded, and while it finishes the record stays recoverable"; "a crash right after that late intermediate write leaves a recoverable record" |
| Heartbeat failure | "temporary heartbeat database failures are tolerated" (6 consecutive failures) |
| Delayed event loop | "an event-loop stall shorter than the lease: the first beat after it restores the full lease" |
| Old attempt can't renew or write after ownership changes | "after losing its lease the old attempt cannot renew it, and its heartbeat stops itself" |
| Active not recovered / abandoned recovered / simultaneous / isolation / dedup | existing tests, all still passing |

### 10.5 Mutation checks (each file restored byte-identical, verified with `cmp`)

| Mutation | Failing tests |
|---|---|
| Files created **without** a lease (the old behaviour) | 5 |
| Hand-off ignores the creation lease (acquires a second one) | 4 |
| Intermediate write doesn't renew the expiry | 2 (only after the test-double correction) |
| Heartbeat never stops itself | 1 |
| Lease back to 2 minutes | 2 |
| Recovery ignores the lease | 16 |
| Lease acquisition not conditional | 2 |
| Owned writes not conditional | 3 |
| Heartbeat filter not owner/status-conditional | 2 |
| No heartbeat at all | 3 |

### 10.6 Results after the final verification (run from `team4c/`)

| Step | Result |
|---|---|
| Focused: `processing-recovery` 40, `workspace-files-recovered-processing` 4 | **44 / 44 passed** |
| Ingestion, file API, dedup and isolation: `files-api`, `files-api-mp4`, `ingestion`, `upload-dedup`, `youtube-dedup`, `storage-canonical-integration`, `integration-audit-fixes`, `models`, `required-indexes`, `session-contract`, `ownership`, `workspace-files*` | **16 files, 201 / 201 passed** |
| `npx vitest run` (full suite) | **110 files, 1525 / 1525 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on all 8 Task 18 files | **exit 0** |

**Files changed in this verification:**

- `lib/processingRecovery.ts`: 5-minute lease, `heartbeatFilter`, self-stopping heartbeat, `initialLease`.
- `lib/ingestion.ts`: `createdWithLeaseOwner` parameter, inherit-and-confirm vs. fresh acquisition,
  expiry renewed on the intermediate write.
- `app/api/workspaces/[id]/files/route.ts`: lease generated before and inserted with both creates,
  passed to the hand-off.
- `tests/unit/processing-recovery.test.ts`: +15 tests, Mongoose-faithful `save()`.

No existing test outside the Task 18 suite was changed.

**Confirmations:**

- No live database reads or writes; mocks only.
- No Git operations: the tracked-file `git status` is unchanged and the stash list is empty.
- No backup, `.env` or credential changes, and no Team 4AB modifications.
- All existing uncommitted work is preserved.
- Work stopped at Task 18; Task 19 was not started.


### 10.7 Retry versus late completion: measured behaviour, policy and fix

**Supersedes the lease figures above:** the lease is now **6 minutes**, and each attempt's Team A
request has a **5-minute hard deadline**.

**Measured before the fix.** A probe test drove the exact sequence through the real upload and retry
routes:

1. A creates the File.
2. A's submit is pending.
3. A's lease expires.
4. Recovery marks the File failed.
5. The user retries before A returns.

| Question | Measured answer (before the fix) |
|---|---|
| Is B accepted? | **Yes**, 200. The retry route sees `failed`, and `handOffToTeamA` acquires a fresh lease from the observed `{status: "failed", processingLeaseOwner: A}`. |
| Can two Team A requests run concurrently for one File? | **Yes**: 2 submissions were in flight at once. |
| Can A overwrite B? | **No.** A's first write after `submit` carries `$where: { processingLeaseOwner: A }`, which no longer matches, so it writes nothing. Final state: `ready`, ingestion ID `B`. |
| Can A's heartbeat renew after recovery? | **No.** `heartbeatFilter` requires owner A *and* `status ∈ {uploading, processing}`, but the status is `failed`. After a retry the owner is B. The first non-match also stops the heartbeat. |
| A returns before the retry? | A records its real outcome. A retry after that is refused with 409 (not `failed`), or proceeds alone if A's outcome was a failure. |

So the earlier claim that "a retry gets 409" only held after A's intermediate write. In the exact
sequence, the retry was accepted and overlapped A's request.

**Policy (fix): request deadline shorter than the lease ("fencing").**

- **What the code does:**
  - `handOffToTeamA` starts an `AbortController` deadline (`TEAM_A_INGEST_TIMEOUT_MS = 5 min`)
    **immediately after its lease is written**.
  - The deadline goes to `teamA.submit(…, { signal })`, a new optional transport option
    (`types/teamA.ts`, `services/teamA/client.ts`). The real client passes it to `fetch`, so the HTTP
    request itself is cancelled. The wire body is unchanged.
  - Five minutes equals Node's built-in fetch header timeout (undici `headersTimeout`, 300 s), which
    already bounded this synchronous request in practice. It is now explicit and cancelling.
- **The invariant** (`LEASE_TTL_MS = 6 min > TEAM_A_INGEST_TIMEOUT_MS`, margin `FENCE_MARGIN_MS = 1 min`):
  - The lease expiry written before submission is ≥ submission start + 6 min, and heartbeats only push it
    later.
  - Recovery needs the expiry to have passed, so it can first act **at least 6 minutes after submission
    began**. By then the deadline has aborted the old request, or it has finished.
  - A retry needs `failed`, so in a live process **a retry can never overlap the old attempt's Team A
    request**, and ownership fencing still keeps the old attempt from writing.
- **The one uncovered case: a frozen process.** If A's process is frozen for longer than the lease, timers
  can't fire. B can then be accepted while A's request is technically still open. Two things still hold:
  - A's late writes are dropped (owner B).
  - The backend's own rule, `app/api/ingest_v1.py:421` (409 "document already has an open job"),
    refuses B while A's job is open. B then records "This file is already being processed. Please wait a
    moment, then refresh and try again.", and a later retry succeeds.

  So two concurrent ingestion **jobs** never run even then. Only a rejected second request is possible.

**Deterministic tests** (`tests/unit/processing-recovery.test.ts`, describe "retry vs late completion of a
presumed-dead attempt"). Every test uses the real upload and retry routes with fake timers, and the mocked
Team A call honours the abort signal as `fetch` does.

| Test | Asserted result |
|---|---|
| **Exact sequence, live process:** A's heartbeats *and* own writes fail (its process is partitioned from the database); the clock advances in 30 s steps; recovery is tried at every step; then retry; then A is released | A aborted at **exactly 5:00** (`TimeoutError`). Recovery first succeeds **after** that, with ≥ 1 min margin. B is accepted with a new owner. **Team A submissions = 2, never concurrent (max in flight = 1).** A's release after B started changes nothing. **Final: `ready`, ingestion ID `B`, owner B.** |
| A's heartbeat after recovery | Can't renew: status stays `failed`, expiry stays unset. |
| **Reverse: A returns just before the retry** (success at 4:30, heartbeats failing) | A's outcome stands (`ready`, `A`). Recovery finds nothing. Retry → **409**. **Submissions = 1.** |
| **Reverse with a failed outcome** (A gets 502 at 2:00) | A records `failed`. The retry then runs alone (max in flight = 1). **Final `ready`, `B`; submissions = 2.** |
| **Frozen process** (deadline can't fire; the clock jumps past the lease) | Recovery → retry B accepted → backend 409 for B → `failed` with the "already being processed" message. A's late release writes nothing (owner B, no ingestion ID). A later retry → `ready`. **Submissions = 3, at most one backend job at a time.** |
| Constants invariant | `LEASE_TTL_MS > TEAM_A_INGEST_TIMEOUT_MS`, margin ≥ 60 s, heartbeat × 4 < lease. |

**`tests/unit/teamA-submit-deadline.test.ts` (new, 3 tests):**

- The real client forwards the signal to `fetch`, and the body stays canonical.
- An abort rejects the submit with `TimeoutError`.
- Without options it behaves as before.

**Updated existing assertions:** three tests (`files-api.test.ts` ×2, `files-api-mp4.test.ts` ×1)
asserted `submit` was called with exactly two arguments. They now also assert the third argument carries
the `AbortSignal` deadline. This follows directly from the signature change; nothing else in them changed.

**Mutation checks** (files restored byte-identical, verified with `cmp`):

| Mutation | Failing tests |
|---|---|
| Deadline signal not passed to Team A | 1 (the exact sequence: two requests overlap) |
| Lease shorter than the deadline (4 min) | 2 (the exact sequence; the invariant) |
| Real client doesn't forward the signal to `fetch` | 2 |

**Results (run from `team4c/`):**

| Step | Result |
|---|---|
| Focused: `processing-recovery` 46, `teamA-submit-deadline` 3, `workspace-files-recovered-processing` 4 | **53 / 53 passed** |
| Ingestion, file API, dedup and contract: `files-api`, `files-api-mp4`, `ingestion`, `upload-dedup`, `youtube-dedup`, `storage-canonical-integration`, `integration-audit-fixes`, `contract-freeze`, `teamA-mock`, `phase2d-security`, `session-contract`, `workspace-files*` | **16 files, 180 / 180 passed** |
| `npx vitest run` (full suite) | **111 files, 1534 / 1534 passed** |
| `npx tsc --noEmit` | **exit 0** |
| `npx eslint` on the 9 changed files | **exit 0**, 0 errors, 1 pre-existing warning (`_ingestionId` unused in `checkStatus`, `services/teamA/client.ts`, already reported by the earlier full-project lint run) |

**Files changed in this step:**

- `lib/processingRecovery.ts`: `TEAM_A_INGEST_TIMEOUT_MS`, a 6-minute `LEASE_TTL_MS`, `FENCE_MARGIN_MS`
  and the invariant documentation.
- `lib/ingestion.ts`: the deadline `AbortController`, started after the lease is written, passed to
  `submit`, and cleared in `finally`.
- `types/teamA.ts`: an optional `TeamASubmitOptions { signal }`.
- `services/teamA/client.ts`: forwards `signal` to `fetch`. The wire body is unchanged.
- Tests: `tests/unit/processing-recovery.test.ts` (the probe was replaced by 6 policy tests, a partition
  hook was added, and the frozen-process test was renamed), `tests/unit/teamA-submit-deadline.test.ts`
  (new), `tests/unit/files-api.test.ts` and `tests/unit/files-api-mp4.test.ts` (the signal assertion).

**Remaining limitations:**

1. A process frozen for longer than the lease (above).
2. **Ingestions longer than 5 minutes:** they fail at the deadline with the generic retryable message, as
   they effectively already did through Node's default header timeout. The backend may still finish that
   job, and its open-job rule then makes an immediate retry answer "already being processed" until it
   does.
3. **Clock skew between hosts** must stay well below the 1-minute fence margin plus the lease.

**Confirmations:**

- No live database reads or writes.
- No Git operations that change anything; only read-only `git status`/`git diff --stat` were used.
- No backup, `.env` or credential changes, and no Team 4AB modifications (the backend file was only read).
- All uncommitted work is preserved.
- Work stopped at Task 18; Task 19 was not started.
