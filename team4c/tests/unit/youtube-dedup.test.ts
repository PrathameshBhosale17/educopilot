// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Task 13 — YouTube duplicate prevention through the REAL files route (POST /api/workspaces/[id]/files),
 * the real resolveUploadedFile()/findExistingYoutubeFile() and the real URL validation.
 *
 * No database is opened. FileModel is an in-memory store that enforces the same unique constraints as
 * the production indexes — {workspaceId, youtubeVideoId} (partial: string values only),
 * {workspaceId, contentSha256} (partial) and uploadIdempotencyKey (sparse) — at INSERT time, throwing
 * MongoDB's duplicate-key error (code 11000) exactly like the server. Every lookup yields to the event
 * loop first, so concurrent requests genuinely interleave: all of them can pass the preliminary lookup
 * before any insert lands, and only the unique constraint decides the winner.
 */

type Status = "uploading" | "processing" | "ready" | "failed";
interface Doc {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  userId: Types.ObjectId;
  originalName: string;
  type: "pdf" | "video" | "youtube_url";
  storageUrl: string;
  storageProvider?: string;
  status: Status;
  processingError: string | null;
  ingestionId?: string;
  uploadIdempotencyKey?: string;
  youtubeVideoId?: string;
  contentSha256?: string;
  createdAt: Date;
  sizeBytes?: number;
  save: ReturnType<typeof vi.fn>;
}

const store: Doc[] = [];
let clock = 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function matches(doc: Doc, query: Record<string, unknown>): boolean {
  return Object.entries(query).every(([key, expected]) => {
    const actual = (doc as unknown as Record<string, unknown>)[key];
    if (expected && typeof expected === "object" && "$exists" in (expected as object)) {
      return (actual !== undefined) === (expected as { $exists: boolean }).$exists;
    }
    return actual !== undefined && String(actual) === String(expected);
  });
}

function duplicateKey(): Error {
  return Object.assign(new Error("E11000 duplicate key error collection: files"), { code: 11000 });
}

