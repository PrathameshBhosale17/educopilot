// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Task 14 — PATCH /api/conversations/[id]?workspaceId=... (rename).
 *
 * The real route, the real `assertConversationOwnership`/`assertOwnership` chain and the real title
 * validation run. No database is opened: Workspace/Conversation/Message/File models are an in-memory
 * store, so the same store can then be read back through the REAL list route
 * (GET /api/workspaces/[id]/conversations, what the sidebar loads after a refresh) and the REAL history
 * route (GET /api/conversations/[id]/messages, what restores a conversation) to prove persistence and
 * that messages/citations are untouched.
 */

interface ConvDoc {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  title: string;
  titleSetManually?: boolean;
  ragSessionId?: string;
  sourceScopeDocumentIds?: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}

const workspaces = new Map<string, { _id: Types.ObjectId; userId: Types.ObjectId; name: string }>();
const conversations: ConvDoc[] = [];
const messages: Array<Record<string, unknown>> = [];
const files: Array<Record<string, unknown>> = [];

function chain<T>(rows: T[]) {
  return {
    sort: () => chain(rows),
    limit: (n: number) => Promise.resolve(rows.slice(0, n)),
    then: (resolve: (value: T[]) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
  };
}

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/Workspace", () => ({
  WorkspaceModel: { findById: vi.fn(async (id: string) => workspaces.get(String(id)) ?? null) },
}));
vi.mock("@/models/Conversation", () => ({
  ConversationModel: {
    findById: vi.fn(async (id: string) => conversations.find((c) => String(c._id) === String(id)) ?? null),
    findOneAndUpdate: vi.fn(),
    findByIdAndDelete: vi.fn(),
    find: vi.fn((query: { workspaceId: string }) =>
      chain(
        conversations
          .filter((c) => String(c.workspaceId) === String(query.workspaceId))
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      )
    ),
  },
}));
vi.mock("@/models/Message", () => ({
  MessageModel: {
    find: vi.fn((query: { conversationId: string }) =>
      chain(messages.filter((m) => String(m.conversationId) === String(query.conversationId)))
    ),
    distinct: vi.fn(async () => [...new Set(messages.map((m) => String(m.conversationId)))]),
    deleteMany: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/models/File", () => ({
  FileModel: { find: vi.fn(async (query: { workspaceId: string }) => files.filter((f) => String(f.workspaceId) === String(query.workspaceId))) },
}));
vi.mock("@/services/teamB", () => ({ getTeamBService: vi.fn() }));

import { auth } from "@/lib/auth";
import { ConversationModel } from "@/models/Conversation";
import { MessageModel } from "@/models/Message";
import { PATCH } from "@/app/api/conversations/[id]/route";
import { GET as LIST } from "@/app/api/workspaces/[id]/conversations/route";
import { GET as HISTORY } from "@/app/api/conversations/[id]/messages/route";
import { MAX_CONVERSATION_TITLE_LENGTH } from "@/lib/validation";

const OWNER = new Types.ObjectId().toString();
const INTRUDER = new Types.ObjectId().toString();
const WS = new Types.ObjectId().toString();
const WS_OTHER_OWNED = new Types.ObjectId().toString();
const WS_INTRUDER = new Types.ObjectId().toString();

const CREATED = new Date("2026-11-01T10:00:00.000Z");
const UPDATED = new Date("2026-11-02T10:00:00.000Z");

let conv: ConvDoc;
let otherWorkspaceConv: ConvDoc;
let intruderConv: ConvDoc;
const fileId = new Types.ObjectId();

/** Applies a findOneAndUpdate the way MongoDB would (filter match, $set, optional timestamps). */
function realisticFindOneAndUpdate() {
  return async (
    filter: { _id: string; workspaceId: string },
    update: { $set: Record<string, unknown> },
    options: { timestamps?: boolean }
  ) => {
    const doc = conversations.find((c) => String(c._id) === String(filter._id) && String(c.workspaceId) === String(filter.workspaceId));
    if (!doc) return null;
    Object.assign(doc, update.$set);
    if (options?.timestamps !== false) doc.updatedAt = new Date();
    return doc;
  };
}

function seed(workspaceId: string, title: string, extra: Partial<ConvDoc> = {}): ConvDoc {
  const doc: ConvDoc = {
    _id: new Types.ObjectId(),
    workspaceId: new Types.ObjectId(workspaceId),
    title,
    ragSessionId: `rag-${crypto.randomUUID()}`,
    sourceScopeDocumentIds: null,
    createdAt: CREATED,
    updatedAt: UPDATED,
    ...extra,
  };
  conversations.push(doc);
  return doc;
}

function patch(conversationId: string, body: unknown, workspaceId: string | null = WS, raw = false) {
  const url = workspaceId === null
    ? `http://localhost/api/conversations/${conversationId}`
    : `http://localhost/api/conversations/${conversationId}?workspaceId=${workspaceId}`;
  return PATCH(
    new Request(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: raw ? (body as string) : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: conversationId }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  workspaces.clear();
  conversations.length = 0;
  messages.length = 0;
  files.length = 0;
  workspaces.set(WS, { _id: new Types.ObjectId(WS), userId: new Types.ObjectId(OWNER), name: "DBMS" });
  workspaces.set(WS_OTHER_OWNED, { _id: new Types.ObjectId(WS_OTHER_OWNED), userId: new Types.ObjectId(OWNER), name: "OS" });
  workspaces.set(WS_INTRUDER, { _id: new Types.ObjectId(WS_INTRUDER), userId: new Types.ObjectId(INTRUDER), name: "X" });
  conv = seed(WS, "What is normalization?", { sourceScopeDocumentIds: [fileId.toString()] });
  otherWorkspaceConv = seed(WS_OTHER_OWNED, "Paging");
  intruderConv = seed(WS_INTRUDER, "Someone else's chat");
  files.push({ _id: fileId, workspaceId: new Types.ObjectId(WS), originalName: "Notes.pdf", storageUrl: "/api/local-storage/ws/notes.pdf" });
  messages.push(
    { _id: new Types.ObjectId(), conversationId: conv._id, role: "user", content: "What is normalization?", createdAt: CREATED },
    {
      _id: new Types.ObjectId(), conversationId: conv._id, role: "assistant", content: "Normalization reduces redundancy [1].",
      createdAt: CREATED, citations: [{ fileId: fileId.toString(), type: "pdf", pageNumber: 4 }],
    }
  );
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER }, expires: "2099-01-01" } as never);
  vi.mocked(ConversationModel.findOneAndUpdate).mockImplementation(realisticFindOneAndUpdate() as never);
});

