import type { HydratedDocument } from "mongoose";

import { FileModel, type File as FileDoc } from "@/models/File";
import { mintLocalStorageRetrievalUrl } from "@/services/storage";
import { getTeamAService } from "@/services/teamA";
import { TeamASubmitError } from "@/services/teamA/client";
import { toCanonicalFileType } from "@/types/teamA";
import { extractYoutubeVideoId } from "@/lib/validation";
import {
  IN_PROGRESS_STATUSES,
  ingestTimeoutFor,
  isLeaseLostError,
  leaseExpiry,
  leaseTtlFor,
  newLeaseOwner,
  startLeaseHeartbeat,
} from "@/lib/processingRecovery";

/**
 * Stage 9 (Upload Reliability, Retry Safety, User-Friendly Errors).
 *
 * Extracted from app/api/workspaces/[id]/files/route.ts so the retry route
 * (app/api/workspaces/[id]/files/[fileId]/retry/route.ts) can reuse the
 * exact same hand-off logic rather than duplicating it — a retry IS just
 * another hand-off attempt for the same File, not a separate code path.
 */

export function serializeFile(file: HydratedDocument<FileDoc>) {
  return {
    id: file._id.toString(),
    originalName: file.originalName,
    type: file.type,
    status: file.status,
    processingError: file.processingError ?? null,
    storageUrl: file.storageUrl,
    createdAt: file.createdAt,
    sizeBytes: file.sizeBytes ?? null,
  };
}

/**
 * Maps an ingestion-hand-off failure to a single, fixed, actionable
 * message safe to show a user — NEVER the raw `error.message` (which,
 * for a `TeamASubmitError`, is only ever a bare HTTP status number today,
 * but is not a contract this function should depend on staying that way),
 * a stack trace, or any other backend-internal detail. Every branch here
 * is a hardcoded string; nothing from `error` is ever interpolated into
 * the returned message.
 *
 * Status codes matched to team4a/app/api/canonical_ingest.py's own
 * documented response contract: 409 (DocumentAlreadyLockedError — an
 * ingestion attempt is already in progress for this document), 404
 * (ABORTED_MISSING_FILE), 422 (untrusted/invalid file_url), 401/403 (the
 * internal service JWT was rejected — a configuration problem, not
 * something the end user caused or can fix by retrying differently), 502
 * (the source file/video could not be retrieved). Anything else
 * (unexpected status, a network-level failure with no status at all, a
 * non-`TeamASubmitError` exception) gets the same single generic fallback
 * — deliberately not enumerated further, since inventing a distinct
 * message per unknown case would risk leaking implementation detail
 * through word choice alone.
 */
export function describeIngestionFailure(error: unknown, materialType?: FileDoc["type"]): string {
  if (materialType === "youtube_url") {
    return describeYoutubeIngestionFailure(error);
  }
  if (materialType === "video") {
    return describeVideoIngestionFailure(error);
  }
  if (error instanceof TeamASubmitError) {
    switch (error.status) {
      case 409:
        return "This file is already being processed. Please wait a moment, then refresh and try again.";
      case 404:
        return "We couldn't find your uploaded file to process it. Please try uploading it again.";
      case 413:
        // Integration audit fix: the backend's own size/length limit
        // (previously fell through to the generic message).
        return "This file is too large or too long to process. Please upload a smaller file.";
      case 422:
        return "We couldn't read the text in this file. It may be password-protected, damaged, or a scan that is too unclear to read. Please try another copy of the file.";
      case 401:
      case 403:
        return "We couldn't authorize this upload right now. Please try again shortly.";
      case 502:
        return "We couldn't retrieve or process your file right now. Please try again in a few minutes.";
      default:
        return "Something went wrong while processing your file. Please try again.";
    }
  }
  return "Something went wrong while processing your file. Please try again.";
}

/**
 * Task 4 (YouTube verification): the file-upload wording above ("This
 * file's source could not be validated") was shown for YouTube links too,
 * e.g. for a deleted video or one without captions, which tells the user
 * nothing useful. Same rules as describeIngestionFailure: fixed strings
 * only, keyed on the backend's documented status codes
 * (app/api/ingest_v1.py `_FAILURE_STATUS`): 422 = the video or its
 * captions are unavailable (`no_text`) or the link was refused; 502 =
 * YouTube could not be reached or blocked the caption request
 * (`fetch_failed`); 413 = transcript too long, or a video over the length limit whose audio had to be transcribed (`too_long`).
 */
