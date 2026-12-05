// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Task 19 — failed / stopped question persistence through the REAL chat route (POST /api/chat), the
 * REAL lib/questionPersistence.ts and the REAL history route (GET /api/conversations/[id]/messages).
 *
 * No database. MessageModel is an in-memory store that evaluates the same filters the code sends
 * (equality, $in, $nin, $exists, $lt, $gt, $or), applies $set/$unset atomically per document, sorts, and
 * enforces the unique (conversationId, clientMessageId) index with MongoDB's duplicate-key error. Every
 * operation yields first, so concurrent requests interleave. Team B is a controllable stream that honours
 * the request's AbortSignal exactly like the real client (it rejects with an AbortError).
 */

type Rec = Record<string, unknown> & { _id: Types.ObjectId; createdAt: Date };
const messages: Rec[] = [];
let clock = 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function matches(rec: Rec, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === "$or") return (cond as Record<string, unknown>[]).some((f) => matches(rec, f));
    const value = rec[key];
    if (cond && typeof cond === "object" && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ("$in" in c) return (c.$in as unknown[]).includes(value);
      if ("$nin" in c) return !(c.$nin as unknown[]).includes(value);
      if ("$exists" in c) return (value !== undefined) === c.$exists;
      if ("$lt" in c) return value instanceof Date && value.getTime() < (c.$lt as Date).getTime();
      if ("$gt" in c) return value instanceof Date && value.getTime() > (c.$gt as Date).getTime();
      return false;
    }
    return value !== undefined && String(value) === String(cond);
  });
}

function query(rows: () => Rec[], single: boolean) {
  let sortSpec: Record<string, 1 | -1> | null = null;
  let limitN: number | null = null;
  const run = () => {
    let out = rows();
    if (sortSpec) {
      const [[field, dir]] = Object.entries(sortSpec);
      out = [...out].sort((a, b) => ((a[field] as Date).getTime() - (b[field] as Date).getTime()) * dir);
    }
    if (limitN !== null) out = out.slice(0, limitN);
    return single ? out[0] ?? null : out;
  };
  const q = {
    sort(spec: Record<string, 1 | -1>) { sortSpec = spec; return q; },
    limit(n: number) { limitN = n; return q; },
    select() { return q; },
    then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
      return tick().then(run).then(resolve, reject);
    },
  };
  return q;
}

function apply(rec: Rec, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) {
  Object.assign(rec, update.$set ?? {});
  for (const key of Object.keys(update.$unset ?? {})) delete rec[key];
}

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/ragSession", () => ({ getOrCreateRagSessionId: vi.fn(async () => "rag-1") }));
vi.mock("@/lib/sourceScope", () => ({ resolveEffectiveDocumentIds: vi.fn(async () => null) }));
vi.mock("@/lib/rateLimit", () => ({ takeRateLimit: vi.fn(() => 0), chatRateLimitPerMinute: vi.fn(() => 1000) }));
vi.mock("@/models/Workspace", () => ({ WorkspaceModel: { findById: vi.fn() } }));
vi.mock("@/models/Conversation", () => ({ ConversationModel: { findById: vi.fn(), findOneAndUpdate: vi.fn(async () => null) } }));
vi.mock("@/models/File", () => ({ FileModel: { find: vi.fn(async () => []) } }));
vi.mock("@/services/teamB", () => ({ getTeamBService: vi.fn() }));
vi.mock("@/models/Message", () => ({
  MessageModel: {
    create: vi.fn(async (doc: Record<string, unknown>) => {
      await tick();
      if (typeof doc.clientMessageId === "string" &&
          messages.some((m) => String(m.conversationId) === String(doc.conversationId) && m.clientMessageId === doc.clientMessageId)) {
        throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      }
      const rec: Rec = { ...doc, _id: new Types.ObjectId(), createdAt: new Date(Date.UTC(2026, 10, 20, 0, 0, clock++)) };
      messages.push(rec);
      return rec;
    }),
    findOne: vi.fn((filter: Record<string, unknown>) => query(() => messages.filter((m) => matches(m, filter)), true)),
    find: vi.fn((filter: Record<string, unknown>) => query(() => messages.filter((m) => matches(m, filter)), false)),
    updateOne: vi.fn(async (filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) => {
      await tick();
      const rec = messages.find((m) => matches(m, filter));
      if (rec) apply(rec, update);
      return { matchedCount: rec ? 1 : 0, modifiedCount: rec ? 1 : 0 };
    }),
  },
}));

