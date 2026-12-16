import { randomUUID } from "crypto";
import type { Types } from "mongoose";

import { FileModel } from "@/models/File";

/**
 * Task 18 — recovery of files left in "uploading"/"processing" by a process that died or restarted.
 *
 * WHY A LEASE: ingestion runs synchronously inside the upload/retry HTTP request
 * (lib/ingestion.ts handOffToTeamA -> Team A `POST /v1/ingest`, which answers only when the pipeline
 * has finished). There is no queue or worker table, so a record's status alone cannot tell "a live
 * request is still working on it" from "the process that was working on it is gone". A timestamp
 * alone cannot either: a legitimate CPU-only ingestion can take many minutes.
 *
 * So every hand-off attempt holds a LEASE on its File:
 *   - acquired atomically when the attempt starts (conditional save: only from the state it observed);
 *   - renewed every HEARTBEAT_INTERVAL_MS while the attempt's request is alive (conditional on still
 *     owning it and the file still being in progress);
 *   - every later status write of the attempt is conditional on still owning it.
 * A process that dies stops renewing. Only when a lease has EXPIRED (no renewal for LEASE_TTL_MS, i.e.
 * several missed heartbeats) is the record treated as abandoned. However long an ingestion takes, a
 * live attempt keeps its lease.
 *
 * RECOVERY (`recoverAbandonedProcessing`) is a single `updateMany` whose filter is evaluated atomically
 * per document by MongoDB: status in (uploading, processing) AND lease expired. A heartbeat that lands
 * first, a completion (status ready/failed) or a delete makes a document no longer match, so recovery
 * can never overwrite them; two instances recovering at once simply split (or both miss) the matches.
 * The record is preserved (ownership, metadata, stored bytes); only status/processingError change and
 * the expiry is removed. The existing Retry action then works as for any failed file.
 *
 * Records without a lease (created before Task 18) are NEVER matched (`$lt` does not match a missing
 * field): there is no evidence about them. See scripts/recover-legacy-stuck-files.ts.
 */

/**
 * Hard deadline of one attempt's Team A request (`POST /v1/ingest` is synchronous). lib/ingestion.ts
 * aborts the HTTP request itself when it passes. 5 minutes = Node's built-in fetch header timeout
 * (undici `headersTimeout`, 300 s), which already bounded this request in practice; it is now explicit,
 * cancels the request, and is part of the lease arithmetic below.
 */
export const TEAM_A_INGEST_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Lease duration and renewal cadence. A live attempt renews every 30 s; its lease only expires after
 * 6 minutes without ANY successful renewal (~11 consecutive failed heartbeats, or an event-loop stall of
 * up to ~5.5 minutes). Each renewal sets the expiry relative to the time it is written, so the first
 * heartbeat after a stall restores the full lease.
 *
 * FENCING INVARIANT: LEASE_TTL_MS > TEAM_A_INGEST_TIMEOUT_MS (+ margin). An attempt writes its lease
 * (expiry = now + LEASE_TTL_MS) immediately before it starts the deadline and submits, and heartbeats
 * only push the expiry later. So recovery — which needs the expiry to have PASSED — can first act at
 * least LEASE_TTL_MS after the submission started, by which time the deadline (TEAM_A_INGEST_TIMEOUT_MS)
 * has already aborted that request or it has completed. Hence a retry (which needs the file to be
 * failed) can never run while the previous attempt's Team A request is still in flight — as long as
 * that process's timers run. A process FROZEN for longer than the lease is the one case timers cannot
 * cover; then ownership fencing still drops the old attempt's writes, and the backend's own open-job
 * rule (409 "document already has an open job") still prevents two concurrent ingestion jobs.
 */
export const LEASE_TTL_MS = 6 * 60 * 1000;
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;
/** Minimum time between an attempt's deadline and the earliest moment its lease can be recovered. */
export const FENCE_MARGIN_MS = LEASE_TTL_MS - TEAM_A_INGEST_TIMEOUT_MS;

/**
 * MP4 uploads: the backend transcribes the speech on this computer's CPU before indexing (about a
 * quarter of the video's length, and the video may be up to an hour long), so their synchronous
 * request gets a longer deadline and lease. The same fencing invariant holds:
 * VIDEO_LEASE_TTL_MS > VIDEO_INGEST_TIMEOUT_MS (+ the same margin). YouTube links get the same values:
 * when YouTube's captions cannot be used (blocked, missing or not English) the backend transcribes the
 * video's audio the same way. PDFs get the same values too (found live 2026-12-16): with the remote
 * Qwen3 embedding model a 4.6 MB PDF (1,035 passages) took 8.5 minutes, so the 5-minute deadline aborted
 * the request while the backend kept working, and the automatic retry got "already being processed".
 */
export const VIDEO_INGEST_TIMEOUT_MS = 30 * 60 * 1000;
export const VIDEO_LEASE_TTL_MS = VIDEO_INGEST_TIMEOUT_MS + FENCE_MARGIN_MS;

function transcribesSpeech(type: string): boolean {
  return type === "video" || type === "youtube_url";
}

function takesLong(type: string): boolean {
  return transcribesSpeech(type) || type === "pdf";
}

/** The hard deadline of one Team A request for a material of `type`. */
export function ingestTimeoutFor(type: string): number {
  return takesLong(type) ? VIDEO_INGEST_TIMEOUT_MS : TEAM_A_INGEST_TIMEOUT_MS;
}

