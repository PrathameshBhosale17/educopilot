import { createHash } from "crypto";
import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { connectToDatabase } from "@/lib/mongodb";
import { assertOwnership, OwnershipError } from "@/lib/ownership";
import { findExistingYoutubeFile, handOffToTeamA, resolveUploadedFile, serializeFile } from "@/lib/ingestion";
import { FileModel } from "@/models/File";
import { initialLease, newLeaseOwner, recoverAbandonedProcessing } from "@/lib/processingRecovery";
import { extractYoutubeVideoId, validateUploadedFile, validateYoutubeUrl } from "@/lib/validation";
import { deleteStoredFile, storeFile, referenceYoutubeUrl } from "@/services/storage";

/** A blank/whitespace-only value is treated the same as "not sent" — the
 * upload UI always sends a real crypto.randomUUID(), so this only ever
 * matters for a malformed/manual request. */
function readIdempotencyKey(formData: FormData): string | undefined {
  const value = formData.get("uploadIdempotencyKey");
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * GET /api/workspaces/[id]/files — materials belonging to this workspace,
 * only if the requester owns it.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { id: workspaceId } = await params;

  await connectToDatabase();

  try {
    await assertOwnership(workspaceId, session.user.id);
  } catch (error) {
    if (error instanceof OwnershipError) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    throw error;
  }

  // Task 18: files whose processing lease expired (their process died/restarted) become "failed"
  // with an "interrupted" message before listing, so the polling UI stops showing them as processing.
  // Scoped to this already-authorized workspace; never throws.
  await recoverAbandonedProcessing({ workspaceId });

  const files = await FileModel.find({ workspaceId }).sort({ createdAt: -1 });

  return NextResponse.json(files.map(serializeFile));
}