import { auth } from "@/lib/auth";
import { WorkspaceModel } from "@/models/Workspace";
import { ConversationModel } from "@/models/Conversation";
import { FileModel } from "@/models/File";
import { MessageModel } from "@/models/Message";
import { getTeamBService } from "@/services/teamB";
import { POST as CHAT } from "@/app/api/chat/route";
import { GET as HISTORY } from "@/app/api/conversations/[id]/messages/route";
import {
  GENERATION_HEARTBEAT_MS,
  GENERATION_LEASE_TTL_MS,
  QUESTION_FAILED_MESSAGE,
} from "@/lib/questionPersistence";
import { TeamBQueryError } from "@/services/teamB/client";

const OWNER = new Types.ObjectId().toString();
const OTHER_USER = new Types.ObjectId().toString();
const WS = new Types.ObjectId().toString();
const CONV = new Types.ObjectId().toString();
const OTHER_CONV = new Types.ObjectId().toString(); // also OWNER's, same workspace
const FILE = new Types.ObjectId().toString();

const questions = () => messages.filter((m) => m.role === "user");
const answers = () => messages.filter((m) => m.role === "assistant");

/** A Team B stream the test drives: push events, end it, or let the request abort it. */
function controllableStream() {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const control = {
    calls: 0,
    queries: [] as string[],
    push(event: unknown) { queue.push(event); wake?.(); },
    end() { ended = true; wake?.(); },
    queryStream: vi.fn((request: { query: string; signal?: AbortSignal }) => {
      control.calls++;
      control.queries.push(request.query);
      return (async function* () {
        for (;;) {
          if (request.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          if (queue.length) { yield queue.shift(); continue; }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
            request.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      })();
    }),
  };
  return control;
}

function body(text: string, id: string, conversationId = CONV) {
  return { workspaceId: WS, conversationId, videoTimestamp: null, messages: [{ id, role: "user", parts: [{ type: "text", text }] }] };
}
function chat(text: string, id: string, options: { signal?: AbortSignal; conversationId?: string } = {}) {
  return CHAT(new Request("http://localhost/api/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body(text, id, options.conversationId)), signal: options.signal,
  }));
}
async function readAll(response: Response) {
  return response.body ? await new Response(response.body).text() : "";
}
async function history(conversationId = CONV) {
  const response = await HISTORY(new Request(`http://localhost/api/conversations/${conversationId}/messages?workspaceId=${WS}`), {
    params: Promise.resolve({ id: conversationId }),
  });
  return { status: response.status, body: await response.json() };
}
const settle = async (n = 30) => { for (let i = 0; i < n; i++) await tick(); };

let stream: ReturnType<typeof controllableStream>;

beforeEach(() => {
  messages.length = 0;
  clock = 0;
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER }, expires: "2099-01-01" } as never);
  vi.mocked(WorkspaceModel.findById).mockImplementation((async (id: string) =>
    String(id) === WS ? { _id: new Types.ObjectId(WS), userId: new Types.ObjectId(OWNER), name: "W" } : null) as never);
  vi.mocked(ConversationModel.findById).mockImplementation((async (id: string) =>
    [CONV, OTHER_CONV].includes(String(id))
      ? { _id: new Types.ObjectId(String(id)), workspaceId: new Types.ObjectId(WS), title: "Chat", ragSessionId: "rag-1", sourceScopeDocumentIds: null }
      : null) as never);
  vi.mocked(FileModel.find).mockResolvedValue([
    { _id: new Types.ObjectId(FILE), originalName: "Lecture.pdf", storageUrl: "/api/local-storage/ws/lecture.pdf" },
  ] as never);
  stream = controllableStream();
  vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: stream.queryStream } as never);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const DONE = (answer: string, cites = true) => ({
  type: "done", answer, session_id: "rag-1", retrieval_metadata: {},
  source_attributions: cites ? [{ document_id: FILE, document_title: "Lecture.pdf", chunk_id: "c1", relevance_score: 0.9, page_number: 4 }] : [],
});