function describeYoutubeIngestionFailure(error: unknown): string {
  if (error instanceof TeamASubmitError) {
    switch (error.status) {
      case 413:
        return "This video is too long to process. Please try a shorter video (videos without usable English captions can be up to 1 hour long).";
      case 422:
        return "This YouTube video could not be processed. It may be private, unavailable, or have no captions. Please check the link or try another video.";
      case 502:
        return "YouTube isn't sharing this video's captions right now. Please try again in a few minutes, or upload the lecture as an MP4 file instead.";
      case 404:
      case 409:
      case 401:
      case 403:
        // Not YouTube-specific: keep the existing wording.
        return describeIngestionFailure(error);
    }
  }
  return "Something went wrong while processing this YouTube video. Please try again.";
}

/**
 * MP4 uploads: the backend transcribes the speech locally (app/api/ingest_v1.py `_run_video`).
 * Same rules as above: fixed strings keyed on its documented statuses. 422 = no audio track, no
 * speech detected, or not a readable MP4 (`no_text` / `extract_failed` / `unsupported_type`);
 * 413 = larger than the upload limit or longer than the duration limit (`file_too_large` / `too_long`).
 */
function describeVideoIngestionFailure(error: unknown): string {
  if (error instanceof TeamASubmitError) {
    switch (error.status) {
      case 413:
        return "This video is too large or too long to process (up to 500 MB and 1 hour). Please upload a shorter video.";
      case 422:
        return "This video could not be transcribed. It may have no audio or speech, or it is not a standard MP4 file. Please try another video.";
      case 502:
      case 503:
        return "We couldn't transcribe this video right now. Please try again in a few minutes.";
      default:
        return describeIngestionFailure(error);
    }
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "This video took too long to transcribe. Please try a shorter video.";
  }
  return "Something went wrong while processing this video. Please try again.";
}

/**
 * Drives a File through the Team A hand-off (docs/decisions.md §6/§9):
 * submit → store ingestionId → check status → store the result. Uses
 * whichever implementation getTeamAService() currently resolves to (mock
 * by default) — this function has no idea, and doesn't need to, whether
 * it's talking to the mock or a real service.
 *
 * Runs synchronously within the calling request — the REAL canonical
 * `/v1/ingest` is itself synchronous (it runs the full pipeline to
 * completion before responding).
 *
 * Stage 9: also the RETRY mechanism — calling this again on a File whose
 * previous attempt failed re-mints a fresh retrieval URL and re-submits
 * with the SAME `document_id` (this File's own `_id`), never re-storing
 * bytes or creating a new File. Team A's own ingestion lock/generation
 * mechanism (team4a/app/pipeline/ingestion_lock.py) is what makes this
 * safe against duplicate ingestion — this function neither reimplements
 * nor weakens that; it just calls `/v1/ingest` again, exactly as a first
 * attempt would.
 *
 * CANONICAL CONTRACT (Phase 2A freeze, unchanged): `document_id` is this
 * File's own `_id`. `workspace_id`/`user_id` are NEVER part of the wire
 * body sent to `/v1/ingest` — they're wired in as the SEPARATE `context`
 * argument to `teamA.submit()`, used only to mint the internal service
 * JWT, never to populate the request body. `userId` here is the
 * authenticated session's own id; `file.workspaceId` must already have
 * been confirmed by the caller's own `assertOwnership()` call before this
 * function is ever invoked (Requirement 5).
 */
/**
 * The URL sent to Team 4A for a YouTube material: the plain single-video link. A link copied from a
 * playlist (`watch?v=ID&list=...&index=90`) made the backend's title lookup walk the WHOLE playlist —
 * minutes for a long one, and an error on any private video in it — so ingestion ran past its deadline
 * and the video failed. The stored link (`storageUrl`, used by the player) is left unchanged.
 */
export function singleVideoYoutubeUrl(url: string): string {
  const videoId = extractYoutubeVideoId(url);
  return videoId ? `https://www.youtube.com/watch?v=${videoId}` : url;
}

