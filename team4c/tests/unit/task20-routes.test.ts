// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Task 20 (P3) — two small route fixes, through the real handlers with mocked models (no database):
 *  - audit §5.2: a conversation title supplied at creation is validated like a rename (Task 14);
 *  - PCA-14: deleting a workspace also ends its conversations' backend RAG sessions (best effort, after
 *    the authoritative Mongo deletion), as conversation delete already does.
 */

const order: string[] = [];
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/Workspace", () => ({
  WorkspaceModel: { findById: vi.fn(), findByIdAndDelete: vi.fn(async () => { order.push("workspace"); }) },
}));
vi.mock("@/models/Conversation", () => ({
  ConversationModel: {
    create: vi.fn(async (doc: Record<string, unknown>) => ({ _id: new Types.ObjectId(), ...doc })),
    find: vi.fn(),
    deleteMany: vi.fn(async () => { order.push("conversations"); }),
  },
}));
vi.mock("@/models/Message", () => ({ MessageModel: { deleteMany: vi.fn(async () => { order.push("messages"); }), distinct: vi.fn(async () => []) } }));
vi.mock("@/models/File", () => ({ FileModel: { find: vi.fn(async () => []), deleteMany: vi.fn(async () => { order.push("files"); }) } }));
vi.mock("@/lib/documentDeletion", () => ({
  removeFromRetrieval: vi.fn(async () => undefined),
  DocumentDeletionError: class extends Error {},
}));
vi.mock("@/services/storage", () => ({ deleteStoredFile: vi.fn(async () => undefined) }));
vi.mock("@/services/teamB", () => ({ getTeamBService: vi.fn() }));

import { auth } from "@/lib/auth";
import { WorkspaceModel } from "@/models/Workspace";
import { ConversationModel } from "@/models/Conversation";
import { getTeamBService } from "@/services/teamB";
import { POST as CREATE_CONVERSATION } from "@/app/api/workspaces/[id]/conversations/route";
import { DELETE as DELETE_WORKSPACE } from "@/app/api/workspaces/[id]/route";

const OWNER = new Types.ObjectId().toString();
const WS = new Types.ObjectId().toString();
const FOREIGN = new Types.ObjectId().toString();

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const create = (body: unknown, ws = WS) =>
  CREATE_CONVERSATION(new Request("http://localhost", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }), params(ws));
const remove = (ws = WS) => DELETE_WORKSPACE(new Request("http://localhost", { method: "DELETE" }), params(ws));

let deleteSession: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER }, expires: "2099-01-01" } as never);
  vi.mocked(WorkspaceModel.findById).mockImplementation((async (id: string) => ({
    _id: new Types.ObjectId(id),
    userId: new Types.ObjectId(String(id) === FOREIGN ? new Types.ObjectId().toString() : OWNER),
    name: "W",
  })) as never);
  deleteSession = vi.fn(async (sessionId: string) => { order.push(`session:${sessionId}`); });
  vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), deleteSession } as never);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("POST /api/workspaces/[id]/conversations — supplied title validation (audit §5.2)", () => {
  it("no title, or a blank one, still gets the default — what the UI always sends ({}) is unchanged", async () => {
    for (const body of [{}, { title: "" }, { title: "   " }, { title: 42 }]) {
      const response = await create(body);
      expect(response.status).toBe(201);
      expect((await response.json()).title).toBe("New conversation");
    }
  });

  it("a valid supplied title is trimmed and kept", async () => {
    const response = await create({ title: "  Normal forms  " });
    expect(response.status).toBe(201);
    expect((await response.json()).title).toBe("Normal forms");
  });

  it.each([
    ["longer than 100 characters", "x".repeat(101), "Conversation title must be 100 characters or fewer."],
    ["containing a newline", "two" + String.fromCharCode(10) + "lines", "Conversation title contains characters that aren't allowed."],
    ["containing a bidi override", "abc" + String.fromCharCode(0x202e) + "txt", "Conversation title contains characters that aren't allowed."],
    ["made only of zero-width characters", String.fromCharCode(0x200b, 0x200b), "Conversation title can't be empty."],
  ])("a supplied title %s is refused with 400 and nothing is created", async (_label, title, error) => {
    const response = await create({ title });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(ConversationModel.create).not.toHaveBeenCalled();
  });

  it("another user's workspace is still a 404 before any validation", async () => {
    expect((await create({ title: "x".repeat(500) }, FOREIGN)).status).toBe(404);
    expect(ConversationModel.create).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/workspaces/[id] — backend RAG sessions are ended too (PCA-14)", () => {
  it("ends every conversation's session, only AFTER the Mongo deletion, with the owner's identity", async () => {
    vi.mocked(ConversationModel.find).mockResolvedValue([
      { _id: new Types.ObjectId(), ragSessionId: "rag-1" },
      { _id: new Types.ObjectId(), ragSessionId: "rag-2" },
      { _id: new Types.ObjectId() }, // an old conversation without a session id
    ] as never);

    const response = await remove();

    expect(response.status).toBe(200);
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenCalledWith("rag-1", { sub: OWNER, workspace_id: WS });
    expect(deleteSession).toHaveBeenCalledWith("rag-2", { sub: OWNER, workspace_id: WS });
    const workspaceGone = order.indexOf("workspace");
    expect(order.indexOf("session:rag-1")).toBeGreaterThan(workspaceGone);
    expect(ConversationModel.find).toHaveBeenCalledWith({ workspaceId: WS }, { _id: 1, ragSessionId: 1 });
  });

  it("a failing session delete is best effort: the workspace delete still succeeds and the others are still tried", async () => {
    vi.mocked(ConversationModel.find).mockResolvedValue([
      { _id: new Types.ObjectId(), ragSessionId: "rag-1" },
      { _id: new Types.ObjectId(), ragSessionId: "rag-2" },
    ] as never);
    deleteSession.mockRejectedValueOnce(new Error("redis down"));
    const response = await remove();
    expect(response.status).toBe(200);
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(order).toContain("workspace");
  });

  it("a Team B service without deleteSession (e.g. a test double) changes nothing", async () => {
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn() } as never);
    vi.mocked(ConversationModel.find).mockResolvedValue([{ _id: new Types.ObjectId(), ragSessionId: "rag-1" }] as never);
    expect((await remove()).status).toBe(200);
  });

  it("another user's workspace: 404, nothing deleted, no session touched", async () => {
    const response = await remove(FOREIGN);
    expect(response.status).toBe(404);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });
});