describe("successful generation (unchanged behaviour, exactly once)", () => {
  it("stores exactly one question and one answer (with citations); the question is answered and linked", async () => {
    stream.push({ type: "delta", text: "Normal forms " });
    stream.push({ type: "delta", text: "reduce redundancy." });
    stream.push(DONE("Normal forms reduce redundancy."));
    const response = await chat("What is 3NF?", "chat-a::q1");
    await readAll(response);

    expect(response.status).toBe(200);
    expect(questions()).toHaveLength(1);
    expect(answers()).toHaveLength(1);
    expect(questions()[0]).toMatchObject({ content: "What is 3NF?", clientMessageId: "chat-a::q1", generationState: "answered" });
    expect(questions()[0].generationLeaseExpiresAt).toBeUndefined();
    expect(answers()[0]).toMatchObject({ content: "Normal forms reduce redundancy.", replyTo: questions()[0]._id });
    expect(answers()[0].citations).toEqual([expect.objectContaining({ type: "pdf", pageNumber: 4 })]);
    // Ordering: the question was stored first.
    expect(questions()[0].createdAt.getTime()).toBeLessThan(answers()[0].createdAt.getTime());

    const { body: h } = await history();
    expect(h.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    expect(h.messages[0].generation).toBeUndefined(); // an answered question looks exactly as before
    expect(h.messages[1].citations[0]).toMatchObject({ fileId: FILE, type: "pdf_page", location: 4, disabled: false });
  });
});

describe("failed generation keeps the question", () => {
  it("Team B fails before any answer: question kept as failed with a fixed message; no answer; history shows it", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    const response = await chat("What is paging?", "chat-a::q1");
    expect(response.status).toBe(502);
    expect(questions()).toHaveLength(1);
    expect(answers()).toHaveLength(0);
    expect(questions()[0]).toMatchObject({ generationState: "failed", generationError: QUESTION_FAILED_MESSAGE });

    const { body: h } = await history();
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ role: "user", content: "What is paging?", generation: { state: "failed", error: QUESTION_FAILED_MESSAGE } });
  });

  it("an error AFTER some answer text: failed, and the partial text is NOT stored (only a Stop keeps partial text)", async () => {
    stream.push({ type: "delta", text: "Paging splits memory" });
    stream.push({ type: "error", detail: "Language model service is currently unavailable." });
    await readAll(await chat("What is paging?", "chat-a::q1"));
    expect(questions()[0].generationState).toBe("failed");
    expect(questions()[0].partialAnswer).toBeUndefined();
    expect(answers()).toHaveLength(0);
  });
});

