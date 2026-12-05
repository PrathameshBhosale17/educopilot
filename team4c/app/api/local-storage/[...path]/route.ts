import { createReadStream } from "fs";
import { stat } from "fs/promises";
import { Readable } from "stream";
import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { connectToDatabase } from "@/lib/mongodb";
import { assertOwnership, OwnershipError } from "@/lib/ownership";
import { parseByteRange } from "@/lib/byteRange";
import { verifyLocalStorageCapabilityToken } from "@/lib/localStorageCapability";
import { resolveLocalStoragePath } from "@/services/storage";

/**
 * Serves files written by the local development storage mock
 * (services/storage.ts). Not used at all once a real STORAGE_PROVIDER is
 * configured — a real provider serves its own URLs directly.
 *
 * Path shape: /api/local-storage/<workspaceId>/<publicId>
 *
 * TWO independent ways to authorize a request, checked in this order:
 *
 * 1. MVP M6 correction: a `?capability=<token>` query parameter --
 *    a short-lived token minted by services/storage.ts at upload time,
 *    scoped to exactly this (workspaceId, publicId) pair (see
 *    lib/localStorageCapability.ts). This is what lets Team 4A's
 *    server-to-server Phase 2C-R resolver retrieve the bytes -- it has
 *    no browser session to present, and the canonical /v1/ingest
 *    contract supplies it with only the URL itself, so the URL must be
 *    self-authorizing. A present-but-invalid/expired/mismatched-resource
 *    token is REJECTED outright (falls through to 404, exactly like any
 *    other authorization failure below) -- it is never silently ignored
 *    in favor of a session check that was never going to succeed for a
 *    non-browser caller anyway.
 *
 * 2. The ORIGINAL, unchanged mechanism: the requester must be an
 *    authenticated browser session that owns the workspace the file
 *    lives under (exactly as before this correction, in every way --
 *    same `auth()` call, same `assertOwnership()` call, same error
 *    shapes). Without this, anyone with a guessed/leaked local-storage
 *    URL (that lacks a valid capability token) could read another
 *    student's uploaded material directly.
 *
 * Either path, once authorized, is subject to the SAME, unchanged
 * `resolveLocalStoragePath()` traversal check before any byte is read.
 */
const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  mp4: "video/mp4",
};

function contentTypeFor(publicId: string): string {
  const extension = publicId.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const { path: segments } = await params;
  const [workspaceId, publicId] = segments;

  if (!workspaceId || !publicId) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  const decodedPublicId = decodeURIComponent(publicId);
  const capabilityToken = new URL(request.url).searchParams.get("capability");

  let authorized = false;

  if (capabilityToken) {
    authorized = await verifyLocalStorageCapabilityToken(capabilityToken, {
      workspaceId,
      publicId: decodedPublicId,
    });
    // A capability token was SUPPLIED but is invalid/expired/scoped to a
    // different resource -- this is a rejection, not a silent fallthrough
    // to the browser-session path (which a non-browser caller like Team
    // 4A could never satisfy anyway).
    if (!authorized) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
  } else {
    const session = await auth();

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    }

    await connectToDatabase();

    try {
      await assertOwnership(workspaceId, session.user.id);
      authorized = true;
    } catch (error) {
      if (error instanceof OwnershipError) {
        return NextResponse.json({ error: "Not found." }, { status: 404 });
      }
      throw error;
    }
  }

  const resolvedPath = resolveLocalStoragePath(workspaceId, decodedPublicId);

  if (!resolvedPath) {
    // publicId resolved outside this workspace's directory (path traversal
    // attempt) — same safe 404 as any other "not found/not yours" case.
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  let size: number;
  try {
    const info = await stat(resolvedPath);
    if (!info.isFile()) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    size = info.size;
  } catch {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  // Without a Content-Type the browser shows a PDF as raw text instead of
  // opening its viewer (which is where citation links like #page=2 land).
  const headers: Record<string, string> = {
    "Content-Type": contentTypeFor(decodedPublicId),
    "Content-Disposition": "inline",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
  };

  // The file is streamed (an MP4 can be hundreds of MB), and a single byte range is honoured so the
  // video player can seek to a citation's timestamp without downloading everything before it.
  const range = parseByteRange(request.headers.get("range"), size);
  if (range === "unsatisfiable") {
    return new NextResponse(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const length = size === 0 ? 0 : end - start + 1;
  const body =
    length === 0
      ? null
      : (Readable.toWeb(createReadStream(resolvedPath, { start, end })) as unknown as ReadableStream<Uint8Array>);
  return new NextResponse(body, {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      "Content-Length": String(length),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}
