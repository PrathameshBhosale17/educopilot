// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Task 18 — recovery of files abandoned in uploading/processing, through the REAL files routes, retry
 * route, lib/ingestion.ts handOffToTeamA and lib/processingRecovery.ts.
 *
 * No database. FileModel is an in-memory store reproducing the behaviours that matter here:
 *   - `doc.save()` writes the document's fields to the stored record, honours `doc.$where` (extra
 *     filter, as Mongoose does) and throws DocumentNotFoundError when nothing matches — including when
 *     the record was deleted (save never upserts);
 *   - `updateMany` / `updateOne` evaluate their filter per record at write time (atomic per document);
 *   - unique constraints of the real indexes (workspace+contentSha256, workspace+youtubeVideoId, key).
 * Every operation yields to the event loop first, so concurrent requests really interleave.
 */

type Rec = Record<string, unknown> & { _id: Types.ObjectId };
const store: Rec[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function matches(rec: Rec, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    const value = rec[key];
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ("$in" in c) return (c.$in as unknown[]).includes(value);
      if ("$lt" in c) return value instanceof Date && value.getTime() < (c.$lt as Date).getTime();
      if ("$exists" in c) return (value !== undefined) === c.$exists;
      if ("$ne" in c) return value !== c.$ne;
      return false;
    }
    if (cond === null) return value === undefined || value === null;
    return value !== undefined && String(value) === String(cond);
  });
}

/** Simulated process death: the next `hangSaves` saves never complete (no write, no further code). */
let hangSaves = 0;
/** Simulated network partition of ONE process: its saves whose filter matches fail with a network error. */
let partitioned: ((where: Record<string, unknown>) => boolean) | null = null;

function hydrate(rec: Rec) {
  // Like a Mongoose document, save() writes only the paths modified since loading / the last save
  // (a stale in-memory value of an untouched path is never written back).
  const target: Record<string, unknown> = { ...rec, $where: {} };
  const dirty = new Set<string>();
  const doc = new Proxy(target, {
    set(obj, key, value) {
      if (typeof key === "string" && key !== "save" && key !== "$where") dirty.add(key);
      obj[key as string] = value;
      return true;
    },
  });
  target.save = vi.fn(async () => {
    if (hangSaves > 0) {
      hangSaves--;
      return new Promise<void>(() => undefined);
    }
    await tick();
    const current = store.find((r) => String(r._id) === String(target._id));
    const where = (target.$where ?? {}) as Record<string, unknown>;
    if (partitioned && partitioned(where)) throw Object.assign(new Error("connection lost"), { name: "MongoNetworkError" });
    if (!current || !matches(current, where)) {
      throw Object.assign(new Error("No document found for query"), { name: "DocumentNotFoundError" });
    }
    for (const key of dirty) {
      const value = target[key];
      if (value === undefined) delete current[key];
      else current[key] = value;
    }
    dirty.clear();
    current.updatedAt = new Date();
  });
  return doc;
}

function insertRecord(fields: Record<string, unknown>): Rec {
  const clash = store.find(
    (r) =>
      (typeof fields.contentSha256 === "string" && String(r.workspaceId) === String(fields.workspaceId) && r.contentSha256 === fields.contentSha256) ||
      (typeof fields.youtubeVideoId === "string" && String(r.workspaceId) === String(fields.workspaceId) && r.youtubeVideoId === fields.youtubeVideoId) ||
      (fields.uploadIdempotencyKey !== undefined && r.uploadIdempotencyKey === fields.uploadIdempotencyKey)
  );
  if (clash) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
  const rec: Rec = {
    processingError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...fields,
    _id: (fields._id as Types.ObjectId) ?? new Types.ObjectId(),
    workspaceId: new Types.ObjectId(String(fields.workspaceId)),
    userId: new Types.ObjectId(String(fields.userId ?? OWNER)),
  };
  store.push(rec);
  return rec;
}

function applyUpdate(rec: Rec, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) {
  Object.assign(rec, update.$set ?? {});
  for (const key of Object.keys(update.$unset ?? {})) delete rec[key];
  rec.updatedAt = new Date();
}

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/Workspace", () => ({ WorkspaceModel: { findById: vi.fn() } }));
vi.mock("@/models/File", () => ({
  FileModel: {
    findOne: vi.fn(async (filter: Record<string, unknown>) => {
      await tick();
      const rec = store.find((r) => matches(r, filter));
      return rec ? hydrate(rec) : null;
    }),
    findById: vi.fn(async (id: unknown) => {
      await tick();
      const rec = store.find((r) => String(r._id) === String(id));
      return rec ? hydrate(rec) : null;
    }),
    find: vi.fn((filter: Record<string, unknown>) => {
      const rows = () => store.filter((r) => matches(r, filter)).map(hydrate);
      return Object.assign(Promise.resolve().then(rows), { sort: async () => rows() });
    }),
    create: vi.fn(async (fields: Record<string, unknown>) => {
      await tick();
      return hydrate(insertRecord(fields));
    }),
    updateMany: vi.fn(async (filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) => {
      await tick();
      let modifiedCount = 0;
      for (const rec of store) {
        if (matches(rec, filter)) {
          applyUpdate(rec, update);
          modifiedCount++;
        }
      }
      return { matchedCount: modifiedCount, modifiedCount };
    }),
    updateOne: vi.fn(async (filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) => {
      await tick();
      const rec = store.find((r) => matches(r, filter));
      if (rec) applyUpdate(rec, update);
      return { matchedCount: rec ? 1 : 0, modifiedCount: rec ? 1 : 0 };
    }),
  },
}));
vi.mock("@/services/storage", () => ({
  referenceYoutubeUrl: vi.fn((url: string) => ({ storageUrl: url, storageProvider: "youtube", publicId: url })),
  storeFile: vi.fn(async () => ({ storageUrl: "/api/local-storage/x/new.pdf", storageProvider: "local", publicId: "x/new.pdf" })),
  deleteStoredFile: vi.fn(async () => undefined),
  mintLocalStorageRetrievalUrl: vi.fn(async (file: { storageUrl: string }) => file.storageUrl),
}));
vi.mock("@/services/teamA", () => ({ getTeamAService: vi.fn() }));

