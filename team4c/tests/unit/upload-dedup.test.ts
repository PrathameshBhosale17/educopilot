import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Task 8 — workspace-scoped content deduplication (lib/ingestion.ts resolveUploadedFile).
 * The in-memory FileModel below enforces the same rule as the new unique partial index
 * {workspaceId, contentSha256} (and the existing unique uploadIdempotencyKey), throwing MongoDB's
 * duplicate-key error (code 11000) like the database does.
 */
type Doc = { _id: string; workspaceId: string; originalName: string; contentSha256?: string; uploadIdempotencyKey?: string;
  status: "uploading" | "processing" | "ready" | "failed" };
const docs: Doc[] = [];
let nextId = 1;

vi.mock("@/models/File", () => ({
  FileModel: {
    findOne: vi.fn(async (q: Partial<Doc>) =>
      docs.find((d) => Object.entries(q).every(([k, v]) => (d as Record<string, unknown>)[k] === v)) ?? null),
  },
}));
vi.mock("@/services/teamA", () => ({ getTeamAService: vi.fn() }));
vi.mock("@/services/teamA/client", () => ({ TeamASubmitError: class extends Error {} }));
vi.mock("@/services/storage", () => ({ mintLocalStorageRetrievalUrl: vi.fn() }));

import { resolveUploadedFile } from "@/lib/ingestion";

function insert(d: Omit<Doc, "_id">): Doc {
  const clash = docs.find((x) =>
    (d.contentSha256 && x.workspaceId === d.workspaceId && x.contentSha256 === d.contentSha256) ||
    (d.uploadIdempotencyKey && x.uploadIdempotencyKey === d.uploadIdempotencyKey));
  if (clash) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
  const doc = { _id: `f${nextId++}`, ...d };
  docs.push(doc);
  return doc;
}
const creator = (d: Omit<Doc, "_id">) => vi.fn(async () => insert(d) as never);

beforeEach(() => { docs.length = 0; nextId = 1; });

describe("upload deduplication by content", () => {
  it("identical content in the same workspace reuses the existing (ready) record without creating one", async () => {
    insert({ workspaceId: "ws1", originalName: "notes.pdf", contentSha256: "aaa", status: "ready" });
    const create = creator({ workspaceId: "ws1", originalName: "notes-copy.pdf", contentSha256: "aaa", status: "uploading" });
    const r = await resolveUploadedFile("ws1", "key-2", create, "aaa");
    expect(r).toMatchObject({ conflict: false, alreadyReady: true, reused: true, reusedByContent: true });
    expect(create).not.toHaveBeenCalled();
    expect(docs).toHaveLength(1);
  });

  it("identical content whose earlier attempt failed is reused for a fresh attempt (no second record)", async () => {
    insert({ workspaceId: "ws1", originalName: "notes.pdf", contentSha256: "aaa", status: "failed" });
    const r = await resolveUploadedFile("ws1", "key-3", creator({ workspaceId: "ws1", originalName: "x", contentSha256: "aaa", status: "uploading" }), "aaa");
    expect(r).toMatchObject({ conflict: false, alreadyReady: false, reused: true, reusedByContent: true });
    expect(docs).toHaveLength(1);
  });

  it("the same file NAME with different content stays a separate file", async () => {
    insert({ workspaceId: "ws1", originalName: "notes.pdf", contentSha256: "aaa", status: "ready" });
    const r = await resolveUploadedFile("ws1", "key-4", creator({ workspaceId: "ws1", originalName: "notes.pdf", contentSha256: "bbb", status: "uploading" }), "bbb");
    expect(r).toMatchObject({ conflict: false, reused: false });
    expect(docs).toHaveLength(2);
  });

  it("identical content in a different workspace stays independent", async () => {
    insert({ workspaceId: "ws1", originalName: "notes.pdf", contentSha256: "aaa", status: "ready" });
    const r = await resolveUploadedFile("ws2", "key-5", creator({ workspaceId: "ws2", originalName: "notes.pdf", contentSha256: "aaa", status: "uploading" }), "aaa");
    expect(r).toMatchObject({ conflict: false, reused: false });
    expect(docs.filter((d) => d.contentSha256 === "aaa").map((d) => d.workspaceId).sort()).toEqual(["ws1", "ws2"]);
  });

  it("concurrent identical uploads: the loser of the unique index resolves to the winner (in progress -> 409), never a second record", async () => {
    // Both requests looked up the content before either inserted; the winner inserts first.
    const winner = creator({ workspaceId: "ws1", originalName: "a.pdf", contentSha256: "ccc", status: "processing" });
    const loserCreate = vi.fn(async () => {
      await winner();                                    // the winner's insert lands during the loser's attempt
      return insert({ workspaceId: "ws1", originalName: "a.pdf", contentSha256: "ccc", status: "uploading" }) as never;
    });
    const r = await resolveUploadedFile("ws1", "key-loser", loserCreate, "ccc");
    expect(r).toEqual({ conflict: true });
    expect(docs.filter((d) => d.contentSha256 === "ccc")).toHaveLength(1);
  });

  it("concurrent identical uploads where the winner already finished: the loser reuses it", async () => {
    const loserCreate = vi.fn(async () => {
      insert({ workspaceId: "ws1", originalName: "a.pdf", contentSha256: "ddd", status: "ready" });
      return insert({ workspaceId: "ws1", originalName: "a.pdf", contentSha256: "ddd", status: "uploading" }) as never;
    });
    const r = await resolveUploadedFile("ws1", "key-l2", loserCreate, "ddd");
    expect(r).toMatchObject({ conflict: false, alreadyReady: true, reusedByContent: true });
    expect(docs.filter((d) => d.contentSha256 === "ddd")).toHaveLength(1);
  });

  it("the idempotency key is still checked first (a retried request), and callers without a hash are unchanged", async () => {
    insert({ workspaceId: "ws1", originalName: "n.pdf", uploadIdempotencyKey: "same-key", contentSha256: "eee", status: "ready" });
    const r1 = await resolveUploadedFile("ws1", "same-key", creator({ workspaceId: "ws1", originalName: "n.pdf", status: "uploading" }), "eee");
    expect(r1).toMatchObject({ reused: true, alreadyReady: true });
    expect((r1 as { reusedByContent?: boolean }).reusedByContent).toBeUndefined();
    const r2 = await resolveUploadedFile("ws1", "other-key", creator({ workspaceId: "ws1", originalName: "yt", status: "uploading" }));
    expect(r2).toMatchObject({ reused: false });
  });
});