export async function handOffToTeamA(
  file: HydratedDocument<FileDoc>,
  userId: string,
  /** Task 18: the lease owner the File was CREATED with by this same request (new uploads only). */
  createdWithLeaseOwner?: string
): Promise<HydratedDocument<FileDoc>> {
  const teamA = getTeamAService();

  // Task 18 — this attempt's processing lease (lib/processingRecovery.ts).
  //  - NEW upload: the File was created WITH a lease by this request (`createdWithLeaseOwner`, written in
  //    the same insert as the "uploading" record), so there is no unleased moment. It is not acquired
  //    again; this conditional save only CONFIRMS, atomically and before anything is submitted, that the
  //    attempt still owns it and the File is still in progress (not recovered, retried or deleted), and
  //    renews it.
  //  - Retry / re-hand-off of an existing (failed) File: a fresh lease is acquired, conditional on the
  //    exact status and owner this request observed, so of two concurrent attempts only one wins; the
  //    other returns the current record without submitting anything.
  // Either way a File deleted meanwhile is never recreated (save() of an existing document never upserts).
  const inheritsCreationLease =
    createdWithLeaseOwner !== undefined && file.processingLeaseOwner === createdWithLeaseOwner;
  const owner = inheritsCreationLease ? createdWithLeaseOwner : newLeaseOwner();
  // MP4s are transcribed by the backend before indexing, so they get a longer deadline and lease.
  const leaseTtlMs = leaseTtlFor(file.type);
  file.$where = inheritsCreationLease
    ? { processingLeaseOwner: owner, status: { $in: [...IN_PROGRESS_STATUSES] } }
    : { status: file.status, processingLeaseOwner: file.processingLeaseOwner ?? null };
  file.status = "processing";
  file.processingError = null;
  file.processingLeaseOwner = owner;
  file.processingLeaseExpiresAt = leaseExpiry(Date.now(), leaseTtlMs);
  try {
    await file.save();
  } catch (error) {
    file.$where = {};
    if (isLeaseLostError(error)) return currentStateOf(file);
    throw error;
  }

  // From here on every write is conditional on still owning the lease: once recovery, a newer attempt
  // or a delete has taken the File, this attempt's late writes are dropped instead of overwriting.
  file.$where = { processingLeaseOwner: owner };
  const stopHeartbeat = startLeaseHeartbeat(file._id, owner, leaseTtlMs);
  // Task 18 fencing: the Team A request's hard deadline starts NOW — right after the lease (expiry =
  // now + LEASE_TTL_MS) was written — and aborts the request itself. Because LEASE_TTL_MS exceeds this
  // deadline, the lease can only be recovered after this request is over, so a retry never overlaps it
  // (see the FENCING INVARIANT in lib/processingRecovery.ts).
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(
    () => deadline.abort(new DOMException("Team A ingestion request exceeded its deadline.", "TimeoutError")),
    ingestTimeoutFor(file.type)
  );
  (deadlineTimer as { unref?: () => void }).unref?.();
  let leaseLost = false;
  const saveOwned = async () => {
    try {
      await file.save();
    } catch (error) {
      if (isLeaseLostError(error)) leaseLost = true;
      throw error;
    }
  };

  try {
    try {
      // MVP M6 correction (round 2): the URL sent to Team 4A is minted
      // fresh here, for THIS ingestion attempt only -- see
      // services/storage.ts's `mintLocalStorageRetrievalUrl` for why this
      // must be separate from `file.storageUrl` itself (which is
      // permanent, capability-free, and browser-session-protected for
      // citation clicks).
      const fileUrlForIngestion =
        file.type === "youtube_url"
          ? singleVideoYoutubeUrl(file.storageUrl)
          : await mintLocalStorageRetrievalUrl({
              storageUrl: file.storageUrl,
              storageProvider: file.storageProvider,
              publicId: file.publicId,
              workspaceId: file.workspaceId.toString(),
            });

      const { ingestionId } = await teamA.submit(
        {
          document_id: file._id.toString(),
          file_type: toCanonicalFileType(file.type),
          file_url: fileUrlForIngestion,
        },
        { sub: userId, workspace_id: file.workspaceId.toString() },
        { signal: deadline.signal }
      );

      file.ingestionId = ingestionId;
      file.status = "processing";
      // Still in progress, so the record must carry a live expiry (it may have been removed by recovery
      // if this attempt was presumed dead): a crash right after this write stays recoverable.
      file.processingLeaseExpiresAt = leaseExpiry(Date.now(), leaseTtlMs);
      await saveOwned();

      const statusResult = await teamA.checkStatus(ingestionId);
      file.status = statusResult.status;
      // Stage 9: a "failed" outcome from checkStatus() gets the same safe,
      // fixed message as the catch block below, never `statusResult.error`
      // forwarded verbatim -- defense in depth, even though neither the
      // real nor the mock Team A client populates that field with anything
      // today.
      file.processingError = statusResult.status === "failed" ? describeIngestionFailure(undefined, file.type) : null;
      file.processingLeaseExpiresAt = undefined; // finished: the lease is released
      await saveOwned();
    } catch (error) {
      if (leaseLost) throw error;
      file.status = "failed";
      file.processingError = describeIngestionFailure(error, file.type);
      file.processingLeaseExpiresAt = undefined;
      await saveOwned();
    }
  } catch (error) {
    if (!leaseLost) throw error;
    return currentStateOf(file);
  } finally {
    clearTimeout(deadlineTimer);
    stopHeartbeat();
    file.$where = {};
  }

  return file;
}