import { createHash } from "crypto";
import { auth } from "@/lib/auth";
import { WorkspaceModel } from "@/models/Workspace";
import { FileModel } from "@/models/File";
import { deleteStoredFile, storeFile } from "@/services/storage";
import { getTeamAService } from "@/services/teamA";
import { GET as LIST, POST as UPLOAD } from "@/app/api/workspaces/[id]/files/route";
import { POST as RETRY } from "@/app/api/workspaces/[id]/files/[fileId]/retry/route";
import { handOffToTeamA } from "@/lib/ingestion";
import {
  abandonedFilter,
  HEARTBEAT_INTERVAL_MS,
  LEASE_TTL_MS,
  legacyStuckFilter,
  PROCESSING_INTERRUPTED_MESSAGE,
  recoverAbandonedProcessing,
  TEAM_A_INGEST_TIMEOUT_MS,
  FENCE_MARGIN_MS,
  ingestTimeoutFor,
  leaseTtlFor,
  VIDEO_INGEST_TIMEOUT_MS,
  VIDEO_LEASE_TTL_MS,
} from "@/lib/processingRecovery";
import { TeamASubmitError } from "@/services/teamA/client";
import { referenceYoutubeUrl } from "@/services/storage";

const OWNER = new Types.ObjectId().toString();
const WS = new Types.ObjectId().toString();
const WS_OTHER = new Types.ObjectId().toString(); // also OWNER's
const FOREIGN_WS = new Types.ObjectId().toString(); // another user's
const VIDEO = "dQw4w9WgXcQ";

let teamA: { submit: ReturnType<typeof vi.fn>; checkStatus: ReturnType<typeof vi.fn> };
const past = (ms = 1000) => new Date(Date.now() - ms);
const future = (ms = LEASE_TTL_MS) => new Date(Date.now() + ms);
const rec = (id: Types.ObjectId) => store.find((r) => String(r._id) === String(id));

function seed(overrides: Record<string, unknown>): Rec {
  return insertRecord({
    workspaceId: WS,
    originalName: "notes.pdf",
    type: "pdf",
    storageUrl: "/api/local-storage/ws/notes.pdf",
    storageProvider: "local",
    publicId: "ws/notes.pdf",
    status: "processing",
    sizeBytes: 1234,
    ...overrides,
  });
}
const abandoned = (overrides: Record<string, unknown> = {}) =>
  seed({ processingLeaseOwner: "deadproc:attempt", processingLeaseExpiresAt: past(), ...overrides });
const live = (overrides: Record<string, unknown> = {}) =>
  seed({ processingLeaseOwner: "liveproc:attempt", processingLeaseExpiresAt: future(), ...overrides });

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const list = async (ws = WS) => {
  const response = await LIST(new Request("http://localhost"), params(ws));
  return { status: response.status, body: await response.json() };
};
function pdfForm(bytes: string) {
  const form = new FormData();
  form.set("type", "pdf");
  form.set("file", new File([bytes], "notes.pdf", { type: "application/pdf" }));
  form.set("uploadIdempotencyKey", crypto.randomUUID());
  return new Request("http://localhost", { method: "POST", body: form });
}
function youtubeForm(url: string) {
  const form = new FormData();
  form.set("type", "youtube_url");
  form.set("youtubeUrl", url);
  form.set("uploadIdempotencyKey", crypto.randomUUID());
  return new Request("http://localhost", { method: "POST", body: form });
}
const retry = (fileId: string, ws = WS) =>
  RETRY(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ id: ws, fileId }) });
const sha = (s: string) => createHash("sha256").update(Buffer.from(s)).digest("hex");

beforeEach(() => {
  hangSaves = 0;
  partitioned = null;
  store.length = 0;
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER }, expires: "2099-01-01" } as never);
  vi.mocked(WorkspaceModel.findById).mockImplementation((async (id: string) => ({
    _id: new Types.ObjectId(id),
    userId: new Types.ObjectId(id === FOREIGN_WS ? new Types.ObjectId().toString() : OWNER),
    name: "W",
  })) as never);
  teamA = {
    submit: vi.fn(async () => ({ ingestionId: `ing-${crypto.randomUUID()}` })),
    checkStatus: vi.fn(async () => ({ status: "ready", error: null })),
  };
  vi.mocked(getTeamAService).mockReturnValue(teamA as never);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("what is recovered, and what is not", () => {
  it("an abandoned 'uploading' record (expired lease) becomes failed with the interrupted message; record, ownership and upload preserved", async () => {
    const before = abandoned({ status: "uploading", contentSha256: sha("x") });
    const snapshot = { ...before };

    const { status, body } = await list();

    expect(status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id: String(before._id), status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE, storageUrl: snapshot.storageUrl, sizeBytes: 1234 });
    const after = rec(before._id)!;
    for (const key of ["workspaceId", "userId", "originalName", "type", "storageUrl", "storageProvider", "publicId", "contentSha256", "processingLeaseOwner", "createdAt"]) {
      expect(after[key]).toEqual(snapshot[key]);
    }
    expect(after.processingLeaseExpiresAt).toBeUndefined();
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });

  it("an abandoned 'processing' record is recovered", async () => {
    const f = abandoned({ status: "processing" });
    await list();
    expect(rec(f._id)).toMatchObject({ status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE });
  });

  it("an ACTIVE job (lease still valid) is never recovered, however old the record is", async () => {
    const f = live({ createdAt: past(24 * 60 * 60 * 1000), updatedAt: past(24 * 60 * 60 * 1000) });
    const { body } = await list();
    expect(body[0].status).toBe("processing");
    expect(rec(f._id)!.status).toBe("processing");
  });

  it("a lease that expires exactly now is not yet abandoned (strictly earlier only)", async () => {
    const now = new Date();
    const f = seed({ processingLeaseOwner: "p:a", processingLeaseExpiresAt: now });
    expect(await recoverAbandonedProcessing({ workspaceId: WS, now })).toBe(0);
    expect(rec(f._id)!.status).toBe("processing");
  });

  it("completed (ready) and already-failed files are not modified, even with an old lease value", async () => {
    const ready = seed({ status: "ready", processingLeaseOwner: "p:a", processingLeaseExpiresAt: past() });
    const failed = seed({ status: "failed", processingError: "No captions.", processingLeaseOwner: "p:b", processingLeaseExpiresAt: past() });
    const readySnap = JSON.stringify(rec(ready._id));
    const failedSnap = JSON.stringify(rec(failed._id));
    await list();
    expect(JSON.stringify(rec(ready._id))).toBe(readySnap);
    expect(JSON.stringify(rec(failed._id))).toBe(failedSnap);
  });

  it("legacy records without any lease (pre-Task 18) are never recovered automatically", async () => {
    const legacy = seed({ status: "processing", updatedAt: past(7 * 24 * 60 * 60 * 1000) });
    await list();
    expect(rec(legacy._id)!.status).toBe("processing");
  });

  it("recovery failure (database error) never breaks listing", async () => {
    vi.mocked(FileModel.updateMany).mockRejectedValueOnce(new Error("db down"));
    seed({ status: "ready" });
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body).toHaveLength(1);
  });
});

