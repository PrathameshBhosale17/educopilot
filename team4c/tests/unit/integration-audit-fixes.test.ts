// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Integration audit fixes (2026-10-29), found on the live laptop stack:
 *  1. Deleting a material or a workspace removed only 4C's own records; the
 *     document stayed retrievable and cited by Team A/B. Both delete routes
 *     now call DELETE /v1/documents/{id} first and delete nothing if it fails.
 *  2. A 413 from /v1/ingest fell through to the generic failure message.
 *  3. /api/chat had no rate limit.
 *  4. No security headers; X-Powered-By was sent.
 *  5. (round 5) A workspace delete sent its document deletes in parallel and
 *     the backend's embedded vector store failed; they are now sequential.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/Workspace", () => ({
  WorkspaceModel: { findById: vi.fn(), findByIdAndDelete: vi.fn().mockResolvedValue(null) },
}));
vi.mock("@/models/File", () => ({
  FileModel: {
    find: vi.fn(),
    findById: vi.fn(),
    findByIdAndDelete: vi.fn(),
    deleteMany: vi.fn().mockResolvedValue({ deletedCount: 0 }),
  },
}));
vi.mock("@/models/Conversation", () => ({
  ConversationModel: { find: vi.fn().mockResolvedValue([]), deleteMany: vi.fn().mockResolvedValue({ deletedCount: 0 }) },
}));
vi.mock("@/models/Message", () => ({
  MessageModel: { deleteMany: vi.fn().mockResolvedValue({ deletedCount: 0 }) },
}));
vi.mock("@/services/storage", () => ({ deleteStoredFile: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/teamA", () => ({ getTeamAService: vi.fn() }));

import { auth } from "@/lib/auth";
import { WorkspaceModel } from "@/models/Workspace";
import { FileModel } from "@/models/File";
import { deleteStoredFile } from "@/services/storage";
import { getTeamAService } from "@/services/teamA";
import { realTeamA, TeamADeleteError, TeamASubmitError } from "@/services/teamA/client";
import { mockTeamA } from "@/services/teamA/mock";
import { describeIngestionFailure } from "@/lib/ingestion";
import { resetRateLimitsForTests, takeRateLimit, chatRateLimitPerMinute } from "@/lib/rateLimit";
import { DELETE as DELETE_FILE } from "@/app/api/workspaces/[id]/files/[fileId]/route";
import { DELETE as DELETE_WORKSPACE } from "@/app/api/workspaces/[id]/route";
import nextConfig from "@/next.config";

const mockedAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>;
const mockedGetTeamAService = vi.mocked(getTeamAService);

const userId = new Types.ObjectId().toString();
const workspaceId = new Types.ObjectId().toString();
const fileId = new Types.ObjectId().toString();

function session() {
  return { user: { id: userId }, expires: "2099-01-01" };
}

function ownWorkspace() {
  vi.mocked(WorkspaceModel.findById).mockResolvedValue({
    _id: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    name: "Audit",
  } as never);
}

type DeleteDocument = (documentId: string, context: { sub: string; workspace_id: string }) => Promise<void>;

function teamAWith(deleteDocument: DeleteDocument) {
  mockedGetTeamAService.mockReturnValue({ submit: vi.fn(), checkStatus: vi.fn(), deleteDocument });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedAuth.mockResolvedValue(session());
  ownWorkspace();
});

describe("DELETE /api/workspaces/[id]/files/[fileId] propagates to retrieval", () => {
  beforeEach(() => {
    vi.mocked(FileModel.findById).mockResolvedValue({
      _id: new Types.ObjectId(fileId),
      workspaceId: new Types.ObjectId(workspaceId),
      storageProvider: "local",
      publicId: "abc",
    } as never);
  });

  it("removes the document from retrieval before deleting 4C's records", async () => {
    const order: string[] = [];
    const deleteDocument = vi.fn<DeleteDocument>(async () => {
      order.push("retrieval");
    });
    teamAWith(deleteDocument);
    vi.mocked(FileModel.findByIdAndDelete).mockImplementation((async () => {
      order.push("mongo");
      return null;
    }) as never);

    const response = await DELETE_FILE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId, fileId }),
    });

    expect(response.status).toBe(200);
    expect(deleteDocument).toHaveBeenCalledWith(fileId, { sub: userId, workspace_id: workspaceId });
    expect(order).toEqual(["retrieval", "mongo"]);
  });

  it("deletes nothing and answers 502 when retrieval removal fails", async () => {
    teamAWith(vi.fn<DeleteDocument>().mockRejectedValue(new TeamADeleteError(503)));

    const response = await DELETE_FILE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId, fileId }),
    });

    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.error).toMatch(/couldn't remove this material from search/i);
    expect(JSON.stringify(body)).not.toMatch(/503|status|http/i);
    expect(FileModel.findByIdAndDelete).not.toHaveBeenCalled();
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });

  it("never calls retrieval removal for a file outside the requested workspace", async () => {
    const deleteDocument = vi.fn<DeleteDocument>();
    teamAWith(deleteDocument);
    vi.mocked(FileModel.findById).mockResolvedValue({
      _id: new Types.ObjectId(fileId),
      workspaceId: new Types.ObjectId(),
    } as never);

    const response = await DELETE_FILE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId, fileId }),
    });

    expect(response.status).toBe(404);
    expect(deleteDocument).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/workspaces/[id] propagates every material to retrieval", () => {
  const second = new Types.ObjectId().toString();

  beforeEach(() => {
    vi.mocked(FileModel.find).mockResolvedValue([
      { _id: new Types.ObjectId(fileId), storageProvider: "local", publicId: "a" },
      { _id: new Types.ObjectId(second), storageProvider: "youtube", publicId: null },
    ] as never);
  });

  it("removes each material from retrieval, then deletes the workspace", async () => {
    const deleteDocument = vi.fn<DeleteDocument>().mockResolvedValue(undefined);
    teamAWith(deleteDocument);

    const response = await DELETE_WORKSPACE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId }),
    });

    expect(response.status).toBe(200);
    expect(deleteDocument.mock.calls.map((call) => call[0]).sort()).toEqual([fileId, second].sort());
    for (const call of deleteDocument.mock.calls) {
      expect(call[1]).toEqual({ sub: userId, workspace_id: workspaceId });
    }
    expect(FileModel.deleteMany).toHaveBeenCalledWith({ workspaceId });
    expect(WorkspaceModel.findByIdAndDelete).toHaveBeenCalledWith(workspaceId);
  });

  it("removes materials one at a time, never in parallel (round 5)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const deleteDocument = vi.fn<DeleteDocument>().mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });
    teamAWith(deleteDocument);

    const response = await DELETE_WORKSPACE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId }),
    });

    expect(response.status).toBe(200);
    expect(deleteDocument).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(1);
  });

  it("stops at the first material that cannot be removed", async () => {
    const deleteDocument = vi.fn<DeleteDocument>().mockRejectedValueOnce(new TypeError("fetch failed"));
    teamAWith(deleteDocument);

    const response = await DELETE_WORKSPACE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId }),
    });

    expect(response.status).toBe(502);
    expect(deleteDocument).toHaveBeenCalledTimes(1);
    expect(WorkspaceModel.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it("deletes nothing when any material cannot be removed from retrieval", async () => {
    teamAWith(
      vi.fn<DeleteDocument>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new TypeError("fetch failed"))
    );

    const response = await DELETE_WORKSPACE(new Request("http://localhost"), {
      params: Promise.resolve({ id: workspaceId }),
    });

    expect(response.status).toBe(502);
    expect(FileModel.deleteMany).not.toHaveBeenCalled();
    expect(WorkspaceModel.findByIdAndDelete).not.toHaveBeenCalled();
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });
});