/** Task 18: the File as it is now in the database (another attempt / recovery / delete won the lease). */
async function currentStateOf(file: HydratedDocument<FileDoc>): Promise<HydratedDocument<FileDoc>> {
  return (await FileModel.findById(file._id)) ?? file;
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000;
}

export type ResolvedUploadedFile =
  | { conflict: true }
  | {
      conflict: false;
      file: HydratedDocument<FileDoc>;
      alreadyReady: boolean;
      /** True whenever an EXISTING File was found and reused (whether
       * already "ready" or "failed" and retried) — false only for a
       * genuinely new File. Callers use this to pick the HTTP status:
       * 200 for a reuse, 201 only for an actual creation. */
      reused: boolean;
      /** Task 8: true when the reused File was found by identical content in the same workspace
       * (rather than by the same upload's idempotency key). */
      reusedByContent?: boolean;
      /** Task 13: true when the reused File was found by the same YouTube video id in the same workspace. */
      reusedByVideoId?: boolean;
    };

/**
 * The workspace-scoped identity that makes two separate submissions "the same material":
 * identical bytes for an uploaded file (Task 8), or the same canonical video id for a YouTube link
 * (Task 13). A bare string is the Task 8 content hash (the original signature).
 */
export type DuplicateIdentity = { contentSha256: string } | { youtubeVideoId: string };

/**
 * Task 13 — the existing YouTube File for `videoId` in this workspace, if any. Records created since
 * Task 13 carry `youtubeVideoId` (and the unique index); a YouTube record added before it has no such
 * field, so those few per-workspace records are matched by re-deriving the id from their stored URL
 * (read-only: nothing is back-filled here). The oldest legacy match wins.
 */
export async function findExistingYoutubeFile(
  workspaceId: string,
  videoId: string
): Promise<HydratedDocument<FileDoc> | null> {
  const indexed = await FileModel.findOne({ workspaceId, youtubeVideoId: videoId });
  if (indexed) {
    return indexed;
  }
  const legacy: unknown = await FileModel.find(
    { workspaceId, type: "youtube_url", youtubeVideoId: { $exists: false } },
    null,
    { sort: { createdAt: 1 } }
  );
  if (!Array.isArray(legacy)) {
    return null;
  }
  return (legacy as HydratedDocument<FileDoc>[]).find((file) => extractYoutubeVideoId(file.storageUrl) === videoId) ?? null;
}

function findByIdentity(workspaceId: string, identity: DuplicateIdentity): Promise<HydratedDocument<FileDoc> | null> {
  if ("contentSha256" in identity) {
    return FileModel.findOne({ workspaceId, contentSha256: identity.contentSha256 });
  }
  return findExistingYoutubeFile(workspaceId, identity.youtubeVideoId);
}