describe("workspace isolation", () => {
  it("recovery triggered from workspace A never touches workspace B, and only runs after the ownership check", async () => {
    const a = abandoned();
    const b = abandoned({ workspaceId: WS_OTHER, contentSha256: undefined });
    const foreign = abandoned({ workspaceId: FOREIGN_WS });

    await list(WS);
    expect(rec(a._id)!.status).toBe("failed");
    expect(rec(b._id)!.status).toBe("processing");

    const denied = await list(FOREIGN_WS);
    expect(denied.status).toBe(404);
    expect(rec(foreign._id)!.status).toBe("processing");
    for (const [filter] of vi.mocked(FileModel.updateMany).mock.calls) {
      expect(String((filter as unknown as { workspaceId: unknown }).workspaceId)).toBe(WS);
    }
  });

  it("the recovery filter is always the abandoned-lease filter", () => {
    const now = new Date();
    expect(abandonedFilter(now, WS)).toEqual({ workspaceId: WS, status: { $in: ["uploading", "processing"] }, processingLeaseExpiresAt: { $lt: now } });
  });
});

describe("concurrency", () => {
  it("two instances recovering at the same time: every abandoned file recovered exactly once, nothing else touched", async () => {
    const files = Array.from({ length: 6 }, (_, i) => abandoned({ publicId: `p${i}` }));
    const activeOne = live();
    const counts = await Promise.all([recoverAbandonedProcessing(), recoverAbandonedProcessing()]);
    expect(counts[0] + counts[1]).toBe(6);
    expect(files.every((f) => rec(f._id)!.status === "failed")).toBe(true);
    expect(rec(activeOne._id)!.status).toBe("processing");
  });

  it("a job that completes before recovery's write is not overwritten (filter re-checked per document)", async () => {
    const f = abandoned();
    // Completion lands first (the attempt's owned save), then recovery runs.
    const doc = hydrate(rec(f._id)!);
    doc.$where = { processingLeaseOwner: "deadproc:attempt" };
    doc.status = "ready";
    doc.processingLeaseExpiresAt = undefined;
    await (doc.save as () => Promise<void>)();
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(0);
    expect(rec(f._id)!.status).toBe("ready");
  });

  it("an attempt still alive after being recovered (e.g. heartbeats blocked) may still record its real outcome; no duplicate ingestion", async () => {
    let release!: () => void;
    teamA.submit.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ingestionId: "late" }))));
    const f = seed({ status: "uploading" });
    const pending = handOffToTeamA(hydrate(rec(f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    // Simulate lost heartbeats: the lease is expired and recovery runs.
    rec(f._id)!.processingLeaseExpiresAt = past();
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(1);
    expect(rec(f._id)!.status).toBe("failed");
    release();
    await pending;
    expect(rec(f._id)!.status).toBe("ready"); // truthful completion of the same attempt
    expect(teamA.submit).toHaveBeenCalledTimes(1);
  });

  it("a superseded attempt (a retry took over after recovery) cannot overwrite the newer attempt", async () => {
    let releaseOld!: () => void;
    teamA.submit.mockImplementationOnce(() => new Promise((resolve) => (releaseOld = () => resolve({ ingestionId: "old" }))));
    const f = seed({ status: "uploading" });
    const oldAttempt = handOffToTeamA(hydrate(rec(f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    rec(f._id)!.processingLeaseExpiresAt = past();
    await recoverAbandonedProcessing({ workspaceId: WS });

    // The user retries: a new attempt takes the lease and is still running.
    let releaseNew!: () => void;
    teamA.submit.mockImplementationOnce(() => new Promise((resolve) => (releaseNew = () => resolve({ ingestionId: "new" }))));
    const newAttempt = retry(String(f._id));
    for (let i = 0; i < 20; i++) await tick();
    const newOwner = rec(f._id)!.processingLeaseOwner;
    expect(rec(f._id)!.status).toBe("processing");

    releaseOld(); // the stale attempt's ingestion call returns now
    await oldAttempt;
    // Its very first write after submit fails the lease check, so it writes nothing at all: not its
    // ingestion id, not a status (it never even asks for one).
    expect(rec(f._id)!.status).toBe("processing");
    expect(rec(f._id)!.processingLeaseOwner).toBe(newOwner);
    expect(rec(f._id)!.ingestionId).toBeUndefined();
    expect(teamA.checkStatus).not.toHaveBeenCalled();

    releaseNew();
    await newAttempt;
    expect(rec(f._id)).toMatchObject({ status: "ready", ingestionId: "new" });
  });

  it("two simultaneous retries of a recovered file submit to ingestion only once", async () => {
    const f = abandoned();
    await list();
    const [r1, r2] = await Promise.all([retry(String(f._id)), retry(String(f._id))]);
    expect(teamA.submit).toHaveBeenCalledTimes(1);
    expect([r1.status, r2.status].every((s) => s < 500)).toBe(true);
    expect(rec(f._id)!.status).toBe("ready");
  });
});

describe("lease lifecycle of a live attempt", () => {
  it("a long-running ingestion keeps renewing its lease and is never recovered while alive (20 minutes)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let release!: () => void;
    teamA.submit.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ingestionId: "slow" }))));
    const f = seed({ status: "uploading" });
    const pending = handOffToTeamA(hydrate(rec(f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    expect(rec(f._id)!.status).toBe("processing");

    for (let minute = 0; minute < 20; minute++) {
      vi.advanceTimersByTime(60_000);
      for (let i = 0; i < 5; i++) await tick();
      expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(0);
    }
    expect((rec(f._id)!.processingLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now());

    release();
    await pending;
    expect(rec(f._id)!.status).toBe("ready");
    expect(rec(f._id)!.processingLeaseExpiresAt).toBeUndefined(); // released
    const heartbeatsBefore = vi.mocked(FileModel.updateOne).mock.calls.length;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 4);
    expect(vi.mocked(FileModel.updateOne).mock.calls.length).toBe(heartbeatsBefore); // heartbeat stopped
  });

  it("the heartbeat never revives a file it no longer owns (recovered + retried, or completed)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    teamA.submit.mockImplementation(() => new Promise(() => undefined)); // never answers
    const f = seed({ status: "uploading" });
    void handOffToTeamA(hydrate(rec(f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    // Someone else owns it now (e.g. recovered and retried elsewhere) and finished it.
    Object.assign(rec(f._id)!, { processingLeaseOwner: "other:attempt", status: "ready", processingLeaseExpiresAt: undefined });
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    for (let i = 0; i < 5; i++) await tick();
    expect(rec(f._id)).toMatchObject({ status: "ready", processingLeaseOwner: "other:attempt" });
    expect(rec(f._id)!.processingLeaseExpiresAt).toBeUndefined();
  });

  it("a file deleted while its ingestion runs is not recreated by the attempt or its heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let release!: () => void;
    teamA.submit.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ingestionId: "x" }))));
    const f = seed({ status: "uploading" });
    const pending = handOffToTeamA(hydrate(rec(f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    store.splice(store.findIndex((r) => String(r._id) === String(f._id)), 1); // user deleted it
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    for (let i = 0; i < 5; i++) await tick();
    release();
    await expect(pending).resolves.toBeDefined();
    expect(store).toHaveLength(0);
  });
});