function insert(fields: Omit<Doc, "_id" | "createdAt" | "save" | "processingError"> & { processingError?: string | null }): Doc {
  const clash = store.find(
    (x) =>
      (typeof fields.youtubeVideoId === "string" &&
        String(x.workspaceId) === String(fields.workspaceId) && x.youtubeVideoId === fields.youtubeVideoId) ||
      (typeof fields.contentSha256 === "string" &&
        String(x.workspaceId) === String(fields.workspaceId) && x.contentSha256 === fields.contentSha256) ||
      (fields.uploadIdempotencyKey !== undefined && x.uploadIdempotencyKey === fields.uploadIdempotencyKey)
  );
  if (clash) throw duplicateKey();
  const doc: Doc = {
    processingError: null,
    ...fields,
    workspaceId: new Types.ObjectId(String(fields.workspaceId)),
    userId: new Types.ObjectId(String(fields.userId)),
    _id: new Types.ObjectId(),
    createdAt: new Date(Date.UTC(2026, 10, 20, 0, 0, clock++)),
    save: vi.fn(async () => undefined),
  };
  store.push(doc);
  return doc;
}

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/Workspace", () => ({ WorkspaceModel: { findById: vi.fn() } }));
vi.mock("@/models/File", () => ({
  FileModel: {
    findOne: vi.fn(async (query: Record<string, unknown>) => {
      await tick();
      return store.find((d) => matches(d, query)) ?? null;
    }),
    find: vi.fn(async (query: Record<string, unknown>) => {
      await tick();
      return store.filter((d) => matches(d, query)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    }),
    create: vi.fn(async (fields: Parameters<typeof insert>[0]) => {
      await tick();
      return insert(fields);
    }),
  },
}));
vi.mock("@/services/storage", () => ({
  referenceYoutubeUrl: vi.fn((url: string) => ({ storageUrl: url, storageProvider: "youtube", publicId: url })),
  storeFile: vi.fn(async () => ({ storageUrl: "/api/local-storage/x/a.pdf", storageProvider: "local", publicId: "x/a.pdf" })),
  deleteStoredFile: vi.fn(async () => undefined),
  mintLocalStorageRetrievalUrl: vi.fn(async (file: { storageUrl: string }) => file.storageUrl),
}));
vi.mock("@/services/teamA", () => ({ getTeamAService: vi.fn() }));

import { auth } from "@/lib/auth";
import { WorkspaceModel } from "@/models/Workspace";
import { FileModel } from "@/models/File";
import { deleteStoredFile, storeFile } from "@/services/storage";
import { getTeamAService } from "@/services/teamA";
import { POST } from "@/app/api/workspaces/[id]/files/route";

const OWNER = new Types.ObjectId().toString();
const OTHER_USER = new Types.ObjectId().toString();
const WS_A = new Types.ObjectId().toString();
const WS_B = new Types.ObjectId().toString();
const FOREIGN_WS = new Types.ObjectId().toString(); // belongs to OTHER_USER

const VIDEO = "dQw4w9WgXcQ";
const FORMS_OF_VIDEO = [
  `https://www.youtube.com/watch?v=${VIDEO}`,
  `https://youtube.com/watch?v=${VIDEO}`,
  `https://youtu.be/${VIDEO}`,
  `https://www.youtube.com/watch?v=${VIDEO}&t=42s`,
  `https://www.youtube.com/watch?feature=share&v=${VIDEO}&list=PL123`,
  `https://youtu.be/${VIDEO}?si=AbCdEf123&t=10`,
  `  https://youtu.be/${VIDEO}  `,
];

let teamA: { submit: ReturnType<typeof vi.fn>; checkStatus: ReturnType<typeof vi.fn> };

function youtubeRequest(url: string, key: string | null = crypto.randomUUID()) {
  const form = new FormData();
  form.set("type", "youtube_url");
  form.set("youtubeUrl", url);
  if (key) form.set("uploadIdempotencyKey", key);
  return new Request("http://localhost", { method: "POST", body: form });
}

function pdfRequest(bytes: string, name = "notes.pdf") {
  const form = new FormData();
  form.set("type", "pdf");
  form.set("file", new File([bytes], name, { type: "application/pdf" }));
  form.set("uploadIdempotencyKey", crypto.randomUUID());
  return new Request("http://localhost", { method: "POST", body: form });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function submit(url: string, workspaceId = WS_A, key?: string | null) {
  const response = await POST(youtubeRequest(url, key === undefined ? crypto.randomUUID() : key), params(workspaceId));
  return { status: response.status, body: await response.json() };
}

const youtubeDocs = (workspaceId = WS_A) =>
  store.filter((d) => d.type === "youtube_url" && String(d.workspaceId) === workspaceId);

beforeEach(() => {
  store.length = 0;
  clock = 0;
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER }, expires: "2099-01-01" } as never);
  vi.mocked(WorkspaceModel.findById).mockImplementation((async (id: string) => {
    const owner = id === FOREIGN_WS ? OTHER_USER : OWNER;
    return { _id: new Types.ObjectId(id), userId: new Types.ObjectId(owner), name: "W" };
  }) as never);
  teamA = {
    submit: vi.fn(async () => ({ ingestionId: `ing-${crypto.randomUUID()}` })),
    checkStatus: vi.fn(async () => ({ status: "ready", error: null })),
  };
  vi.mocked(getTeamAService).mockReturnValue(teamA as never);
});