describe("realTeamA.deleteDocument()", () => {
  const originalFetch = global.fetch;

  beforeEach(async () => {
    process.env.TEAM_A_API_URL = "https://team-a.example.test";
    const { generateKeyPair, exportPKCS8 } = await import("jose");
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    process.env.SERVICE_JWT_PRIVATE_KEY = await exportPKCS8(privateKey);
    process.env.SERVICE_JWT_KID = "k1";
    process.env.SERVICE_JWT_ISSUER = "https://educopilot.internal";
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("sends DELETE /v1/documents/{id} with an ingestion service token and no body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ document_id: fileId, state: "deleted" })));
    global.fetch = fetchMock as never;

    await realTeamA.deleteDocument!(fileId, { sub: userId, workspace_id: workspaceId });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://team-a.example.test/v1/documents/${fileId}`);
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
    const token = String(init.headers.Authorization).replace(/^Bearer /, "");
    const { decodeJwt } = await import("jose");
    const claims = decodeJwt(token);
    expect(claims.aud).toBe("team4a-ingestion");
    expect(claims.scope).toBe("ingest");
    expect(claims.workspace_id).toBe(workspaceId);
  });

  it("rejects with TeamADeleteError on a non-2xx answer", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 503 })) as never;
    await expect(realTeamA.deleteDocument!(fileId, { sub: userId, workspace_id: workspaceId })).rejects.toBeInstanceOf(
      TeamADeleteError
    );
  });

  it("the mock implements it as a no-op", async () => {
    await expect(mockTeamA.deleteDocument!(fileId, { sub: userId, workspace_id: workspaceId })).resolves.toBeUndefined();
  });
});