describe("retry and duplicate prevention after recovery", () => {
  it("a recovered file can be retried with the existing retry route (same File, same document id)", async () => {
    const f = abandoned();
    const before = await retry(String(f._id));
    expect(before.status).toBe(200); // recovery ran inside the retry route first
    expect(teamA.submit).toHaveBeenCalledTimes(1);
    expect(teamA.submit.mock.calls[0][0]).toMatchObject({ document_id: String(f._id) });
    expect(rec(f._id)).toMatchObject({ status: "ready", processingError: null });
    expect(store).toHaveLength(1);
  });

  it("a live (not abandoned) file still cannot be retried (409, untouched)", async () => {
    const f = live();
    const response = await retry(String(f._id));
    expect(response.status).toBe(409);
    expect(teamA.submit).not.toHaveBeenCalled();
    expect(rec(f._id)!.status).toBe("processing");
  });

  it("PDF (Task 8): re-uploading content stuck in an ABANDONED attempt reuses that File (no second record, no second copy)", async () => {
    const f = abandoned({ contentSha256: sha("%PDF same") });
    const response = await UPLOAD(pdfForm("%PDF same"), params(WS));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ id: String(f._id), reusedExisting: true, status: "ready" });
    expect(store).toHaveLength(1);
    expect(storeFile).not.toHaveBeenCalled();
    expect(teamA.submit).toHaveBeenCalledTimes(1);
  });

  it("PDF (Task 8): identical content still being processed by a LIVE attempt still answers 409", async () => {
    live({ contentSha256: sha("%PDF same") });
    const response = await UPLOAD(pdfForm("%PDF same"), params(WS));
    expect(response.status).toBe(409);
    expect(store).toHaveLength(1);
    expect(teamA.submit).not.toHaveBeenCalled();
  });

  it("YouTube (Task 13): the same video stuck in an abandoned attempt is returned as the existing (recovered) file, not re-ingested", async () => {
    const f = abandoned({ type: "youtube_url", youtubeVideoId: VIDEO, storageUrl: `https://youtu.be/${VIDEO}`, contentSha256: undefined });
    const response = await UPLOAD(youtubeForm(`https://www.youtube.com/watch?v=${VIDEO}`), params(WS));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ id: String(f._id), status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE, reusedExisting: true });
    expect(store).toHaveLength(1);
    expect(teamA.submit).not.toHaveBeenCalled();
  });

  it("YouTube (Task 13): the same video in a LIVE attempt is still a 409 duplicate naming it", async () => {
    const f = live({ type: "youtube_url", youtubeVideoId: VIDEO, storageUrl: `https://youtu.be/${VIDEO}` });
    const response = await UPLOAD(youtubeForm(`https://youtu.be/${VIDEO}`), params(WS));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ duplicate: true, existingFile: { id: String(f._id) } });
  });

  it("a brand-new upload is created, leased while ingesting, and released when done", async () => {
    let release!: () => void;
    teamA.submit.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ingestionId: "n" }))));
    const pending = UPLOAD(pdfForm("%PDF new"), params(WS));
    for (let i = 0; i < 40; i++) await tick();
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ status: "processing" });
    expect(typeof store[0].processingLeaseOwner).toBe("string");
    expect((store[0].processingLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now());
    release();
    expect((await pending).status).toBe(201);
    expect(store[0].status).toBe("ready");
    expect(store[0].processingLeaseExpiresAt).toBeUndefined();
  });
});