describe("Task 13 — same video, same workspace", () => {
  it("same URL submitted twice: one record; the second answers 200 with the existing material and reusedExisting", async () => {
    const url = `https://www.youtube.com/watch?v=${VIDEO}`;
    const first = await submit(url);
    const second = await submit(url);

    expect(first.status).toBe(201);
    expect(first.body.reusedExisting).toBeUndefined();
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ id: first.body.id, status: "ready", reusedExisting: true });
    expect(youtubeDocs()).toHaveLength(1);
    expect(youtubeDocs()[0].youtubeVideoId).toBe(VIDEO);
    expect(teamA.submit).toHaveBeenCalledTimes(1); // the duplicate was never ingested
  });

  it("every accepted URL form of the same video (watch, youtu.be, extra query parameters, whitespace) resolves to ONE record", async () => {
    const results = [];
    for (const url of FORMS_OF_VIDEO) results.push(await submit(url));

    expect(results[0].status).toBe(201);
    for (const later of results.slice(1)) {
      expect(later.status).toBe(200);
      expect(later.body).toMatchObject({ id: results[0].body.id, reusedExisting: true });
    }
    expect(youtubeDocs()).toHaveLength(1);
    expect(teamA.submit).toHaveBeenCalledTimes(1);
  });

  it("repeated submissions (10x) never add records and never re-ingest", async () => {
    const first = await submit(`https://youtu.be/${VIDEO}`);
    for (let i = 0; i < 10; i++) {
      const again = await submit(`https://youtu.be/${VIDEO}?t=${i}`);
      expect(again).toMatchObject({ status: 200, body: { id: first.body.id, reusedExisting: true } });
    }
    expect(youtubeDocs()).toHaveLength(1);
    expect(teamA.submit).toHaveBeenCalledTimes(1);
  });

  it("concurrent submissions of the same video (different URL forms, different keys) create exactly one record; none answers 5xx", async () => {
    // Hold ingestion open so the winner is still "processing" while the losers resolve.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    teamA.checkStatus.mockImplementation(async () => {
      await gate;
      return { status: "ready", error: null };
    });

    const pending = FORMS_OF_VIDEO.slice(0, 6).map((url) => submit(url));
    // Let every losing request run to completion before the winner's ingestion finishes.
    for (let i = 0; i < 50; i++) await tick();
    release();
    const results = await Promise.all(pending);

    expect(youtubeDocs()).toHaveLength(1);
    const created = results.filter((r) => r.status === 201);
    expect(created).toHaveLength(1);
    const winnerId = created[0].body.id;
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ duplicate: true, existingFile: { id: winnerId } });
      expect(r.body.error).toMatch(/already being added to this workspace/);
    }
    expect(results.every((r) => r.status < 500)).toBe(true);
    expect(teamA.submit).toHaveBeenCalledTimes(1);
    // Every loser really did reach the insert and was rejected by the unique constraint (no lookup-only luck).
    expect(vi.mocked(FileModel.create).mock.calls.length).toBeGreaterThan(1);
  });

  it("database race: a duplicate-key error on insert is resolved to the winner (ready -> 200 reuse), not a 500", async () => {
    // The winner's insert lands between this request's lookup and its own insert.
    vi.mocked(FileModel.create).mockImplementationOnce((async (fields: Parameters<typeof insert>[0]) => {
      insert({ ...fields, uploadIdempotencyKey: "winner-key", status: "ready" });
      return insert(fields); // throws E11000 on {workspaceId, youtubeVideoId}
    }) as never);

    const result = await submit(`https://youtu.be/${VIDEO}`);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "ready", reusedExisting: true });
    expect(youtubeDocs()).toHaveLength(1);
    expect(teamA.submit).not.toHaveBeenCalled();
  });

  it("an unexpected database error (not a duplicate key) still propagates instead of being misreported as a duplicate", async () => {
    vi.mocked(FileModel.create).mockRejectedValueOnce(Object.assign(new Error("network"), { code: 6 }));
    await expect(submit(`https://youtu.be/${VIDEO}`)).rejects.toThrow("network");
    expect(youtubeDocs()).toHaveLength(0);
  });
});