describe("PATCH /api/conversations/[id] — successful rename", () => {
  it("renames (trimmed), returns the new title, and writes ONLY title + the manual flag, without touching updatedAt", async () => {
    const response = await patch(conv._id.toString(), { title: "   Normal forms revision  " });
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({
      id: conv._id.toString(),
      title: "Normal forms revision",
      createdAt: CREATED.toISOString(),
      updatedAt: UPDATED.toISOString(),
    });
    const [filter, update, options] = vi.mocked(ConversationModel.findOneAndUpdate).mock.calls[0];
    expect(filter).toEqual({ _id: conv._id.toString(), workspaceId: WS });
    expect(update).toEqual({ $set: { title: "Normal forms revision", titleSetManually: true } });
    expect(options).toMatchObject({ timestamps: false, returnDocument: "after" });
  });

  it("preserves the conversation id, ragSessionId, source scope and timestamps", async () => {
    const before = { id: conv._id.toString(), rag: conv.ragSessionId, scope: [...(conv.sourceScopeDocumentIds ?? [])] };
    await patch(conv._id.toString(), { title: "Renamed" });

    const after = conversations.find((c) => String(c._id) === before.id)!;
    expect(after.ragSessionId).toBe(before.rag);
    expect(after.sourceScopeDocumentIds).toEqual(before.scope);
    expect(after.createdAt).toEqual(CREATED);
    expect(after.updatedAt).toEqual(UPDATED);
    expect(after.titleSetManually).toBe(true);
    expect(conversations).toHaveLength(3);
  });

  it("never touches messages: no Message write of any kind", async () => {
    await patch(conv._id.toString(), { title: "Renamed" });
    expect(MessageModel.create).not.toHaveBeenCalled();
    expect(MessageModel.deleteMany).not.toHaveBeenCalled();
  });

  it("accepts a title of exactly the maximum length and unicode/emoji counted as single characters", async () => {
    const max = "a".repeat(MAX_CONVERSATION_TITLE_LENGTH);
    expect((await patch(conv._id.toString(), { title: max })).status).toBe(200);
    const emoji = "📘".repeat(MAX_CONVERSATION_TITLE_LENGTH); // 100 code points, 200 UTF-16 units
    expect((await patch(conv._id.toString(), { title: emoji })).status).toBe(200);
    expect(conversations[0].title).toBe(emoji);
  });

  it("accepts legitimate titles that use joiners and combining marks (emoji sequences, accented letters)", async () => {
    const titles = ["\uD83D\uDC69\u200D\uD83D\uDCBB coding notes", "e\u0301cole maternelle", "Kapitel \u00BD"];
    for (const title of titles) {
      const response = await patch(conv._id.toString(), { title });
      expect(response.status).toBe(200);
      expect((await response.json()).title).toBe(title);
    }
  });

  it("an owner may rename to the literal default text 'New conversation' (it is then manual, see chat-api tests)", async () => {
    const response = await patch(conv._id.toString(), { title: "New conversation" });
    expect(response.status).toBe(200);
    expect(conv).toMatchObject({ title: "New conversation", titleSetManually: true });
  });
});