describe("legacy operator filter", () => {
  it("targets only lease-less in-progress records older than the cut-off", () => {
    const cutoff = new Date();
    expect(legacyStuckFilter(cutoff)).toEqual({
      status: { $in: ["uploading", "processing"] },
      processingLeaseOwner: { $exists: false },
      processingLeaseExpiresAt: { $exists: false },
      updatedAt: { $lt: cutoff },
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// Task 18 final verification — creation-time lease, crash windows, heartbeat failure / stalls, late
// results. `hangSaves` simulates the process dying at an exact point.
// ---------------------------------------------------------------------------------------------------

const createdArgs = () => vi.mocked(FileModel.create).mock.calls.map(([fields]) => fields as Record<string, unknown>);
const afterTtl = () => new Date(Date.now() + LEASE_TTL_MS + 1000);

describe("lease from creation (no unleased in-progress record)", () => {
  it("a new PDF File is INSERTED with status uploading AND its lease in the same create call; the hand-off keeps that owner", async () => {
    let atInsert: Record<string, unknown> | null = null;
    vi.mocked(FileModel.create).mockImplementationOnce((async (fields: Record<string, unknown>) => {
      await tick();
      const created = insertRecord(fields);
      atInsert = { ...created }; // what is durable at the very moment of insertion
      return hydrate(created);
    }) as never);

    const response = await UPLOAD(pdfForm("%PDF fresh"), params(WS));

    expect(response.status).toBe(201);
    expect(atInsert).toMatchObject({ status: "uploading", processingLeaseOwner: expect.any(String) });
    expect((atInsert!.processingLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now());
    // Not acquired a second time: the record finishes under the owner it was created with.
    expect(store[0].processingLeaseOwner).toBe(atInsert!.processingLeaseOwner);
    expect(store[0].status).toBe("ready");
  });

  it("a new YouTube File is inserted with its lease too, and keeps that owner", async () => {
    const response = await UPLOAD(youtubeForm(`https://youtu.be/${VIDEO}`), params(WS));
    expect(response.status).toBe(201);
    const [fields] = createdArgs();
    expect(fields).toMatchObject({ status: "uploading", type: "youtube_url", processingLeaseOwner: expect.any(String) });
    expect(fields.processingLeaseExpiresAt).toBeInstanceOf(Date);
    expect(store[0].processingLeaseOwner).toBe(fields.processingLeaseOwner);
    expect(referenceYoutubeUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["PDF", () => pdfForm("%PDF crash")],
    ["YouTube", () => youtubeForm(`https://youtu.be/${VIDEO}`)],
  ])("%s: the process dies immediately after creation (before the hand-off writes anything) -> recovered once the lease expires, never before", async (_label, form) => {
    hangSaves = 1; // the very first write after the insert (the hand-off's lease confirmation) never happens
    void UPLOAD(form(), params(WS));
    for (let i = 0; i < 40; i++) await tick();

    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ status: "uploading", processingLeaseOwner: expect.any(String) });
    expect(teamA.submit).not.toHaveBeenCalled();
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(0); // lease still valid: not yet
    expect(await recoverAbandonedProcessing({ workspaceId: WS, now: afterTtl() })).toBe(1);
    expect(store[0]).toMatchObject({ status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE });
  });

  it("a creation lease that already expired and was recovered is NOT resumed by its (slow) original request", async () => {
    hangSaves = 0;
    // Create the record as the route does, but recover it before the hand-off confirms the lease.
    const owner = "slow:creator";
    const created = insertRecord({ workspaceId: WS, originalName: "a.pdf", type: "pdf", storageUrl: "/x", status: "uploading", processingLeaseOwner: owner, processingLeaseExpiresAt: past() });
    await recoverAbandonedProcessing({ workspaceId: WS });
    const result = await handOffToTeamA(hydrate(rec(created._id)!) as never, OWNER, owner);
    expect(teamA.submit).not.toHaveBeenCalled(); // ownership confirmation failed before submitting
    expect(result.status).toBe("failed");
    expect(rec(created._id)!.processingError).toBe(PROCESSING_INTERRUPTED_MESSAGE);
  });
});

describe("duplicates and retries never steal a lease", () => {
  it.each([
    ["identical PDF content", () => pdfForm("%PDF same"), { contentSha256: sha("%PDF same") }],
    ["the same YouTube video", () => youtubeForm(`https://www.youtube.com/watch?v=${VIDEO}`), { type: "youtube_url", youtubeVideoId: VIDEO, storageUrl: `https://youtu.be/${VIDEO}` }],
  ])("%s while another attempt holds a live lease: 409, owner and expiry untouched", async (_label, form, fields) => {
    const active = live(fields);
    const before = { owner: active.processingLeaseOwner, expires: (active.processingLeaseExpiresAt as Date).getTime() };
    const response = await UPLOAD(form(), params(WS));
    expect(response.status).toBe(409);
    expect(rec(active._id)!.processingLeaseOwner).toBe(before.owner);
    expect((rec(active._id)!.processingLeaseExpiresAt as Date).getTime()).toBe(before.expires);
    expect(teamA.submit).not.toHaveBeenCalled();
  });

  it("two concurrent NEW uploads of the same content: one record, owned by the winner's creation lease; the loser's lease is never written", async () => {
    let release!: () => void;
    teamA.submit.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ingestionId: "w" }))));
    const p1 = UPLOAD(pdfForm("%PDF race"), params(WS));
    const p2 = UPLOAD(pdfForm("%PDF race"), params(WS));
    for (let i = 0; i < 60; i++) await tick();
    expect(store).toHaveLength(1);
    const owners = createdArgs().map((f) => f.processingLeaseOwner);
    expect(new Set(owners).size).toBe(owners.length); // each attempt generated its own
    expect(owners).toContain(store[0].processingLeaseOwner);
    release();
    const statuses = (await Promise.all([p1, p2])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect(teamA.submit).toHaveBeenCalledTimes(1);
  });

  it("retry of a recovered file acquires a NEW lease owner (fresh, not the dead attempt's)", async () => {
    const f = abandoned();
    let release!: () => void;
    teamA.submit.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ ingestionId: "r" }))));
    const pending = retry(String(f._id));
    for (let i = 0; i < 40; i++) await tick();
    const owner = rec(f._id)!.processingLeaseOwner as string;
    expect(owner).not.toBe("deadproc:attempt");
    expect(owner).toMatch(/^[0-9a-f]{8}:[0-9a-f-]{36}$/);
    expect(rec(f._id)!.status).toBe("processing");
    release();
    await pending;
    expect(rec(f._id)).toMatchObject({ status: "ready", ingestionId: "r", processingLeaseOwner: owner });
  });
});