describe("describeIngestionFailure(413)", () => {
  it("gives a size-specific message instead of the generic one", () => {
    const message = describeIngestionFailure(new TeamASubmitError(413));
    expect(message).toMatch(/too large/i);
    expect(message).not.toContain("413");
  });
});

describe("chat rate limiter", () => {
  const original = process.env.CHAT_RATE_LIMIT_PER_MINUTE;

  beforeEach(() => resetRateLimitsForTests());
  afterEach(() => {
    if (original === undefined) delete process.env.CHAT_RATE_LIMIT_PER_MINUTE;
    else process.env.CHAT_RATE_LIMIT_PER_MINUTE = original;
  });

  it("allows `limit` requests per minute per key, then asks to wait", () => {
    const t0 = 1_000_000;
    expect(takeRateLimit("u1", 2, t0)).toBe(0);
    expect(takeRateLimit("u1", 2, t0 + 1_000)).toBe(0);
    expect(takeRateLimit("u1", 2, t0 + 2_000)).toBe(58);
    expect(takeRateLimit("u2", 2, t0 + 2_000)).toBe(0); // other users are unaffected
    expect(takeRateLimit("u1", 2, t0 + 60_001)).toBe(0); // the window slides
  });

  it("is disabled by 0 and reads CHAT_RATE_LIMIT_PER_MINUTE", () => {
    expect(takeRateLimit("u1", 0)).toBe(0);
    process.env.CHAT_RATE_LIMIT_PER_MINUTE = "5";
    expect(chatRateLimitPerMinute()).toBe(5);
    process.env.CHAT_RATE_LIMIT_PER_MINUTE = "0";
    expect(chatRateLimitPerMinute()).toBe(0);
    process.env.CHAT_RATE_LIMIT_PER_MINUTE = "not-a-number";
    expect(chatRateLimitPerMinute()).toBe(20);
  });

  it("POST /api/chat answers 429 with Retry-After once the user is over the limit", async () => {
    process.env.CHAT_RATE_LIMIT_PER_MINUTE = "1";
    const { POST } = await import("@/app/api/chat/route");
    const bad = () => new Request("http://localhost/api/chat", { method: "POST", body: "not json" });
    const first = await POST(bad()); // admitted, then rejected for its malformed body
    expect(first.status).toBe(400);
    const limited = await POST(bad());
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});

describe("security headers", () => {
  it("sets baseline headers on every path and disables X-Powered-By", async () => {
    expect(nextConfig.poweredByHeader).toBe(false);
    const rules = await nextConfig.headers!();
    const all = rules.find((rule) => rule.source === "/:path*");
    const headers = Object.fromEntries(all!.headers.map((h) => [h.key, h.value]));
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });
});