describe("Task 13 — the existing record is reused safely, never altered", () => {
  it("a ready existing video is returned as-is: same id, status, ingestion id; not saved, re-ingested or deleted (its citations stay valid)", async () => {
    const existing = insert({
      workspaceId: new Types.ObjectId(WS_A), userId: new Types.ObjectId(OWNER), originalName: `https://youtu.be/${VIDEO}`,
      type: "youtube_url", storageUrl: `https://youtu.be/${VIDEO}`, storageProvider: "youtube", status: "ready",
      ingestionId: "ing-original", uploadIdempotencyKey: "k0", youtubeVideoId: VIDEO,
    });
    const snapshot = JSON.stringify({ ...existing, save: undefined });

    const result = await submit(`https://www.youtube.com/watch?v=${VIDEO}&t=5s`);

    expect(result.status).toBe(200);
    // Citations reference the document by this id (document_id = File._id); it is unchanged and still the
    // workspace's only record for the video, with its original stored URL (used to open the cited moment).
    expect(result.body).toMatchObject({ id: existing._id.toString(), status: "ready", storageUrl: `https://youtu.be/${VIDEO}` });
    expect(JSON.stringify({ ...store[0], save: undefined })).toBe(snapshot);
    expect(existing.save).not.toHaveBeenCalled();
    expect(teamA.submit).not.toHaveBeenCalled();
    expect(store).toHaveLength(1);
  });

  it("a FAILED existing video is not automatically re-ingested; it is returned so the user can use its Retry action", async () => {
    const existing = insert({
      workspaceId: new Types.ObjectId(WS_A), userId: new Types.ObjectId(OWNER), originalName: "x", type: "youtube_url",
      storageUrl: `https://youtu.be/${VIDEO}`, status: "failed", processingError: "No captions.", youtubeVideoId: VIDEO,
    });

    const result = await submit(`https://youtu.be/${VIDEO}`);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id: existing._id.toString(), status: "failed", processingError: "No captions.", reusedExisting: true });
    expect(teamA.submit).not.toHaveBeenCalled();
    expect(existing.save).not.toHaveBeenCalled();
  });

  it("an in-progress existing video answers 409 naming the existing material, and touches nothing", async () => {
    const existing = insert({
      workspaceId: new Types.ObjectId(WS_A), userId: new Types.ObjectId(OWNER), originalName: "x", type: "youtube_url",
      storageUrl: `https://youtu.be/${VIDEO}`, status: "processing", youtubeVideoId: VIDEO,
    });

    const result = await submit(`https://www.youtube.com/watch?v=${VIDEO}`);

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ duplicate: true, existingFile: { id: existing._id.toString(), status: "processing" } });
    expect(teamA.submit).not.toHaveBeenCalled();
    expect(store).toHaveLength(1);
  });

  it("a YouTube record added before Task 13 (no youtubeVideoId) is still recognised from its stored URL and reused, read-only", async () => {
    const legacy = insert({
      workspaceId: new Types.ObjectId(WS_A), userId: new Types.ObjectId(OWNER), originalName: `https://youtu.be/${VIDEO}?si=old`,
      type: "youtube_url", storageUrl: `https://youtu.be/${VIDEO}?si=old`, status: "ready",
    });

    const result = await submit(`https://www.youtube.com/watch?v=${VIDEO}`);

    expect(result).toMatchObject({ status: 200, body: { id: legacy._id.toString(), reusedExisting: true } });
    expect(store).toHaveLength(1);
    expect(legacy.youtubeVideoId).toBeUndefined(); // not back-filled
    expect(legacy.save).not.toHaveBeenCalled();
  });

  it("the Stage 9 idempotency-key retry path is unchanged: the same request key reuses its own File", async () => {
    const first = await submit(`https://youtu.be/${VIDEO}`, WS_A, "same-request-key");
    const retry = await submit(`https://youtu.be/${VIDEO}`, WS_A, "same-request-key");
    expect(retry).toMatchObject({ status: 200, body: { id: first.body.id } });
    expect(store).toHaveLength(1);
  });

  it("a submission without an idempotency key is still deduplicated by video id", async () => {
    const first = await submit(`https://youtu.be/${VIDEO}`, WS_A, null);
    const second = await submit(`https://youtu.be/${VIDEO}`, WS_A, null);
    expect(second).toMatchObject({ status: 200, body: { id: first.body.id, reusedExisting: true } });
    expect(store).toHaveLength(1);
  });
});

describe("Task 13 — what must stay separate", () => {
  it("the same video in a different workspace of the same user is a separate record (and ingested there)", async () => {
    const a = await submit(`https://youtu.be/${VIDEO}`, WS_A);
    const b = await submit(`https://www.youtube.com/watch?v=${VIDEO}`, WS_B);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).not.toBe(a.body.id);
    expect(youtubeDocs(WS_A)).toHaveLength(1);
    expect(youtubeDocs(WS_B)).toHaveLength(1);
    expect(teamA.submit).toHaveBeenCalledTimes(2);
  });

  it("different video ids stay separate even when everything else about them (title, name, metadata) is identical", async () => {
    // A legacy record whose display name happens to equal the new video's would-be name must not match either.
    insert({
      workspaceId: new Types.ObjectId(WS_A), userId: new Types.ObjectId(OWNER), originalName: "Lecture 1 — Intro",
      type: "youtube_url", storageUrl: "https://youtu.be/AAAAAAAAAAA", status: "ready",
    });
    const one = await submit("https://youtu.be/BBBBBBBBBBB");
    const two = await submit("https://youtu.be/CCCCCCCCCCC");
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(youtubeDocs()).toHaveLength(3);
  });

  it("video ids differing only in letter case are different videos (ids are case-sensitive)", async () => {
    await submit("https://youtu.be/abcdefghijk");
    const other = await submit("https://youtu.be/ABCDEFGHIJK");
    expect(other.status).toBe(201);
    expect(youtubeDocs()).toHaveLength(2);
  });
});