describe("stopped generation keeps the question and only VERIFIED partial text, marked incomplete", () => {
  it("Stop / tab close / connection drop mid-answer (request aborted): stopped + partial text; no answer; never complete", async () => {
    const controller = new AbortController();
    stream.push({ type: "delta", text: "Deadlock needs four " });
    stream.push({ type: "delta", text: "conditions" });
    const response = await chat("What is a deadlock?", "chat-a::q1", { signal: controller.signal });
    const reading = readAll(response).catch(() => "");
    await settle();
    controller.abort();
    await reading;
    await settle();

    expect(questions()[0]).toMatchObject({ generationState: "stopped", partialAnswer: "Deadlock needs four conditions" });
    expect(answers()).toHaveLength(0);
    const { body: h } = await history();
    expect(h.messages).toHaveLength(1); // the partial text is NOT an assistant message
    expect(h.messages[0].generation).toEqual({ state: "stopped", partialAnswer: "Deadlock needs four conditions" });
  });

  it("drafts are never kept as partial text (only verified deltas)", async () => {
    vi.stubEnv("TEAM_B_STREAM_DRAFTS", "true");
    const controller = new AbortController();
    stream.push({ type: "draft", text: "Provisional draft" });
    const response = await chat("Q", "chat-a::q1", { signal: controller.signal });
    const reading = readAll(response).catch(() => "");
    await settle();
    controller.abort();
    await reading;
    await settle();
    expect(questions()[0].generationState).toBe("stopped");
    expect(questions()[0].partialAnswer).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("aborted before any event: stopped, no partial text", async () => {
    const controller = new AbortController();
    controller.abort();
    const response = await chat("Q", "chat-a::q1", { signal: controller.signal });
    expect(response.status).toBe(499);
    expect(questions()[0]).toMatchObject({ generationState: "stopped" });
    expect(questions()[0].partialAnswer).toBeUndefined();
  });
});

describe("retry reuses the stored question (no duplicates)", () => {
  it("retry with the same message id reuses the question AND its original text; one question, one answer", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    await chat("What is a semaphore?", "chat-a::q1");

    stream.push(DONE("A semaphore is a counter.", false));
    const retried = await chat("tampered text", "chat-a::q1"); // even if the client resent different text
    await readAll(retried);

    expect(questions()).toHaveLength(1);
    expect(answers()).toHaveLength(1);
    expect(questions()[0]).toMatchObject({ content: "What is a semaphore?", generationState: "answered" });
    expect(stream.queries.at(-1)).toBe("What is a semaphore?"); // the ORIGINAL question was asked
    const { body: h } = await history();
    expect(h.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
  });

  it("retry after a page refresh (the restored question's database id) reuses it too", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    await chat("Q1", "chat-a::q1");
    const restoredId = (await history()).body.messages[0].id;
    stream.push(DONE("Answer.", false));
    await readAll(await chat("Q1", restoredId));
    expect(questions()).toHaveLength(1);
    expect(answers()).toHaveLength(1);
    expect(questions()[0].generationState).toBe("answered");
  });

  it("two simultaneous retries: only one attempt runs (the other gets 409); still one question, one answer", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    await chat("Q", "chat-a::q1");
    const callsBefore = stream.calls;

    // (The route answers once Team B's first event arrives, so the requests are started first.)
    const p1 = chat("Q", "chat-a::q1");
    const p2 = chat("Q", "chat-a::q1");
    await settle();
    stream.push(DONE("Answer.", false));
    const [r1, r2] = await Promise.all([p1, p2]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(stream.calls - callsBefore).toBe(1);
    await readAll(r1.status === 200 ? r1 : r2);
    expect(questions()).toHaveLength(1);
    expect(answers()).toHaveLength(1);
  });

  it("a double submission of a NEW question (same id, concurrently) stores it once (unique index); the second is refused", async () => {
    const p1 = chat("Fresh", "chat-a::q9");
    const p2 = chat("Fresh", "chat-a::q9");
    await settle();
    stream.push(DONE("Answer.", false));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    await readAll(r1.status === 200 ? r1 : r2);
    expect(questions()).toHaveLength(1);
    expect(stream.calls).toBe(1);
  });

  it("network lost the response but the server finished: the retry REPLAYS the stored answer — no second generation, no new message", async () => {
    stream.push(DONE("Stored answer.", true));
    await readAll(await chat("Q", "chat-a::q1"));
    const callsBefore = stream.calls;

    const replay = await chat("Q", "chat-a::q1");
    const raw = await readAll(replay);

    expect(replay.status).toBe(200);
    expect(stream.calls).toBe(callsBefore); // Team B not asked again
    expect(messages).toHaveLength(2);
    expect(raw).toContain("Stored answer.");
    expect(raw).toContain("data-citations");
    expect(raw).toContain("Lecture.pdf");
  });
});

describe("late results never overwrite a newer attempt", () => {
  it("attempt A presumed dead (lease expired), retry B takes over; A's late answer stores nothing; B's answer is the one kept", async () => {
    // A: pending forever until we push
    const a = controllableStream();
    a.push({ type: "delta", text: "A starts " });
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: a.queryStream } as never);
    const responseA = await chat("Q", "chat-a::q1");
    const readingA = readAll(responseA);
    await settle();
    questions()[0].generationLeaseExpiresAt = new Date(Date.now() - 1000); // A's server lost its heartbeats

    // B: the student's retry
    const b = controllableStream();
    b.push({ type: "delta", text: "B starts " });
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: b.queryStream } as never);
    const responseB = await chat("Q", "chat-a::q1");
    expect(responseB.status).toBe(200);
    const readingB = readAll(responseB);
    await settle();
    const attemptB = questions()[0].generationAttemptId;

    a.push(DONE("Late answer from A.", false)); // A returns late
    await readingA;
    expect(answers()).toHaveLength(0);
    expect(questions()[0]).toMatchObject({ generationState: "generating", generationAttemptId: attemptB });

    b.push(DONE("Answer from B.", false));
    await readingB;
    expect(answers()).toHaveLength(1);
    expect(answers()[0].content).toBe("Answer from B.");
    expect(questions()[0].generationState).toBe("answered");
  });

  it("an old attempt's late FAILURE cannot turn a newer completed answer into failed", async () => {
    const a = controllableStream();
    a.push({ type: "delta", text: "A starts " });
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: a.queryStream } as never);
    const readingA = readAll(await chat("Q", "chat-a::q1"));
    await settle();
    questions()[0].generationLeaseExpiresAt = new Date(Date.now() - 1000);
    const b = controllableStream();
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: b.queryStream } as never);
    b.push(DONE("B answered.", false));
    await readAll(await chat("Q", "chat-a::q1"));
    expect(questions()[0].generationState).toBe("answered");

    a.push({ type: "error", detail: "late failure" });
    await readingA.catch(() => "");
    await settle();
    expect(questions()[0].generationState).toBe("answered");
    expect(answers()).toHaveLength(1);
  });

  it("while an attempt is alive (lease valid), a retry is refused; after its server died (lease expired) the retry proceeds", async () => {
    const a = controllableStream();
    a.push({ type: "delta", text: "A starts " });
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: a.queryStream } as never);
    void readAll(await chat("Q", "chat-a::q1"));
    await settle();
    expect((await chat("Q", "chat-a::q1")).status).toBe(409);
    expect((await history()).body.messages[0].generation).toEqual({ state: "generating" });

    questions()[0].generationLeaseExpiresAt = new Date(Date.now() - 1000); // server died: no more renewals
    expect((await history()).body.messages[0].generation).toEqual({ state: "interrupted" });
    stream.push(DONE("Recovered.", false));
    vi.mocked(getTeamBService).mockReturnValue({ query: vi.fn(), queryStream: stream.queryStream } as never);
    const retry = await chat("Q", "chat-a::q1");
    expect(retry.status).toBe(200);
    await readAll(retry);
    expect(questions()).toHaveLength(1);
    expect(answers()[0].content).toBe("Recovered.");
  });

  it("the lease is renewed while the answer streams, and renewal stops once it is settled", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    stream.push({ type: "delta", text: "Long answer " });
    const reading = readAll(await chat("Q", "chat-a::q1"));
    await settle();
    const first = (questions()[0].generationLeaseExpiresAt as Date).getTime();
    vi.advanceTimersByTime(GENERATION_HEARTBEAT_MS);
    await settle();
    expect((questions()[0].generationLeaseExpiresAt as Date).getTime()).toBeGreaterThan(first);
    vi.advanceTimersByTime(GENERATION_LEASE_TTL_MS * 3); // a long answer keeps its lease
    await settle();
    expect((await history()).body.messages[0].generation).toEqual({ state: "generating" });

    stream.push(DONE("Done.", false));
    await reading;
    const renewals = vi.mocked(MessageModel.updateOne).mock.calls.length;
    vi.advanceTimersByTime(GENERATION_HEARTBEAT_MS * 5);
    await settle();
    expect(vi.mocked(MessageModel.updateOne).mock.calls.length).toBe(renewals);
  });
});

