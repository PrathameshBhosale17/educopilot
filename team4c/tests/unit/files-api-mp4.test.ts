// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

/**
 * MP4 uploads: the integrated backend's `POST /v1/ingest` transcribes an
 * `mp4` locally (app/api/ingest_v1.py `_run_video`), so the upload route
 * stores an MP4 as a `video` material and hands it off as `file_type: "mp4"`
 * with the longer video deadline. A file whose type does not match the
 * requested material type is refused before anything is stored. PDF uploads
 * are unaffected.
 *
 * Runs in the Node environment, not jsdom: jsdom does not reliably
 * round-trip a binary `File` through `Request`/`FormData` (see the note in
 * tests/unit/files-api.test.ts), which this suite needs for the PDF path.
 * Mocks mirror tests/unit/files-api.test.ts; no live MongoDB or Team A.
 */

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/mongodb", () => ({
  connectToDatabase: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/models/Workspace", () => ({
  WorkspaceModel: {
    findById: vi.fn(),
  },
}));

vi.mock("@/models/File", () => ({
  FileModel: {
    find: vi.fn(),
    create: vi.fn(),
    findById: vi.fn(),
    findByIdAndDelete: vi.fn(),
    findOne: vi.fn(),
  },
}));

vi.mock("@/services/storage", () => ({
  storeFile: vi.fn(),
  referenceYoutubeUrl: vi.fn(),
  deleteStoredFile: vi.fn().mockResolvedValue(undefined),
  mintLocalStorageRetrievalUrl: vi.fn(async (file: { storageUrl: string }) => file.storageUrl),
}));

vi.mock("@/services/teamA", () => ({
  getTeamAService: vi.fn(),
}));

import { auth } from "@/lib/auth";
import { VIDEO_INGEST_TIMEOUT_MS } from "@/lib/processingRecovery";
import { WorkspaceModel } from "@/models/Workspace";
import { FileModel } from "@/models/File";
import { storeFile } from "@/services/storage";
import { getTeamAService } from "@/services/teamA";
import { POST } from "@/app/api/workspaces/[id]/files/route";
import { POST as RETRY } from "@/app/api/workspaces/[id]/files/[fileId]/retry/route";

type SimpleAuthFn = () => Promise<{
  user: { id: string; name?: string | null; email?: string | null };
  expires: string;
} | null>;

const mockedAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn<SimpleAuthFn>>;
const mockedWorkspaceFindById = vi.mocked(WorkspaceModel.findById);
const mockedFileCreate = vi.mocked(FileModel.create);
const mockedFileFindById = vi.mocked(FileModel.findById);
const mockedFileFindOne = vi.mocked(FileModel.findOne);
const mockedStoreFile = vi.mocked(storeFile);
const mockedGetTeamAService = vi.mocked(getTeamAService);

function fakeSession(userId: string) {
  return {
    user: { id: userId, name: "Sample Student", email: "sample.student@example.com" },
    expires: "2099-01-01",
  } as never;
}

function ownedWorkspace(id: string, ownerId: string) {
  return { _id: new Types.ObjectId(id), userId: new Types.ObjectId(ownerId), name: "DBMS" } as never;
}

function uploadRequest(type: string, file: globalThis.File) {
  const formData = new FormData();
  formData.set("type", type);
  formData.set("file", file);
  return new Request("http://localhost", { method: "POST", body: formData });
}

function ownedSetup() {
  const userId = new Types.ObjectId().toString();
  const workspaceId = new Types.ObjectId().toString();
  mockedAuth.mockResolvedValue(fakeSession(userId));
  mockedWorkspaceFindById.mockResolvedValue(ownedWorkspace(workspaceId, userId));
  const submitMock = vi.fn().mockResolvedValue({ ingestionId: "mock-test-id" });
  mockedGetTeamAService.mockReturnValue({
    submit: submitMock,
    checkStatus: vi.fn().mockResolvedValue({ status: "ready", error: null }),
  });
  return { workspaceId, submitMock };
}

beforeEach(() => {
  vi.clearAllMocks();
  // No earlier upload attempt matches (no uploadIdempotencyKey is sent).
  mockedFileFindOne.mockResolvedValue(null);
});

function videoFileRecord(workspaceId: string, fileId: Types.ObjectId, extra: Record<string, unknown> = {}) {
  return {
    _id: fileId,
    workspaceId: new Types.ObjectId(workspaceId),
    originalName: "lecture.mp4",
    type: "video",
    status: "uploading",
    processingError: null,
    storageUrl: "/api/local-storage/ws/lecture",
    storageProvider: "local-mock",
    publicId: "lecture-public-id",
    createdAt: new Date(),
    save: vi.fn().mockResolvedValue(undefined),
    ...extra,
  } as never;
}

