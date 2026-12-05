// @vitest-environment node
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { Types } from "mongoose";
import { mkdir, writeFile, rm } from "fs/promises";
import path from "path";

/**
 * MVP M6 local-storage retrieval correction — tests the REAL
 * `app/api/local-storage/[...path]/route.ts` GET handler directly (an
 * actual HTTP handler invocation, Requirement 22), proving:
 *
 *   18. the URL is fetchable via the capability token, with NO browser
 *       Auth.js session at all (`auth()` mocked to return `null`,
 *       simulating exactly what Team 4A's server-to-server resolver
 *       actually has -- nothing);
 *   19. a different/invalid/mismatched-resource capability is rejected;
 *   20. a browser session still cannot cross workspace boundaries
 *       (the ORIGINAL protection, completely unchanged);
 *   14. path traversal is still prevented on BOTH authorization paths.
 */

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/mongodb", () => ({
  connectToDatabase: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/models/Workspace", () => ({
  WorkspaceModel: { findById: vi.fn() },
}));

import { auth } from "@/lib/auth";
import { WorkspaceModel } from "@/models/Workspace";
import { GET } from "@/app/api/local-storage/[...path]/route";
import { mintLocalStorageCapabilityToken } from "@/lib/localStorageCapability";

const mockedAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>;
const mockedWorkspaceFindById = vi.mocked(WorkspaceModel.findById);

const LOCAL_STORAGE_ROOT = path.join(process.cwd(), ".local-uploads");
const originalAuthSecret = process.env.AUTH_SECRET;

function fakeSession(userId: string) {
  return { user: { id: userId, name: "Student", email: "s@example.test" }, expires: "2099-01-01" } as never;
}

function ownedWorkspace(id: string, ownerId: string) {
  return { _id: new Types.ObjectId(id), userId: new Types.ObjectId(ownerId), name: "DBMS" } as never;
}

// Phase 6B fix: tracks exactly which workspace subdirectories this file's
// tests create, so `afterEach` can delete only those instead of the
// entire shared `.local-uploads` root -- a blanket wipe there raced
// against other test FILES (Vitest runs files concurrently by default)
// writing their own fixtures under the same shared directory at the same
// time, causing an intermittent cross-file 404 in
// storage-canonical-integration.test.ts. See that file's own comment for
// the full root-cause writeup.
const createdWorkspaceDirs = new Set<string>();

async function writeRealLocalFile(workspaceId: string, publicId: string, contents: string) {
  const dir = path.join(LOCAL_STORAGE_ROOT, workspaceId);
  createdWorkspaceDirs.add(workspaceId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, publicId), contents);
}

function requestFor(workspaceId: string, publicId: string, capability?: string) {
  const query = capability ? `?capability=${encodeURIComponent(capability)}` : "";
  return new Request(`http://localhost/api/local-storage/${workspaceId}/${encodeURIComponent(publicId)}${query}`);
}

