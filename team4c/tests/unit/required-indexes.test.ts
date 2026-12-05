// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Model } from "mongoose";

import { ConversationModel } from "@/models/Conversation";
import { FileModel } from "@/models/File";
import { MessageModel } from "@/models/Message";
import { RevokedSessionModel } from "@/models/RevokedSession";
import { UserModel } from "@/models/User";
import { WorkspaceModel } from "@/models/Workspace";
import { assessIndex, REQUIRED_INDEXES, uniquenessScope, type ExistingIndex } from "@/lib/requiredIndexes";

/** Task 10 — the index list used by scripts/ensure-indexes.ts, and its non-destructive comparison logic. */

const byName = (collection: string, name: string) =>
  REQUIRED_INDEXES.find((i) => i.collection === collection && i.name === name)!;

describe("REQUIRED_INDEXES matches the Mongoose schemas (no drift)", () => {
  const models: Model<never>[] = [UserModel, WorkspaceModel, ConversationModel, MessageModel, FileModel,
    RevokedSessionModel] as unknown as Model<never>[];

  it("declares exactly the indexes the schemas declare, with the same options", () => {
    const fromSchemas = models.flatMap((model) =>
      model.schema.indexes().map(([key, options]) => ({
        collection: model.collection.collectionName,
        key: JSON.stringify(key),
        unique: Boolean(options.unique),
        sparse: Boolean(options.sparse),
        partial: JSON.stringify(options.partialFilterExpression ?? null),
        ttl: options.expireAfterSeconds ?? null,
      }))
    );
    const fromList = REQUIRED_INDEXES.map((i) => ({
      collection: i.collection,
      key: JSON.stringify(i.key),
      unique: Boolean(i.options.unique),
      sparse: Boolean(i.options.sparse),
      partial: JSON.stringify(i.options.partialFilterExpression ?? null),
      ttl: i.options.expireAfterSeconds ?? null,
    }));
    const sort = (rows: typeof fromList) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(sort(fromList)).toEqual(sort(fromSchemas));
  });

  it("keeps the production name of the duplicate-upload index", () => {
    expect(byName("files", "workspace_content_sha256_unique").key).toEqual({ workspaceId: 1, contentSha256: 1 });
  });

  it("declares the Task 13 YouTube index as unique per workspace and partial (older records are not constrained)", () => {
    const yt = byName("files", "workspace_youtube_video_id_unique");
    expect(yt.key).toEqual({ workspaceId: 1, youtubeVideoId: 1 });
    expect(yt.options).toEqual({ unique: true, partialFilterExpression: { youtubeVideoId: { $type: "string" } } });
    expect(uniquenessScope(yt)).toEqual({ youtubeVideoId: { $type: "string" } });
  });
});

describe("assessIndex", () => {
  const sha = byName("files", "workspace_content_sha256_unique");
  const ttl = byName("revokedsessions", "expiresAt_1");
  const email = byName("users", "email_1");

  it("is ok for an identical existing index, even under another name", () => {
    const existing: ExistingIndex[] = [
      { name: "_id_", key: { _id: 1 } },
      { name: "custom", key: { workspaceId: 1, contentSha256: 1 }, unique: true,
        partialFilterExpression: { contentSha256: { $type: "string" } } },
    ];
    expect(assessIndex(sha, existing)).toEqual({ state: "ok", existingName: "custom" });
  });

  it("reports missing when no index has the key or the name", () => {
    expect(assessIndex(sha, [{ name: "workspaceId_1", key: { workspaceId: 1 } }])).toEqual({ state: "missing" });
  });

  it("treats a same-key index without unique as incompatible (never replaced)", () => {
    const status = assessIndex(email, [{ name: "email_1", key: { email: 1 } }]);
    expect(status).toMatchObject({ state: "incompatible", existingName: "email_1" });
    expect(status.state === "incompatible" && status.reason).toMatch(/unique/);
  });

  it("treats a different partial filter as incompatible", () => {
    const status = assessIndex(sha, [{ name: "workspace_content_sha256_unique", key: { workspaceId: 1, contentSha256: 1 },
      unique: true, partialFilterExpression: { contentSha256: { $exists: true } } }]);
    expect(status.state === "incompatible" && status.reason).toMatch(/partialFilterExpression/);
  });

  it("treats key order as significant for compound indexes", () => {
    const status = assessIndex(sha, [{ name: "workspace_content_sha256_unique", key: { contentSha256: 1, workspaceId: 1 },
      unique: true, partialFilterExpression: { contentSha256: { $type: "string" } } }]);
    expect(status).toMatchObject({ state: "incompatible", reason: "same name, different key" });
  });

  it("checks TTL seconds", () => {
    expect(assessIndex(ttl, [{ name: "expiresAt_1", key: { expiresAt: 1 }, expireAfterSeconds: 0 }]).state).toBe("ok");
    expect(assessIndex(ttl, [{ name: "expiresAt_1", key: { expiresAt: 1 }, expireAfterSeconds: 60 }]).state).toBe("incompatible");
    expect(assessIndex(ttl, [{ name: "expiresAt_1", key: { expiresAt: 1 } }]).state).toBe("incompatible");
  });

  it("accepts numeric key values stored as doubles or longs", () => {
    expect(assessIndex(email, [{ name: "email_1", key: { email: 1.0 }, unique: true }]).state).toBe("ok");
  });
});

describe("uniquenessScope (duplicate pre-check)", () => {
  it("uses the partial filter, the sparse field, or the whole collection", () => {
    expect(uniquenessScope(byName("files", "workspace_content_sha256_unique"))).toEqual({ contentSha256: { $type: "string" } });
    expect(uniquenessScope(byName("files", "uploadIdempotencyKey_1"))).toEqual({ $or: [{ uploadIdempotencyKey: { $exists: true } }] });
    expect(uniquenessScope(byName("users", "email_1"))).toEqual({});
  });
});