/**
 * Stage 9 — resolves the File a single upload request should hand off to
 * Team A: reuses an existing attempt (by `uploadIdempotencyKey`, the
 * SAME key across every retry of one logical upload — see File.ts's own
 * doc comment) when one is found, or creates a brand-new File via
 * `createFile()` otherwise.
 *
 * This is the actual duplicate-prevention mechanism (Requirement 3): a
 * retry whose earlier response the client never received (a network
 * failure with a genuinely ambiguous outcome) sends the SAME
 * `uploadIdempotencyKey` again, and this function tells the caller
 * exactly what already happened, instead of blindly creating a second
 * File + re-storing a second copy of the same bytes:
 *   - existing "ready"      -> already fully succeeded; reuse as-is.
 *   - existing "failed"     -> reuse the SAME File for a fresh
 *     handOffToTeamA() attempt (never re-stores bytes, never creates a
 *     second File).
 *   - existing "uploading"/"processing" -> `{conflict: true}` — a
 *     genuinely concurrent duplicate submission (Requirement 5); the
 *     caller returns 409 without touching anything.
 *   - no existing match     -> calls `createFile()`; if that itself
 *     races another request with the same key (the unique+sparse index
 *     rejects the second insert with a MongoDB duplicate-key error),
 *     re-reads and treats it exactly like an "existing" match instead of
 *     surfacing a raw 500.
 *
 * When `uploadIdempotencyKey` is omitted entirely (never sent — should
 * not happen from this project's own, updated upload UI, but this
 * function makes no assumption about every caller), this is a pure
 * pass-through to `createFile()` — the exact pre-Stage-9 behavior.
 */
export async function resolveUploadedFile(
  workspaceId: string,
  uploadIdempotencyKey: string | undefined,
  createFile: () => Promise<HydratedDocument<FileDoc>>,
  duplicateIdentity?: string | DuplicateIdentity
): Promise<ResolvedUploadedFile> {
  const identity: DuplicateIdentity | undefined =
    typeof duplicateIdentity === "string" ? { contentSha256: duplicateIdentity } : duplicateIdentity;

  if (uploadIdempotencyKey) {
    const existing = await FileModel.findOne({ workspaceId, uploadIdempotencyKey });
    if (existing) {
      return resolveExistingAttempt(existing);
    }
  }

  // Task 8 — identical content already in THIS workspace is reused (never a second record, a second copy
  // of the bytes or a second ingestion). Scoped by workspaceId, so another workspace is unaffected, and
  // keyed by content, so the same file NAME with different content is a new File.
  // Task 13 — likewise the same YouTube video id in THIS workspace, whatever URL form was submitted.
  if (identity) {
    const same = await findByIdentity(workspaceId, identity);
    if (same) {
      return resolveExistingAttempt(same, identity);
    }
  }

  try {
    const file = await createFile();
    return { conflict: false, file, alreadyReady: false, reused: false };
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      if (uploadIdempotencyKey) {
        const existing = await FileModel.findOne({ workspaceId, uploadIdempotencyKey });
        if (existing) {
          return resolveExistingAttempt(existing);
        }
      }
      // Task 8 / Task 13: a concurrent submission of the same content or the same video won the unique
      // (workspaceId, contentSha256) or (workspaceId, youtubeVideoId) index.
      if (identity) {
        const same = await findByIdentity(workspaceId, identity);
        if (same) {
          return resolveExistingAttempt(same, identity);
        }
      }
    }
    throw error;
  }
}

function resolveExistingAttempt(existing: HydratedDocument<FileDoc>, matchedBy?: DuplicateIdentity): ResolvedUploadedFile {
  if (existing.status === "uploading" || existing.status === "processing") {
    return { conflict: true };
  }
  // "ready" -> alreadyReady: true (caller returns it as-is, no re-hand-off).
  // "failed" -> alreadyReady: false (caller re-runs handOffToTeamA on it).
  return {
    conflict: false,
    file: existing,
    alreadyReady: existing.status === "ready",
    reused: true,
    ...(matchedBy && "contentSha256" in matchedBy ? { reusedByContent: true } : {}),
    ...(matchedBy && "youtubeVideoId" in matchedBy ? { reusedByVideoId: true } : {}),
  };
}