function paramsFor(workspaceId: string, publicId: string) {
  return { params: Promise.resolve({ path: [workspaceId, publicId] }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTH_SECRET = "test-secret-for-local-storage-capability-tokens";
});

afterEach(async () => {
  if (originalAuthSecret === undefined) {
    delete process.env.AUTH_SECRET;
  } else {
    process.env.AUTH_SECRET = originalAuthSecret;
  }
  await Promise.all(
    Array.from(createdWorkspaceDirs).map((workspaceId) =>
      rm(path.join(LOCAL_STORAGE_ROOT, workspaceId), { recursive: true, force: true })
    )
  );
  createdWorkspaceDirs.clear();
});

describe("GET /api/local-storage/[...path] — MVP M6 retrieval correction", () => {
  it("18: a valid capability token authorizes the request with NO browser session at all", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "abc-notes.pdf";
    await writeRealLocalFile(workspaceId, publicId, "pdf-bytes");

    mockedAuth.mockResolvedValue(null);

    const token = await mintLocalStorageCapabilityToken(workspaceId, publicId);
    const response = await GET(requestFor(workspaceId, publicId, token), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("pdf-bytes");
  });

  it("19a: a capability token minted for a DIFFERENT publicId is rejected", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(workspaceId, publicId, "pdf-bytes");
    mockedAuth.mockResolvedValue(null);

    const wrongToken = await mintLocalStorageCapabilityToken(workspaceId, "different-file.pdf");
    const response = await GET(requestFor(workspaceId, publicId, wrongToken), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(404);
  });

  it("19b: a capability token minted for a DIFFERENT workspaceId is rejected", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const otherWorkspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(workspaceId, publicId, "pdf-bytes");
    mockedAuth.mockResolvedValue(null);

    const wrongToken = await mintLocalStorageCapabilityToken(otherWorkspaceId, publicId);
    const response = await GET(requestFor(workspaceId, publicId, wrongToken), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(404);
  });

  it("19c: a garbage/malformed capability token is rejected, never falls through to succeed", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(workspaceId, publicId, "pdf-bytes");
    mockedAuth.mockResolvedValue(null);

    const response = await GET(
      requestFor(workspaceId, publicId, "not-a-real-token"),
      paramsFor(workspaceId, publicId)
    );

    expect(response.status).toBe(404);
  });

  it("19d: an EXPIRED capability token is rejected", async () => {
    const { SignJWT } = await import("jose");
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(workspaceId, publicId, "pdf-bytes");
    mockedAuth.mockResolvedValue(null);

    const expiredToken = await new SignJWT({ workspaceId, publicId })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 1000)
      .setIssuer("edu-copilot-team-c-local-storage")
      .setAudience("local-storage-capability")
      .setExpirationTime(Math.floor(Date.now() / 1000) - 500)
      .sign(new TextEncoder().encode(process.env.AUTH_SECRET!));

    const response = await GET(requestFor(workspaceId, publicId, expiredToken), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(404);
  });

  it("20: without a capability token, a browser session still cannot cross workspace boundaries (unchanged protection)", async () => {
    const userId = new Types.ObjectId().toString();
    const otherWorkspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(otherWorkspaceId, publicId, "someone-elses-bytes");

    mockedAuth.mockResolvedValue(fakeSession(userId));
    mockedWorkspaceFindById.mockResolvedValue(null as never);

    const response = await GET(requestFor(otherWorkspaceId, publicId), paramsFor(otherWorkspaceId, publicId));

    expect(response.status).toBe(404);
  });

  it("20b: without a capability token, an authenticated owner of the CORRECT workspace can still read the file (unchanged)", async () => {
    const userId = new Types.ObjectId().toString();
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(workspaceId, publicId, "my-own-bytes");

    mockedAuth.mockResolvedValue(fakeSession(userId));
    mockedWorkspaceFindById.mockResolvedValue(ownedWorkspace(workspaceId, userId));

    const response = await GET(requestFor(workspaceId, publicId), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("my-own-bytes");
  });

  it("serves a PDF as application/pdf, inline, so citation links open the browser's PDF viewer", async () => {
    const userId = new Types.ObjectId().toString();
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "lecture-notes.PDF";
    await writeRealLocalFile(workspaceId, publicId, "%PDF-1.4");

    mockedAuth.mockResolvedValue(fakeSession(userId));
    mockedWorkspaceFindById.mockResolvedValue(ownedWorkspace(workspaceId, userId));

    const response = await GET(requestFor(workspaceId, publicId), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe("inline");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("an unknown file type is never served as something a browser would render", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "page.html";
    await writeRealLocalFile(workspaceId, publicId, "<script>alert(1)</script>");
    mockedAuth.mockResolvedValue(null);

    const token = await mintLocalStorageCapabilityToken(workspaceId, publicId);
    const response = await GET(requestFor(workspaceId, publicId, token), paramsFor(workspaceId, publicId));

    expect(response.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("serves an MP4 as video/mp4 and advertises byte ranges", async () => {
    const userId = new Types.ObjectId().toString();
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "lecture.mp4";
    await writeRealLocalFile(workspaceId, publicId, "0123456789");
    mockedAuth.mockResolvedValue(fakeSession(userId));
    mockedWorkspaceFindById.mockResolvedValue(ownedWorkspace(workspaceId, userId));

    const response = await GET(requestFor(workspaceId, publicId), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-length")).toBe("10");
    expect(await response.text()).toBe("0123456789");
  });

  it.each([
    ["bytes=2-5", "2345", "bytes 2-5/10"],
    ["bytes=7-", "789", "bytes 7-9/10"],
    ["bytes=-3", "789", "bytes 7-9/10"],
    ["bytes=8-99", "89", "bytes 8-9/10"],
  ])("answers Range %s with 206 and only those bytes (video seeking)", async (range, body, contentRange) => {
    const userId = new Types.ObjectId().toString();
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "lecture.mp4";
    await writeRealLocalFile(workspaceId, publicId, "0123456789");
    mockedAuth.mockResolvedValue(fakeSession(userId));
    mockedWorkspaceFindById.mockResolvedValue(ownedWorkspace(workspaceId, userId));

    const request = new Request(`http://localhost/api/local-storage/${workspaceId}/${publicId}`, { headers: { range } });
    const response = await GET(request, paramsFor(workspaceId, publicId));

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(await response.text()).toBe(body);
  });

  it("answers an unsatisfiable range with 416 and the file size", async () => {
    const userId = new Types.ObjectId().toString();
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "lecture.mp4";
    await writeRealLocalFile(workspaceId, publicId, "0123456789");
    mockedAuth.mockResolvedValue(fakeSession(userId));
    mockedWorkspaceFindById.mockResolvedValue(ownedWorkspace(workspaceId, userId));

    const request = new Request(`http://localhost/api/local-storage/${workspaceId}/${publicId}`, {
      headers: { range: "bytes=10-20" },
    });
    const response = await GET(request, paramsFor(workspaceId, publicId));

    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
  });

  it("a range request is still refused without authorization", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "lecture.mp4";
    await writeRealLocalFile(workspaceId, publicId, "0123456789");
    mockedAuth.mockResolvedValue(null);

    const request = new Request(`http://localhost/api/local-storage/${workspaceId}/${publicId}`, {
      headers: { range: "bytes=0-3" },
    });
    const response = await GET(request, paramsFor(workspaceId, publicId));

    expect(response.status).toBe(401);
  });

  it("without a capability token and without a session, the request is rejected (unchanged 401)", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const publicId = "real-file.pdf";
    await writeRealLocalFile(workspaceId, publicId, "bytes");
    mockedAuth.mockResolvedValue(null);

    const response = await GET(requestFor(workspaceId, publicId), paramsFor(workspaceId, publicId));

    expect(response.status).toBe(401);
  });

  it("14: path traversal is still prevented even with a valid capability token", async () => {
    const workspaceId = new Types.ObjectId().toString();
    const traversalPublicId = "../../etc/passwd";
    mockedAuth.mockResolvedValue(null);

    const token = await mintLocalStorageCapabilityToken(workspaceId, traversalPublicId);
    const response = await GET(
      requestFor(workspaceId, encodeURIComponent(traversalPublicId), token),
      paramsFor(workspaceId, encodeURIComponent(traversalPublicId))
    );

    expect(response.status).toBe(404);
  });
});