/**
 * POST /api/workspaces/[id]/files — upload a PDF/MP4, or register a
 * YouTube URL, into this workspace.
 *
 * Accepts multipart/form-data with a `type` field ("pdf" | "video" |
 * "youtube_url") plus either a `file` field (pdf/video) or a `youtubeUrl`
 * field. A single uniform request shape for all three material types keeps
 * the client and this route simple, rather than branching on Content-Type.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { id: workspaceId } = await params;

  await connectToDatabase();

  try {
    await assertOwnership(workspaceId, session.user.id);
  } catch (error) {
    if (error instanceof OwnershipError) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    throw error;
  }

  // Task 18: an abandoned (expired-lease) duplicate must not block this upload with a permanent 409 —
  // recovered to "failed" first, it is reused by the existing duplicate handling (Task 8 / Task 13).
  await recoverAbandonedProcessing({ workspaceId });

  const formData = await request.formData().catch(() => null);
  if (!formData) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const materialType = formData.get("type");
  const idempotencyKey = readIdempotencyKey(formData);

  if (materialType === "youtube_url") {
    const url = formData.get("youtubeUrl");
    const { valid, error } = validateYoutubeUrl(url);

    if (!valid || typeof url !== "string") {
      return NextResponse.json({ error }, { status: 400 });
    }

    // Task 13 — the canonical video id is this material's identity in the workspace: every accepted URL
    // form of the same video maps to it (validateYoutubeUrl above guarantees it exists).
    const trimmedUrl = url.trim();
    const youtubeVideoId = extractYoutubeVideoId(trimmedUrl);
    if (!youtubeVideoId) {
      return NextResponse.json({ error: "Enter a valid YouTube video URL." }, { status: 400 });
    }

    // Stage 9: `storeFile`/`referenceYoutubeUrl` only ever run INSIDE this
    // closure, which `resolveUploadedFile` only calls when no existing
    // attempt for this exact `uploadIdempotencyKey` was found — a retry
    // of an ambiguous-outcome request never re-registers/re-stores.
    // Task 13: nor when this workspace already has this video; a concurrent submission of the same video
    // loses the unique (workspaceId, youtubeVideoId) index inside the closure and reuses the winner.
    // Task 18: the lease is generated BEFORE the File exists and written in the same insert as the
    // "uploading" record, so a crash at any later point leaves a record automatic recovery can handle.
    const leaseOwner = newLeaseOwner();
    const resolved = await resolveUploadedFile(
      workspaceId,
      idempotencyKey,
      async () => {
        const stored = referenceYoutubeUrl(trimmedUrl);
        return FileModel.create({
          workspaceId,
          userId: session.user.id,
          originalName: trimmedUrl,
          type: "youtube_url",
          storageUrl: stored.storageUrl,
          storageProvider: stored.storageProvider,
          status: "uploading",
          uploadIdempotencyKey: idempotencyKey,
          youtubeVideoId,
          ...initialLease(leaseOwner),
        });
      },
      { youtubeVideoId }
    );

    if (resolved.conflict) {
      // The same video (or this same request) is still being added. Name it so the client can point the
      // user at it; the lookup is scoped to this already-authorized workspace.
      const inProgress = await findExistingYoutubeFile(workspaceId, youtubeVideoId);
      return NextResponse.json(
        inProgress
          ? {
              error: "This video is already being added to this workspace. Please wait for it to finish processing.",
              duplicate: true,
              existingFile: serializeFile(inProgress),
            }
          : { error: "This upload is already in progress. Please wait a moment before trying again." },
        { status: 409 }
      );
    }

    // Task 13: an existing File for the same video is returned exactly as it is — never re-ingested,
    // re-registered or deleted (a failed one keeps its own Retry action).
    if (resolved.reusedByVideoId) {
      return NextResponse.json({ ...serializeFile(resolved.file), reusedExisting: true }, { status: 200 });
    }

    // Task 18: a File created by THIS request continues under its creation lease; a reused (failed) File
    // gets a fresh lease inside handOffToTeamA.
    const finished = resolved.alreadyReady
      ? resolved.file
      : await handOffToTeamA(resolved.file, session.user.id, resolved.reused ? undefined : leaseOwner);
    return NextResponse.json(serializeFile(finished), { status: resolved.reused ? 200 : 201 });
  }

  if (materialType === "pdf" || materialType === "video") {
    const uploaded = formData.get("file");
    const { valid, error } = validateUploadedFile(uploaded, materialType);

    if (!valid || !(uploaded instanceof globalThis.File)) {
      return NextResponse.json({ error }, { status: 400 });
    }

    // Stage 9: `storeFile()` (the actual byte-storage write) only ever
    // runs INSIDE this closure, which `resolveUploadedFile` only invokes
    // when no existing File already matches this `uploadIdempotencyKey`
    // — a retry whose earlier response the client never received (e.g.
    // a dropped connection AFTER the server had already stored the bytes
    // and created the File) is recognized by key and reused instead of
    // storing a second copy of the same content under a second File
    // document (Requirement 3).
    // Task 8 — identical content in this workspace reuses the existing File (see resolveUploadedFile).
    // Hashed only after the ownership check and validation above.
    const contentSha256 = createHash("sha256").update(Buffer.from(await uploaded.arrayBuffer())).digest("hex");

    // Task 18: see the YouTube branch — the lease is part of the insert itself.
    const leaseOwner = newLeaseOwner();
    const resolved = await resolveUploadedFile(
      workspaceId,
      idempotencyKey,
      async () => {
        const stored = await storeFile(uploaded, workspaceId);
        try {
          return await FileModel.create({
            workspaceId,
            userId: session.user.id,
            originalName: uploaded.name,
            type: materialType,
            storageUrl: stored.storageUrl,
            storageProvider: stored.storageProvider,
            publicId: stored.publicId,
            status: "uploading",
            sizeBytes: uploaded.size,
            uploadIdempotencyKey: idempotencyKey,
            contentSha256,
            ...initialLease(leaseOwner),
          });
        } catch (error) {
          // A concurrent upload of the same content (or the same key) won the unique index: do not leave
          // this request's copy of the bytes behind.
          await deleteStoredFile(stored.storageProvider, stored.publicId, workspaceId);
          throw error;
        }
      },
      contentSha256
    );

    if (resolved.conflict) {
      return NextResponse.json(
        { error: "This upload is already in progress. Please wait a moment before trying again." },
        { status: 409 }
      );
    }

    const finished = resolved.alreadyReady
      ? resolved.file
      : await handOffToTeamA(resolved.file, session.user.id, resolved.reused ? undefined : leaseOwner);
    return NextResponse.json(
      { ...serializeFile(finished), ...(resolved.reusedByContent ? { reusedExisting: true } : {}) },
      { status: resolved.reused ? 200 : 201 }
    );
  }

  return NextResponse.json({ error: "Unsupported material type." }, { status: 400 });
}