describe("POST /api/workspaces/[id]/files — MP4 upload, PDF unaffected", () => {
  it("stores a type=video MP4 and hands it to Team A as file_type 'mp4'", async () => {
    const { workspaceId, submitMock } = ownedSetup();
    mockedStoreFile.mockResolvedValue({
      storageUrl: "/api/local-storage/ws/lecture",
      storageProvider: "local-mock",
      publicId: "lecture-public-id",
    } as never);
    const fileId = new Types.ObjectId();
    mockedFileCreate.mockResolvedValue(videoFileRecord(workspaceId, fileId));

    const response = await POST(
      uploadRequest("video", new File(["....ftypmp42"], "lecture.mp4", { type: "video/mp4" })),
      { params: Promise.resolve({ id: workspaceId }) }
    );
    const data = await response.json();

    expect(response.status).toBe(201);
    expect(data.status).toBe("ready");
    expect(mockedStoreFile).toHaveBeenCalledTimes(1);
    expect(mockedFileCreate).toHaveBeenCalledWith(
      expect.objectContaining({ type: "video", originalName: "lecture.mp4" })
    );
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({ document_id: fileId.toString(), file_type: "mp4" }),
      expect.anything(),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it("gives an MP4 the longer video lease (its deadline is VIDEO_INGEST_TIMEOUT_MS)", async () => {
    const { workspaceId, submitMock } = ownedSetup();
    mockedStoreFile.mockResolvedValue({
      storageUrl: "/api/local-storage/ws/lecture",
      storageProvider: "local-mock",
      publicId: "lecture-public-id",
    } as never);
    const record = videoFileRecord(workspaceId, new Types.ObjectId()) as unknown as {
      processingLeaseExpiresAt?: Date;
    };
    mockedFileCreate.mockResolvedValue(record as never);
    let leaseAtSubmit: Date | undefined;
    submitMock.mockImplementation(async () => {
      leaseAtSubmit = record.processingLeaseExpiresAt;
      return { ingestionId: "mock-test-id" };
    });
    const before = Date.now();

    await POST(
      uploadRequest("video", new File(["....ftypmp42"], "lecture.mp4", { type: "video/mp4" })),
      { params: Promise.resolve({ id: workspaceId }) }
    );

    expect(leaseAtSubmit!.getTime()).toBeGreaterThan(before + VIDEO_INGEST_TIMEOUT_MS);
  });

  it("rejects an MP4 sent as type=pdf with 400, storing and ingesting nothing", async () => {
    const { workspaceId, submitMock } = ownedSetup();

    const response = await POST(
      uploadRequest("pdf", new File(["x"], "lecture.mp4", { type: "video/mp4" })),
      { params: Promise.resolve({ id: workspaceId }) }
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Only PDF files are accepted." });
    expect(mockedStoreFile).not.toHaveBeenCalled();
    expect(mockedFileCreate).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("rejects a non-MP4 sent as type=video with 400, storing and ingesting nothing", async () => {
    const { workspaceId, submitMock } = ownedSetup();

    const response = await POST(
      uploadRequest("video", new File(["x"], "clip.mov", { type: "video/quicktime" })),
      { params: Promise.resolve({ id: workspaceId }) }
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Only MP4 videos are accepted." });
    expect(mockedStoreFile).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("still stores and ingests a valid PDF (file_type 'pdf') and returns it ready", async () => {
    const { workspaceId, submitMock } = ownedSetup();
    mockedStoreFile.mockResolvedValue({
      storageUrl: "/api/local-storage/ws/notes",
      storageProvider: "local-mock",
      publicId: "notes-public-id",
    } as never);
    const fileId = new Types.ObjectId();
    mockedFileCreate.mockResolvedValue({
      _id: fileId,
      workspaceId: new Types.ObjectId(workspaceId),
      originalName: "notes.pdf",
      type: "pdf",
      status: "uploading",
      processingError: null,
      storageUrl: "/api/local-storage/ws/notes",
      storageProvider: "local-mock",
      publicId: "notes-public-id",
      createdAt: new Date(),
      save: vi.fn().mockResolvedValue(undefined),
    } as never);

    const response = await POST(
      uploadRequest("pdf", new File(["%PDF-1.4"], "notes.pdf", { type: "application/pdf" })),
      { params: Promise.resolve({ id: workspaceId }) }
    );
    const data = await response.json();

    expect(response.status).toBe(201);
    expect(data.status).toBe("ready");
    expect(mockedStoreFile).toHaveBeenCalledTimes(1);
    expect(mockedFileCreate).toHaveBeenCalledWith(
      expect.objectContaining({ type: "pdf", originalName: "notes.pdf" })
    );
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({ document_id: fileId.toString(), file_type: "pdf" }),
      expect.anything(),
      expect.objectContaining({ signal: expect.any(AbortSignal) }) // Task 18: the attempt's hard deadline (transport option, never in the body)
    );
  });

  it("retrying a failed MP4 material submits it to Team A again as file_type 'mp4'", async () => {
    const { workspaceId, submitMock } = ownedSetup();
    const fileId = new Types.ObjectId();
    mockedFileFindById.mockResolvedValue(
      videoFileRecord(workspaceId, fileId, {
        status: "failed",
        processingError: "This video could not be transcribed. It may have no audio or speech, or it is not a standard MP4 file. Please try another video.",
      })
    );

    const response = await RETRY(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ id: workspaceId, fileId: fileId.toString() }),
    });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.status).toBe("ready");
    expect(data.processingError).toBeNull();
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({ document_id: fileId.toString(), file_type: "mp4" }),
      expect.anything(),
      expect.anything()
    );
  });
});