/** The lease duration of one hand-off attempt for a material of `type` (always > its deadline). */
export function leaseTtlFor(type: string): number {
  return takesLong(type) ? VIDEO_LEASE_TTL_MS : LEASE_TTL_MS;
}
export const IN_PROGRESS_STATUSES = ["uploading", "processing"] as const;

/** Shown on a recovered file's card (fixed text; never a server detail). */
export const PROCESSING_INTERRUPTED_MESSAGE =
  "Processing was interrupted because the server restarted before it finished. Please use Retry to process this file again.";

/** Identifies this process in lease owner tokens (diagnostics only; ownership is the whole token). */
const PROCESS_TAG = randomUUID().slice(0, 8);

/** A fresh, unguessable owner token for one hand-off attempt. */
export function newLeaseOwner(): string {
  return `${PROCESS_TAG}:${randomUUID()}`;
}

export function leaseExpiry(now = Date.now(), ttlMs = LEASE_TTL_MS): Date {
  return new Date(now + ttlMs);
}

/** The filter selecting abandoned files (exported for tests and the legacy script's documentation). */
export function abandonedFilter(now: Date, workspaceId?: string): Record<string, unknown> {
  return {
    ...(workspaceId ? { workspaceId } : {}),
    status: { $in: [...IN_PROGRESS_STATUSES] },
    processingLeaseExpiresAt: { $lt: now },
  };
}

/**
 * Marks abandoned files (expired lease) as failed with PROCESSING_INTERRUPTED_MESSAGE. Scoped to one
 * workspace when `workspaceId` is given (the API routes always pass the already-authorized workspace).
 * Returns how many files were recovered. Never throws: a recovery failure must not break the caller.
 */
export async function recoverAbandonedProcessing(options: { workspaceId?: string; now?: Date } = {}): Promise<number> {
  const now = options.now ?? new Date();
  try {
    const result = await FileModel.updateMany(abandonedFilter(now, options.workspaceId), {
      $set: { status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE },
      $unset: { processingLeaseExpiresAt: "" },
    });
    const recovered = result?.modifiedCount ?? 0;
    if (recovered > 0) {
      console.warn(`[ingestion] Recovered ${recovered} file(s) abandoned in processing (expired lease).`);
    }
    return recovered;
  } catch (error) {
    console.warn(
      "[ingestion] Abandoned-processing recovery skipped:",
      error instanceof Error ? error.name : "Unknown error"
    );
    return 0;
  }
}

/** The atomic filter of a heartbeat: only `owner`, only while the file is still in progress. */
export function heartbeatFilter(fileId: Types.ObjectId, owner: string): Record<string, unknown> {
  return { _id: fileId, processingLeaseOwner: owner, status: { $in: [...IN_PROGRESS_STATUSES] } };
}

/**
 * Renews `owner`'s lease every HEARTBEAT_INTERVAL_MS until the returned stop function is called.
 *  - The renewal is conditional (`heartbeatFilter`), so it can never revive a recovered, completed,
 *    retried-by-another-attempt or deleted file.
 *  - A FAILED renewal (database error, timeout) is only logged: the next tick tries again; the lease
 *    survives LEASE_TTL_MS of failures.
 *  - A renewal that matches NOTHING means the lease is gone for good (recovered, taken over by a retry,
 *    completed, deleted): the heartbeat stops itself; the attempt's own owned writes will be refused too.
 */
export function startLeaseHeartbeat(fileId: Types.ObjectId, owner: string, ttlMs = LEASE_TTL_MS): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    FileModel.updateOne(heartbeatFilter(fileId, owner), {
      $set: { processingLeaseExpiresAt: leaseExpiry(Date.now(), ttlMs) },
    })
      .then((result) => {
        if (!stopped && result && result.matchedCount === 0) {
          stopped = true;
          clearInterval(timer);
        }
      })
      .catch((error: unknown) => {
        console.warn("[ingestion] Lease heartbeat failed:", error instanceof Error ? error.name : "Unknown error");
      });
  }, HEARTBEAT_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** The lease fields a brand-new File is created with (Task 18: no unleased in-progress record). */
export function initialLease(owner: string): { processingLeaseOwner: string; processingLeaseExpiresAt: Date } {
  return { processingLeaseOwner: owner, processingLeaseExpiresAt: leaseExpiry() };
}

/** Mongoose's error when a conditional save matched no document (lease lost, or the file was deleted). */
export function isLeaseLostError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "DocumentNotFoundError";
}

/**
 * Task 18 — the filter for LEGACY stuck files: in progress, created before leases existed (no lease
 * fields at all), and not updated since `olderThan`. Used ONLY by the operator script
 * scripts/recover-legacy-stuck-files.ts, never automatically: without a lease there is no proof that no
 * process is working on them, so an operator must confirm that every application instance running the
 * pre-lease code has been stopped. The filter is re-evaluated atomically per document at write time.
 */
export function legacyStuckFilter(olderThan: Date): Record<string, unknown> {
  return {
    status: { $in: [...IN_PROGRESS_STATUSES] },
    processingLeaseOwner: { $exists: false },
    processingLeaseExpiresAt: { $exists: false },
    updatedAt: { $lt: olderThan },
  };
}