describe("PATCH /api/conversations/[id] — persistence after refresh and history restoration", () => {
  it("the sidebar list (fresh GET, as after a page refresh) shows the new title, in the same position", async () => {
    await patch(conv._id.toString(), { title: "Normal forms revision" });

    const list = await LIST(new Request(`http://localhost/api/workspaces/${WS}/conversations`), {
      params: Promise.resolve({ id: WS }),
    });
    const data = await list.json();

    expect(list.status).toBe(200);
    expect(data.conversations).toHaveLength(1);
    expect(data.conversations[0]).toMatchObject({
      id: conv._id.toString(),
      title: "Normal forms revision",
      updatedAt: UPDATED.toISOString(),
      hasMessages: true,
    });
  });

  it("history restoration returns the same messages and citations as before the rename", async () => {
    const historyUrl = `http://localhost/api/conversations/${conv._id}/messages?workspaceId=${WS}`;
    const historyParams = { params: Promise.resolve({ id: conv._id.toString() }) };
    const before = await (await HISTORY(new Request(historyUrl), historyParams)).json();

    await patch(conv._id.toString(), { title: "Normal forms revision" });
    const after = await (await HISTORY(new Request(historyUrl), { params: Promise.resolve({ id: conv._id.toString() }) })).json();

    expect(after).toEqual(before);
    expect(after.messages).toHaveLength(2);
    expect(after.messages[1].citations).toHaveLength(1);
    expect(after.messages[1].citations[0]).toMatchObject({ fileId: fileId.toString(), type: "pdf_page", location: 4, disabled: false });
  });
});