describe("ownership and isolation", () => {
  it("another user's workspace: 404 and nothing is stored", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: OTHER_USER }, expires: "2099-01-01" } as never);
    const response = await chat("Q", "chat-a::q1");
    expect(response.status).toBe(404);
    expect(messages).toHaveLength(0);
    expect(stream.calls).toBe(0);
  });

  it("a question id from ANOTHER conversation is never reused or modified by a request in this one", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    await chat("Question in the other conversation", "chat-b::q1", { conversationId: OTHER_CONV });
    const foreignId = questions()[0]._id.toString();
    stream.push(DONE("Answer.", false));
    await readAll(await chat("Q here", foreignId)); // crafted: reuse a foreign question's database id

    const foreign = messages.find((m) => m._id.toString() === foreignId)!;
    expect(foreign).toMatchObject({ generationState: "failed", content: "Question in the other conversation" });
    const here = messages.filter((m) => String(m.conversationId) === CONV);
    expect(here.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(here[0].content).toBe("Q here");
  });

  it("history of one conversation never contains another conversation's questions", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    await chat("Other", "chat-b::q1", { conversationId: OTHER_CONV });
    expect((await history(CONV)).body.messages).toEqual([]);
  });
});

describe("history presentation", () => {
  it("an 'answered' question whose answer is missing (crash between the two writes) is shown as failed, not answered", async () => {
    messages.push({ _id: new Types.ObjectId(), conversationId: new Types.ObjectId(CONV), role: "user", content: "Q", generationState: "answered", createdAt: new Date() });
    const { body: h } = await history();
    expect(h.messages[0].generation.state).toBe("failed");
  });

  it("pre-Task-19 history (no state fields) is returned exactly as before", async () => {
    messages.push(
      { _id: new Types.ObjectId(), conversationId: new Types.ObjectId(CONV), role: "user", content: "Old Q", createdAt: new Date(1) },
      { _id: new Types.ObjectId(), conversationId: new Types.ObjectId(CONV), role: "assistant", content: "Old A", createdAt: new Date(2) }
    );
    const { body: h } = await history();
    expect(h.messages.map((m: Record<string, unknown>) => Object.keys(m).sort())).toEqual([
      ["content", "createdAt", "id", "role"],
      ["content", "createdAt", "id", "role"],
    ]);
  });

  it("a pre-Task-19 answered question re-sent by id is replayed, not regenerated", async () => {
    const q = { _id: new Types.ObjectId(), conversationId: new Types.ObjectId(CONV), role: "user", content: "Old Q", createdAt: new Date(1) };
    messages.push(q, { _id: new Types.ObjectId(), conversationId: new Types.ObjectId(CONV), role: "assistant", content: "Old A", createdAt: new Date(2) });
    const raw = await readAll(await chat("Old Q", q._id.toString()));
    expect(raw).toContain("Old A");
    expect(stream.calls).toBe(0);
    expect(messages).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------
// Task 19 review regression: a successful answer must never insert the question a second time.
// Counts every MessageModel.create call BY ROLE through the real route, on both Team B paths.
// ---------------------------------------------------------------------------------------------------

describe("regression: exactly one question and one answer per successful request", () => {
  const inserts = (role: string) =>
    vi.mocked(MessageModel.create).mock.calls.filter(([doc]) => (doc as { role: string }).role === role);

  function useNonStreamingTeamB(answer: string) {
    const query = vi.fn(async () => ({ answer, session_id: "rag-1", source_attributions: [], retrieval_metadata: {} }));
    vi.mocked(getTeamBService).mockReturnValue({ query } as never); // no queryStream: the fallback path
    return query;
  }

  it("streaming path: one user insert, one assistant insert, answer linked to the question with replyTo", async () => {
    stream.push({ type: "delta", text: "Answer." });
    stream.push(DONE("Answer.", false));
    await readAll(await chat("Q", "chat-a::q1"));
    expect(inserts("user")).toHaveLength(1);
    expect(inserts("assistant")).toHaveLength(1);
    expect(questions()).toHaveLength(1);
    expect(answers()).toHaveLength(1);
    expect(String(answers()[0].replyTo)).toBe(String(questions()[0]._id));
  });

  it("non-streaming (query()) path: one user insert, one assistant insert, linked with replyTo", async () => {
    useNonStreamingTeamB("Fallback answer.");
    await readAll(await chat("Q", "chat-a::q1"));
    expect(inserts("user")).toHaveLength(1);
    expect(inserts("assistant")).toHaveLength(1);
    expect(answers()[0]).toMatchObject({ content: "Fallback answer.", replyTo: questions()[0]._id });
  });

  it("successful RETRY after a failure: the question is not inserted again; still one question, one linked answer", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(503); })());
    await chat("Q", "chat-a::q1");
    stream.push(DONE("Answer.", false));
    await readAll(await chat("Q", "chat-a::q1"));
    expect(inserts("user")).toHaveLength(1);
    expect(inserts("assistant")).toHaveLength(1);
    expect(String(answers()[0].replyTo)).toBe(String(questions()[0]._id));
  });

  it("DUPLICATE submission (same id twice at once): one question insert succeeds, one answer", async () => {
    const p1 = chat("Q", "chat-a::q1");
    const p2 = chat("Q", "chat-a::q1");
    await settle();
    stream.push(DONE("Answer.", false));
    const [r1, r2] = await Promise.all([p1, p2]);
    await readAll(r1.status === 200 ? r1 : r2);
    expect(questions()).toHaveLength(1); // the losing insert was rejected by the unique index
    expect(answers()).toHaveLength(1);
    expect(String(answers()[0].replyTo)).toBe(String(questions()[0]._id));
  });

  it("REPLAY of an already-completed answer: no insert of any kind, no Team B call", async () => {
    stream.push(DONE("Answer.", false));
    await readAll(await chat("Q", "chat-a::q1"));
    vi.mocked(MessageModel.create).mockClear();
    const callsBefore = stream.calls;
    const raw = await readAll(await chat("Q", "chat-a::q1"));
    expect(raw).toContain("Answer.");
    expect(vi.mocked(MessageModel.create)).not.toHaveBeenCalled();
    expect(stream.calls).toBe(callsBefore);
    expect(messages).toHaveLength(2);
  });

  it.each([
    ["an empty", ""],
    ["a whitespace-only", "   "],
  ])("Task 19 acceptance: %s question is rejected with 400 before any generation; nothing stored", async (_label, text) => {
    const query = useNonStreamingTeamB("Something.");
    const response = await chat(text, "chat-a::q1");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Please enter a question." });
    expect(query).not.toHaveBeenCalled(); // non-streaming path: no Team B call
    expect(stream.calls).toBe(0); // streaming path: no Team B call
    expect(vi.mocked(MessageModel.create)).not.toHaveBeenCalled();
    expect(vi.mocked(MessageModel.updateOne)).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });

  it.each([
    ["an empty", ""],
    ["a whitespace-only", "   "],
  ])("Task 19 acceptance: %s question on the STREAMING path is rejected the same way", async (_label, text) => {
    const response = await chat(text, "chat-a::q2");
    expect(response.status).toBe(400);
    expect(stream.calls).toBe(0);
    expect(messages).toHaveLength(0);
  });

  it("a normal question right after a rejected blank one is still stored exactly once and answered", async () => {
    expect((await chat("   ", "chat-a::blank")).status).toBe(400);
    stream.push(DONE("Answer.", false));
    await readAll(await chat("Real question", "chat-a::real"));
    expect(inserts("user")).toHaveLength(1);
    expect(inserts("assistant")).toHaveLength(1);
    expect(questions()[0]).toMatchObject({ content: "Real question", generationState: "answered" });
  });
});