describe("Task 13 — validation and workspace isolation", () => {
  it.each([
    ["not a URL", "dQw4w9WgXcQ"],
    ["http (not https)", `http://www.youtube.com/watch?v=${VIDEO}`],
    ["id too short", "https://youtu.be/dQw4w9WgXc"],
    ["id too long", "https://www.youtube.com/watch?v=dQw4w9WgXcQQ"],
    ["illegal id character", "https://youtu.be/dQw4w9WgX$Q"],
    ["two v parameters", `https://www.youtube.com/watch?v=${VIDEO}&v=AAAAAAAAAAA`],
    ["no video id", "https://www.youtube.com/watch?list=PL123"],
    ["fragment", `https://youtu.be/${VIDEO}#t=10`],
    ["other host", `https://www.youtube.evil.com/watch?v=${VIDEO}`],
    ["empty", ""],
  ])("rejects %s with 400 and creates nothing", async (_label, url) => {
    const result = await submit(url);
    expect(result.status).toBe(400);
    expect(typeof result.body.error).toBe("string");
    expect(result.body.error.length).toBeGreaterThan(0);
    expect(store).toHaveLength(0);
    expect(FileModel.findOne).not.toHaveBeenCalled();
  });

  it("another user's workspace answers 404 before any duplicate lookup, so it cannot be used to probe which videos it holds", async () => {
    insert({
      workspaceId: new Types.ObjectId(FOREIGN_WS), userId: new Types.ObjectId(OTHER_USER), originalName: "x",
      type: "youtube_url", storageUrl: `https://youtu.be/${VIDEO}`, status: "ready", youtubeVideoId: VIDEO,
    });
    const result = await submit(`https://youtu.be/${VIDEO}`, FOREIGN_WS);
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: "Not found." });
    expect(FileModel.findOne).not.toHaveBeenCalled();
    expect(FileModel.find).not.toHaveBeenCalled();
    expect(store).toHaveLength(1);
  });

  it("a duplicate response only ever returns a File from the requested workspace", async () => {
    await submit(`https://youtu.be/${VIDEO}`, WS_B);
    const inA = await submit(`https://youtu.be/${VIDEO}`, WS_A);
    expect(inA.status).toBe(201);
    const docA = youtubeDocs(WS_A)[0];
    expect(inA.body.id).toBe(docA._id.toString());
  });
});

describe("Task 13 — PDF duplicate prevention (Task 8) is unchanged", () => {
  it("identical PDF content in the same workspace is still reused with reusedExisting; its stored copy is not kept twice", async () => {
    const first = await POST(pdfRequest("%PDF-1.4 same bytes"), params(WS_A));
    const second = await POST(pdfRequest("%PDF-1.4 same bytes", "renamed.pdf"), params(WS_A));
    const [b1, b2] = [await first.json(), await second.json()];
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(b2).toMatchObject({ id: b1.id, reusedExisting: true });
    expect(store.filter((d) => d.type === "pdf")).toHaveLength(1);
    expect(storeFile).toHaveBeenCalledTimes(1);
  });

  it("different PDF content stays separate, and a PDF never collides with a YouTube record", async () => {
    await submit(`https://youtu.be/${VIDEO}`);
    await POST(pdfRequest("%PDF-1.4 one"), params(WS_A));
    const other = await POST(pdfRequest("%PDF-1.4 two"), params(WS_A));
    expect(other.status).toBe(201);
    expect(store.filter((d) => d.type === "pdf")).toHaveLength(2);
    expect(store.filter((d) => d.type === "youtube_url")).toHaveLength(1);
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });

  it("concurrent identical PDF uploads still create one record, and the loser's stored bytes are removed", async () => {
    const results = await Promise.all([
      POST(pdfRequest("%PDF-1.4 race"), params(WS_A)),
      POST(pdfRequest("%PDF-1.4 race"), params(WS_A)),
    ]);
    expect(store.filter((d) => d.type === "pdf")).toHaveLength(1);
    expect(results.every((r) => r.status < 500)).toBe(true);
    expect(deleteStoredFile).toHaveBeenCalledTimes(1);
  });
});