describe("PATCH /api/conversations/[id] — validation", () => {
  it.each([
    ["empty string", { title: "" }, "Conversation title can't be empty."],
    ["whitespace only", { title: "   \t  " }, "Conversation title can't be empty."],
    ["too long (max + 1)", { title: "a".repeat(MAX_CONVERSATION_TITLE_LENGTH + 1) }, `Conversation title must be ${MAX_CONVERSATION_TITLE_LENGTH} characters or fewer.`],
    ["a number", { title: 42 }, "Conversation title is required."],
    ["null", { title: null }, "Conversation title is required."],
    ["an object (operator injection)", { title: { $ne: null } }, "Conversation title is required."],
    ["an array", { title: ["a"] }, "Conversation title is required."],
    ["missing title", {}, "Conversation title is required."],
    ["a newline inside", { title: "line one\nline two" }, "Conversation title contains characters that aren't allowed."],
    ["a control character", { title: "bad\u0007bell" }, "Conversation title contains characters that aren't allowed."],
    ["a bidi override", { title: "abc\u202Etxt.exe" }, "Conversation title contains characters that aren't allowed."],
    // Task 14 acceptance review: invisible-only titles, line/paragraph separators, unpaired surrogates.
    ["zero-width space only", { title: "\u200B" }, "Conversation title can't be empty."],
    ["word joiner + zero-width joiner only", { title: " \u2060\u200D " }, "Conversation title can't be empty."],
    ["soft hyphen only", { title: "\u00AD" }, "Conversation title can't be empty."],
    ["a lone combining mark", { title: "\u0301" }, "Conversation title can't be empty."],
    ["a line separator inside", { title: "line one\u2028line two" }, "Conversation title contains characters that aren't allowed."],
    ["a paragraph separator inside", { title: "a\u2029b" }, "Conversation title contains characters that aren't allowed."],
    ["an unpaired high surrogate", { title: "ok\uD800" }, "Conversation title contains characters that aren't allowed."],
    ["an unpaired low surrogate", { title: "\uDC00ok" }, "Conversation title contains characters that aren't allowed."],
  ])("rejects %s with 400 and a clear message, without touching the database", async (_label, body, message) => {
    const response = await patch(conv._id.toString(), body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: message });
    expect(ConversationModel.findById).not.toHaveBeenCalled();
    expect(ConversationModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(conv.title).toBe("What is normalization?");
  });

  it.each([
    ["extra protected field (workspaceId)", { title: "x", workspaceId: WS_INTRUDER }],
    ["extra protected field (ragSessionId)", { title: "x", ragSessionId: "attacker" }],
    ["extra field (titleSetManually)", { title: "x", titleSetManually: false }],
    ["extra field (updatedAt)", { title: "x", updatedAt: "2000-01-01" }],
    ["a JSON array body", [{ title: "x" }]],
    ["a JSON string body", "x"],
    ["JSON null", null],
  ])("rejects %s as 'Invalid request.' (no mass assignment)", async (_label, body) => {
    const response = await patch(conv._id.toString(), body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request." });
    expect(ConversationModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("rejects a malformed JSON body as 'Invalid request.'", async () => {
    const response = await patch(conv._id.toString(), "{not json", WS, true);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request." });
  });

  it("requires workspaceId, matching DELETE", async () => {
    const response = await patch(conv._id.toString(), { title: "x" }, null);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "workspaceId is required." });
  });
});

describe("PATCH /api/conversations/[id] — ownership and workspace isolation", () => {
  it("401 when unauthenticated, and nothing is read or written", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    const response = await patch(conv._id.toString(), { title: "x" });
    expect(response.status).toBe(401);
    expect(ConversationModel.findById).not.toHaveBeenCalled();
    expect(ConversationModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("another user's conversation (in their own workspace) answers the same 404 'Not found.' and is not modified", async () => {
    const response = await patch(intruderConv._id.toString(), { title: "pwned" }, WS_INTRUDER);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found." });
    expect(intruderConv.title).toBe("Someone else's chat");
    expect(ConversationModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("another user's conversation addressed through the attacker's OWN workspace also answers 404", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: INTRUDER }, expires: "2099-01-01" } as never);
    const response = await patch(conv._id.toString(), { title: "pwned" }, WS_INTRUDER);
    expect(response.status).toBe(404);
    expect(conv.title).toBe("What is normalization?");
    expect(ConversationModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("workspace isolation: the owner's conversation from workspace B cannot be renamed through workspace A", async () => {
    const response = await patch(otherWorkspaceConv._id.toString(), { title: "moved?" }, WS);
    expect(response.status).toBe(404);
    expect(otherWorkspaceConv.title).toBe("Paging");
    expect(String(otherWorkspaceConv.workspaceId)).toBe(WS_OTHER_OWNED);
  });

  it.each([
    ["nonexistent (valid ObjectId)", new Types.ObjectId().toString()],
    ["malformed id", "not-an-object-id"],
  ])("%s answers 404 'Not found.'", async (_label, id) => {
    const response = await patch(id, { title: "x" });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found." });
  });

  it("a nonexistent / foreign workspaceId answers 404", async () => {
    expect((await patch(conv._id.toString(), { title: "x" }, new Types.ObjectId().toString())).status).toBe(404);
    expect((await patch(conv._id.toString(), { title: "x" }, "garbage")).status).toBe(404);
  });

  it("a conversation deleted between the ownership check and the write answers 404 (no upsert)", async () => {
    vi.mocked(ConversationModel.findOneAndUpdate).mockResolvedValueOnce(null as never);
    const response = await patch(conv._id.toString(), { title: "x" });
    expect(response.status).toBe(404);
    expect(conversations).toHaveLength(3);
  });
});

describe("PATCH /api/conversations/[id] — database failure", () => {
  it("answers 500 with a fixed message, never the driver's error text, and leaves the title unchanged", async () => {
    vi.mocked(ConversationModel.findOneAndUpdate).mockRejectedValueOnce(
      Object.assign(new Error("connection 3 to cluster0.secret-host.mongodb.net:27017 closed; conversations.title"), { name: "MongoNetworkError" })
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const response = await patch(conv._id.toString(), { title: "Renamed" });
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Couldn't rename this conversation. Please try again." });
    expect(text).not.toMatch(/mongodb|cluster0|secret-host|conversations\.title/);
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/secret-host/);
    expect(conv.title).toBe("What is normalization?");
    warn.mockRestore();
  });
});