// ---------------------------------------------------------------------------------------------------
// Task 20 (P3) — chat route: over-length questions (PCA-10), student-facing error text (PCA-20), and
// deletion during an in-flight answer (PCA-13, verified fixed by Task 19's conditional completion).
// ---------------------------------------------------------------------------------------------------

describe("Task 20 — question length (PCA-10)", () => {
  it("a question over 2,000 characters is refused with a clear 400 before it is stored or sent to Team B", async () => {
    const response = await chat("x".repeat(2001), "chat-a::long");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Your question is too long. Please keep it under 2,000 characters." });
    expect(stream.calls).toBe(0);
    expect(messages).toHaveLength(0);
  });

  it("exactly 2,000 characters is accepted; characters are counted like the backend (an emoji counts once)", async () => {
    stream.push(DONE("Answer.", false));
    await readAll(await chat("x".repeat(2000), "chat-a::max"));
    expect(questions()).toHaveLength(1);
    stream.push(DONE("Answer.", false));
    const emoji = String.fromCodePoint(0x1f4d8);
    const ok = await chat(emoji.repeat(2000), "chat-a::emoji"); // 4,000 UTF-16 units, 2,000 characters
    expect(ok.status).toBe(200);
    await readAll(ok);
    expect((await chat(emoji.repeat(2001), "chat-a::emoji2")).status).toBe(400);
  });
});