describe("heartbeat failure, stalled event loop and late results", () => {
  async function startLongAttempt() {
    let release!: (ingestionId: string) => void;
    teamA.submit.mockImplementationOnce(() => new Promise((resolve) => (release = (ingestionId) => resolve({ ingestionId }))));
    const f = seed({ status: "failed", processingError: "x" });
    const pending = handOffToTeamA(hydrate(rec(f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    return { f, pending, release: (id: string) => release(id), owner: rec(f._id)!.processingLeaseOwner as string };
  }

  it("temporary heartbeat database failures are tolerated: the lease is renewed by the next successful beat", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { f, pending, release } = await startLongAttempt();
    const realUpdateOne = vi.mocked(FileModel.updateOne).getMockImplementation()!;
    let failures = 0;
    vi.mocked(FileModel.updateOne).mockImplementation((async (...args: Parameters<typeof realUpdateOne>) => {
      if (failures < 6) {
        failures++;
        throw new Error("db timeout");
      }
      return realUpdateOne(...args);
    }) as never);

    for (let beat = 0; beat < 12; beat++) {
      vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
      for (let i = 0; i < 5; i++) await tick();
      expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(0); // 3 minutes of failures < 5-minute lease
    }
    expect(failures).toBe(6);
    expect((rec(f._id)!.processingLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now() + LEASE_TTL_MS - HEARTBEAT_INTERVAL_MS - 1);
    release("ok");
    await pending;
    expect(rec(f._id)!.status).toBe("ready");
  });

  it("an event-loop stall shorter than the lease: the first beat after it restores the full lease; nothing is recovered", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { f, pending, release } = await startLongAttempt();
    vi.setSystemTime(Date.now() + 4 * 60 * 1000); // 4 minutes pass with no timer able to run
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(0);
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS); // the loop resumes: one beat
    for (let i = 0; i < 5; i++) await tick();
    expect((rec(f._id)!.processingLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now() + LEASE_TTL_MS - 1000);
    release("ok");
    await pending;
    expect(rec(f._id)!.status).toBe("ready");
  });

  // The old attempt's Team A call ignores its deadline here (the mock never honours the abort signal):
  // this models the one case timers cannot fence — a process frozen for longer than the lease.
  it("FROZEN-process case: lease lost, recovery, RETRY, then the old Team A call returns: the old attempt changes nothing", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const old = await startLongAttempt();
    vi.mocked(FileModel.updateOne).mockRejectedValue(new Error("db unreachable")); // every heartbeat fails
    // Past the PDF lease plus a minute without renewal (the PDF lease is the long one since 2026-12-16).
    const beats = Math.ceil(leaseTtlFor("pdf") / HEARTBEAT_INTERVAL_MS) + 2;
    for (let beat = 0; beat < beats; beat++) {
      vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
      for (let i = 0; i < 3; i++) await tick();
    }
    vi.mocked(FileModel.updateOne).mockReset();
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(1);
    expect(rec(old.f._id)!.status).toBe("failed");

    // The user retries: a new attempt takes a new lease and is in flight.
    let releaseNew!: () => void;
    teamA.submit.mockImplementationOnce(() => new Promise((resolve) => (releaseNew = () => resolve({ ingestionId: "new" }))));
    const newAttempt = handOffToTeamA(hydrate(rec(old.f._id)!) as never, OWNER);
    for (let i = 0; i < 20; i++) await tick();
    const newOwner = rec(old.f._id)!.processingLeaseOwner;
    expect(newOwner).not.toBe(old.owner);

    old.release("old"); // the original request finally returns
    await old.pending;
    expect(rec(old.f._id)).toMatchObject({ status: "processing", processingLeaseOwner: newOwner });
    expect(rec(old.f._id)!.ingestionId).toBeUndefined();
    expect(teamA.checkStatus).not.toHaveBeenCalled(); // the old attempt stopped at its first write

    releaseNew();
    await newAttempt;
    expect(rec(old.f._id)).toMatchObject({ status: "ready", ingestionId: "new", processingLeaseOwner: newOwner });
  });

  it("the old Team A call returns AFTER recovery but BEFORE any retry: its real outcome is recorded, and while it finishes the record stays recoverable", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const old = await startLongAttempt();
    rec(old.f._id)!.processingLeaseExpiresAt = past(); // its heartbeats were lost
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(1);
    expect(rec(old.f._id)!.processingLeaseExpiresAt).toBeUndefined();

    hangSaves = 0;
    let releaseStatus!: () => void;
    teamA.checkStatus.mockImplementationOnce(() => new Promise((resolve) => (releaseStatus = () => resolve({ status: "ready", error: null }))));
    old.release("old");
    for (let i = 0; i < 20; i++) await tick();
    // Its intermediate write puts the record back in progress WITH a fresh expiry (so a crash here is
    // still recoverable), under its own owner.
    expect(rec(old.f._id)).toMatchObject({ status: "processing", ingestionId: "old", processingLeaseOwner: old.owner });
    expect((rec(old.f._id)!.processingLeaseExpiresAt as Date).getTime()).toBeGreaterThan(Date.now());
    // A retry attempted meanwhile is refused (it is in progress again), so no second ingestion starts.
    expect((await retry(String(old.f._id))).status).toBe(409);

    releaseStatus();
    await old.pending;
    expect(rec(old.f._id)).toMatchObject({ status: "ready", ingestionId: "old", processingError: null });
    expect(rec(old.f._id)!.processingLeaseExpiresAt).toBeUndefined();
    expect(teamA.submit).toHaveBeenCalledTimes(1);
  });

  it("a crash right after that late intermediate write leaves a recoverable record (expiry present)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const old = await startLongAttempt();
    rec(old.f._id)!.processingLeaseExpiresAt = past();
    await recoverAbandonedProcessing({ workspaceId: WS });
    teamA.checkStatus.mockImplementationOnce(() => new Promise(() => undefined)); // the process dies here
    old.release("old");
    for (let i = 0; i < 20; i++) await tick();
    expect(rec(old.f._id)!.status).toBe("processing");
    const afterPdfLease = new Date(Date.now() + leaseTtlFor("pdf") + 1000);
    expect(await recoverAbandonedProcessing({ workspaceId: WS, now: afterPdfLease })).toBe(1);
    expect(rec(old.f._id)!.status).toBe("failed");
  });

  it("after losing its lease the old attempt cannot renew it, and its heartbeat stops itself", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const old = await startLongAttempt();
    Object.assign(rec(old.f._id)!, { processingLeaseOwner: "new:attempt", processingLeaseExpiresAt: future() });
    const expiresBefore = (rec(old.f._id)!.processingLeaseExpiresAt as Date).getTime();
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    for (let i = 0; i < 5; i++) await tick();
    const callsAfterFirstMiss = vi.mocked(FileModel.updateOne).mock.calls.length;
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 10);
    for (let i = 0; i < 5; i++) await tick();
    expect(vi.mocked(FileModel.updateOne).mock.calls.length).toBe(callsAfterFirstMiss); // stopped
    expect(rec(old.f._id)!.processingLeaseOwner).toBe("new:attempt");
    expect((rec(old.f._id)!.processingLeaseExpiresAt as Date).getTime()).toBe(expiresBefore);
    old.release("old");
    await old.pending;
    expect(rec(old.f._id)!.processingLeaseOwner).toBe("new:attempt");
    expect(rec(old.f._id)!.ingestionId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------
// Task 18 — retry vs late completion (deterministic, through the REAL upload and retry routes).
//
// VERIFIED POLICY: every attempt's Team A request has a hard deadline (TEAM_A_INGEST_TIMEOUT_MS) that
// aborts the request and starts when its lease is written; LEASE_TTL_MS is longer. So in a live process
// the lease can only be recovered after the old request is over: a retry never overlaps it, and the old
// attempt can never overwrite the retry (ownership fencing). The mocked Team A call below honours the
// abort signal exactly as fetch() does.
// ---------------------------------------------------------------------------------------------------

describe("retry vs late completion of a presumed-dead attempt", () => {
  // Attempt A is a YouTube link: since YouTube links may be transcribed from their audio, they get the
  // MP4 deadline and lease (lib/processingRecovery.ts). The policy under test is the same.
  const DEADLINE_MS = ingestTimeoutFor("youtube_url");
  const LEASE_MS = leaseTtlFor("youtube_url");

  let inFlight = 0;
  let maxInFlight = 0;

  /** A Team A submit that stays pending until released, and is aborted by the caller's deadline. */
  function pausedSubmit(options: { honourAbort: boolean }) {
    const control: { release: (o: { ingestionId: string } | Error) => void; aborted: unknown } = {
      release: () => undefined,
      aborted: null,
    };
    teamA.submit.mockImplementationOnce((_req: unknown, _ctx: unknown, opts?: { signal?: AbortSignal }) =>
      new Promise((resolve, reject) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        let settled = false;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          inFlight--;
          fn();
        };
        control.release = (o) => settle(() => (o instanceof Error ? reject(o) : resolve(o)));
        if (options.honourAbort) {
          opts?.signal?.addEventListener("abort", () => {
            control.aborted = opts.signal!.reason;
            settle(() => reject(opts.signal!.reason));
          });
        }
      })
    );
    return control;
  }

  async function startAttemptA(options: { honourAbort: boolean }) {
    const a = pausedSubmit(options);
    const pendingA = UPLOAD(youtubeForm(`https://youtu.be/${VIDEO}`), params(WS)).then(
      (r) => r.status,
      () => "request crashed" as const
    );
    for (let i = 0; i < 40; i++) await tick();
    const file = store[0];
    expect(file).toMatchObject({ status: "processing" });
    return { a, file, ownerA: file.processingLeaseOwner as string, pendingA };
  }

  /** Attempt A's process loses the database: its heartbeats AND its own owned writes fail. */
  function partitionAttempt(ownerA: string) {
    partitioned = (where) => where.processingLeaseOwner === ownerA && !("status" in where);
    vi.mocked(FileModel.updateOne).mockImplementation((async (filter: Record<string, unknown>) => {
      if (filter.processingLeaseOwner === ownerA) throw Object.assign(new Error("connection lost"), { name: "MongoNetworkError" });
      return { matchedCount: 0, modifiedCount: 0 };
    }) as never);
  }

  async function advance(ms: number) {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 10; i++) await tick();
  }

  beforeEach(() => {
    inFlight = 0;
    maxInFlight = 0;
  });

  it("exact sequence (live process, heartbeats fail): A's request is aborted by its deadline BEFORE its lease can expire; recovery; the retry B runs alone; A cannot touch B", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { a, file, ownerA, pendingA } = await startAttemptA({ honourAbort: true }); // steps 1-2
    partitionAttempt(ownerA); // step 3: heartbeats (and A's writes) fail

    // Walk the clock in 30 s steps. Recovery is tried at every step; the retry as soon as it is possible.
    let recoveredAtMs: number | null = null;
    let abortedAtMs: number | null = null;
    for (let elapsed = 30_000; elapsed <= LEASE_MS + 60_000; elapsed += 30_000) {
      await advance(30_000);
      if (abortedAtMs === null && a.aborted) abortedAtMs = elapsed;
      if (recoveredAtMs === null && (await recoverAbandonedProcessing({ workspaceId: WS })) === 1) recoveredAtMs = elapsed;
    }
    expect(abortedAtMs).toBe(DEADLINE_MS); // A's own request ended at its deadline...
    expect((a.aborted as DOMException).name).toBe("TimeoutError");
    expect(recoveredAtMs).toBeGreaterThan(DEADLINE_MS); // ...and only later could recovery act (step 4)
    expect(recoveredAtMs! - abortedAtMs!).toBeGreaterThanOrEqual(FENCE_MARGIN_MS);
    expect(await pendingA).toBe("request crashed"); // A's process could not record anything (no database)
    expect(file).toMatchObject({ status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE, processingLeaseOwner: ownerA });

    // Step 5-6: the user retries. B is accepted and acquires a NEW lease. A's request is no longer in flight.
    const b = pausedSubmit({ honourAbort: true });
    const pendingB = retry(String(file._id));
    for (let i = 0; i < 40; i++) await tick();
    expect(teamA.submit).toHaveBeenCalledTimes(2);
    expect(inFlight).toBe(1); // only B
    expect(maxInFlight).toBe(1); // never two Team A requests for this File at the same time
    const ownerB = file.processingLeaseOwner;
    expect(ownerB).not.toBe(ownerA);

    // Step 7: A "returns" after B started — its request was already aborted, and its process regains
    // the database: nothing of A can be written any more.
    partitioned = null;
    a.release({ ingestionId: "A" });
    for (let i = 0; i < 20; i++) await tick();
    expect(file).toMatchObject({ status: "processing", processingLeaseOwner: ownerB });

    b.release({ ingestionId: "B" });
    expect((await pendingB).status).toBe(200);
    expect(file).toMatchObject({ status: "ready", ingestionId: "B", processingLeaseOwner: ownerB, processingError: null });
    expect(teamA.submit).toHaveBeenCalledTimes(2);
  });

  it("A's heartbeat cannot renew its lease after recovery (status no longer in progress)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { file, ownerA } = await startAttemptA({ honourAbort: false });
    file.processingLeaseExpiresAt = past();
    await recoverAbandonedProcessing({ workspaceId: WS });
    await advance(HEARTBEAT_INTERVAL_MS * 3);
    expect(file).toMatchObject({ status: "failed", processingLeaseOwner: ownerA });
    expect(file.processingLeaseExpiresAt).toBeUndefined();
  });

  it("reverse ordering (live process): A returns just BEFORE the retry — its real outcome stands, nothing is left to recover, the retry is refused, one submission", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { a, file, ownerA, pendingA } = await startAttemptA({ honourAbort: true });
    vi.mocked(FileModel.updateOne).mockRejectedValue(new Error("db timeout")); // heartbeats fail, writes still work
    await advance(4.5 * 60_000);
    a.release({ ingestionId: "A" }); // A returns before its deadline
    expect(await pendingA).toBe(201);
    expect(file).toMatchObject({ status: "ready", ingestionId: "A", processingLeaseOwner: ownerA });

    await advance(LEASE_MS);
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(0);
    const retried = await retry(String(file._id));
    expect(retried.status).toBe(409); // not failed: nothing to retry
    expect(teamA.submit).toHaveBeenCalledTimes(1);
    expect(file).toMatchObject({ status: "ready", ingestionId: "A" });
  });

  it("reverse ordering with a FAILED outcome: A records its failure just before the retry; the retry then runs alone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { a, file, pendingA } = await startAttemptA({ honourAbort: true });
    await advance(2 * 60_000);
    a.release(new TeamASubmitError(502));
    expect(await pendingA).toBe(201);
    expect(file.status).toBe("failed");

    const b = pausedSubmit({ honourAbort: true });
    const pendingB = retry(String(file._id));
    for (let i = 0; i < 40; i++) await tick();
    expect(maxInFlight).toBe(1);
    b.release({ ingestionId: "B" });
    expect((await pendingB).status).toBe(200);
    expect(file).toMatchObject({ status: "ready", ingestionId: "B" });
    expect(teamA.submit).toHaveBeenCalledTimes(2);
  });

  it("FROZEN process (timers cannot run, deadline cannot fire): B is accepted; the backend refuses B while A's job is open (409); A's late result is dropped; a later retry succeeds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { a, file, ownerA, pendingA } = await startAttemptA({ honourAbort: false });
    vi.setSystemTime(Date.now() + LEASE_MS + 60_000); // A's process is frozen: no timer fires
    expect(await recoverAbandonedProcessing({ workspaceId: WS })).toBe(1);

    // The retry runs on another (healthy) instance; the backend still has A's job open -> 409 conflict.
    teamA.submit.mockRejectedValueOnce(new TeamASubmitError(409));
    const retried = await retry(String(file._id));
    expect(retried.status).toBe(200);
    expect(file.status).toBe("failed");
    expect(file.processingError).toBe("This file is already being processed. Please wait a moment, then refresh and try again.");
    const ownerB = file.processingLeaseOwner;
    expect(ownerB).not.toBe(ownerA);

    a.release({ ingestionId: "A" }); // A's process resumes and its request returns
    expect(await pendingA).toBe(201); // its route answers, but with the current record
    expect(file).toMatchObject({ status: "failed", processingLeaseOwner: ownerB });
    expect(file.ingestionId).toBeUndefined(); // A wrote nothing

    const again = await retry(String(file._id)); // later, A's backend job has finished
    expect(again.status).toBe(200);
    expect(file.status).toBe("ready");
    expect(teamA.submit).toHaveBeenCalledTimes(3);
  });

  it("fencing invariant holds in the constants (lease outlives the request deadline by at least a minute)", () => {
    expect(LEASE_TTL_MS).toBeGreaterThan(TEAM_A_INGEST_TIMEOUT_MS);
    expect([DEADLINE_MS, LEASE_MS]).toEqual([VIDEO_INGEST_TIMEOUT_MS, VIDEO_LEASE_TTL_MS]);
    expect(LEASE_MS - DEADLINE_MS).toBeGreaterThanOrEqual(60_000);
    expect(HEARTBEAT_INTERVAL_MS * 4).toBeLessThan(LEASE_MS);
    // PDFs get the long deadline too (2026-12-16: 8.5 minutes for a 1,035-passage PDF with remote embeddings).
    expect([ingestTimeoutFor("pdf"), leaseTtlFor("pdf")]).toEqual([VIDEO_INGEST_TIMEOUT_MS, VIDEO_LEASE_TTL_MS]);
    expect(FENCE_MARGIN_MS).toBeGreaterThanOrEqual(60_000);
    expect(HEARTBEAT_INTERVAL_MS * 4).toBeLessThan(LEASE_TTL_MS);
  });
});