describe("Task 20 — student-facing backend errors (PCA-20)", () => {
  it.each([
    [401, "The tutor is temporarily unavailable. Please try again in a few minutes."],
    [403, "The tutor is temporarily unavailable. Please try again in a few minutes."],
    [422, "Your question couldn't be processed. Please rephrase it and try again."],
  ])("Team B %i: plain message for the student, same status, detail only in the server log", async (status, text) => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(status); })());
    const response = await chat("Q", "chat-a::q1");
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body).toEqual({ error: text });
    expect(JSON.stringify(body)).not.toMatch(/query service|authentication|authorization|invalid query/i);
    expect(vi.mocked(console.error).mock.calls.flat().join(" ")).toContain(String(status));
    expect(questions()[0].generationState).toBe("failed"); // Task 19 behaviour unchanged
  });

  it("a backend 401 can never look like the session-expiry contract (Task 17) — the student is not signed out", async () => {
    stream.queryStream.mockImplementationOnce(() => (async function* () { throw new TeamBQueryError(401); })());
    const body = await (await chat("Q", "chat-a::q1")).json();
    expect(body.error).not.toBe("Unauthorized.");
  });
});

describe("Task 20 — deletion during an in-flight answer (PCA-13, fixed by Task 19)", () => {
  it("the conversation's messages are deleted while the answer streams: the late answer creates no orphan message", async () => {
    stream.push({ type: "delta", text: "Partial " });
    const reading = readAll(await chat("Q", "chat-a::q1"));
    await settle();
    messages.length = 0; // DELETE /api/conversations/[id] removed every message of the conversation
    stream.push(DONE("Late answer.", false));
    await reading;
    expect(messages).toHaveLength(0); // no orphan assistant (and the question is not recreated)
  });
});

