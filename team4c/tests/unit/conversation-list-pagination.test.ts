// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";

/**
 * Task 16 — the REAL list route (GET /api/workspaces/[id]/conversations), paged end to end with its own
 * nextCursor until the end, over an in-memory store that evaluates the route's query the way MongoDB
 * does: `{workspaceId, $or: [{updatedAt: {$lt}}, {updatedAt: =, _id: {$lt}}]}`, sorted
 * `{updatedAt: -1, _id: -1}`, `.limit(n)`. Proves stable order, no duplicates and no skips, including
 * when many conversations share the exact same updatedAt. No database is opened.
 */

interface Conv { _id: Types.ObjectId; workspaceId: Types.ObjectId; title: string; createdAt: Date; updatedAt: Date }
const store: Conv[] = [];
const OWNER = new Types.ObjectId().toString();
const WS = new Types.ObjectId().toString();
const WS_OTHER = new Types.ObjectId().toString();

function compareDesc(a: Conv, b: Conv): number {
  const byTime = b.updatedAt.getTime() - a.updatedAt.getTime();
  if (byTime !== 0) return byTime;
  return b._id.toHexString() < a._id.toHexString() ? -1 : b._id.toHexString() > a._id.toHexString() ? 1 : 0;
}

type Clause = { updatedAt?: Date | { $lt: Date }; _id?: { $lt: Types.ObjectId } };
function matchesClause(doc: Conv, clause: Clause): boolean {
  const u = clause.updatedAt;
  if (u instanceof Date) {
    if (doc.updatedAt.getTime() !== u.getTime()) return false;
  } else if (u && doc.updatedAt.getTime() >= u.$lt.getTime()) {
    return false;
  }
  if (clause._id && !(doc._id.toHexString() < clause._id.$lt.toHexString())) return false;
  return true;
}

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/mongodb", () => ({ connectToDatabase: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/Workspace", () => ({
  WorkspaceModel: {
    findById: vi.fn(async (id: string) =>
      [WS, WS_OTHER].includes(String(id)) ? { _id: new Types.ObjectId(id), userId: new Types.ObjectId(OWNER), name: "W" } : null
    ),
  },
}));
vi.mock("@/models/Conversation", () => ({
  ConversationModel: {
    find: vi.fn((query: { workspaceId: string; $or?: Clause[] }) => {
      const rows = store
        .filter((d) => String(d.workspaceId) === String(query.workspaceId))
        .filter((d) => !query.$or || query.$or.some((clause) => matchesClause(d, clause)))
        .sort(compareDesc);
      return { sort: () => ({ limit: async (n: number) => rows.slice(0, n) }) };
    }),
  },
}));
vi.mock("@/models/Message", () => ({ MessageModel: { distinct: vi.fn(async () => []) } }));

import { auth } from "@/lib/auth";
import { ConversationModel } from "@/models/Conversation";
import { GET } from "@/app/api/workspaces/[id]/conversations/route";

async function page(workspaceId: string, cursor: string | null) {
  const url = `http://localhost/api/workspaces/${workspaceId}/conversations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;
  const response = await GET(new Request(url), { params: Promise.resolve({ id: workspaceId }) });
  expect(response.status).toBe(200);
  return (await response.json()) as { conversations: Array<{ id: string; title: string; updatedAt: string }>; nextCursor: string | null };
}

async function allPages(workspaceId: string) {
  const pages = [];
  let cursor: string | null = null;
  do {
    const p = await page(workspaceId, cursor);
    pages.push(p);
    cursor = p.nextCursor;
  } while (cursor && pages.length < 50);
  return pages;
}

function seed(workspaceId: string, count: number, timeFor: (i: number) => Date) {
  for (let i = 0; i < count; i++) {
    const t = timeFor(i);
    store.push({ _id: new Types.ObjectId(), workspaceId: new Types.ObjectId(workspaceId), title: `${workspaceId.slice(-4)}-${i}`, createdAt: t, updatedAt: t });
  }
}

beforeEach(() => {
  store.length = 0;
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER }, expires: "2099-01-01" } as never);
});

describe("conversation list pagination (real route)", () => {
  it("first page is the existing default of 30, newest first, with a nextCursor when more exist", async () => {
    seed(WS, 75, (i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
    const first = await page(WS, null);
    expect(first.conversations).toHaveLength(30);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.conversations[0].title).toBe(`${WS.slice(-4)}-74`);
  });

  it("75 conversations: 30 + 30 + 15, every conversation exactly once, in the same order as one full sort", async () => {
    seed(WS, 75, (i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
    const pages = await allPages(WS);
    expect(pages.map((p) => p.conversations.length)).toEqual([30, 30, 15]);
    expect(pages.at(-1)!.nextCursor).toBeNull();
    const ids = pages.flatMap((p) => p.conversations.map((c) => c.id));
    expect(new Set(ids).size).toBe(75);
    expect(ids).toEqual([...store].sort(compareDesc).map((d) => d._id.toString()));
  });

  it("identical timestamps (all 70 share one updatedAt, page boundaries fall inside the tie): no duplicates, no skips", async () => {
    const same = new Date("2026-03-01T12:00:00.000Z");
    seed(WS, 70, () => same);
    const pages = await allPages(WS);
    const ids = pages.flatMap((p) => p.conversations.map((c) => c.id));
    expect(ids).toHaveLength(70);
    expect(new Set(ids).size).toBe(70);
    expect(ids).toEqual([...store].sort(compareDesc).map((d) => d._id.toString())); // _id desc tie-break
  });

  it("mixed ties across boundaries (groups of 7 sharing a timestamp)", async () => {
    seed(WS, 64, (i) => new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 7))));
    const ids = (await allPages(WS)).flatMap((p) => p.conversations.map((c) => c.id));
    expect(ids).toEqual([...store].sort(compareDesc).map((d) => d._id.toString()));
  });

  it("exactly 30: one page, no Load more (nextCursor null)", async () => {
    seed(WS, 30, (i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
    const first = await page(WS, null);
    expect(first.conversations).toHaveLength(30);
    expect(first.nextCursor).toBeNull();
  });

  it("every page is scoped to the requested workspace (another workspace's conversations never appear)", async () => {
    seed(WS, 40, (i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
    seed(WS_OTHER, 40, (i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
    const ids = (await allPages(WS)).flatMap((p) => p.conversations.map((c) => c.id));
    const wsIds = new Set(store.filter((d) => String(d.workspaceId) === WS).map((d) => d._id.toString()));
    expect(ids).toHaveLength(40);
    expect(ids.every((id) => wsIds.has(id))).toBe(true);
    for (const [query] of vi.mocked(ConversationModel.find).mock.calls) {
      expect((query as unknown as { workspaceId: string }).workspaceId).toBe(WS);
    }
  });

  it("a cursor cannot be used to read another user's workspace (ownership is checked first)", async () => {
    seed(WS, 35, (i) => new Date(Date.UTC(2026, 0, 1, 0, i)));
    const { nextCursor } = await page(WS, null);
    vi.mocked(auth).mockResolvedValue({ user: { id: new Types.ObjectId().toString() }, expires: "2099-01-01" } as never);
    const response = await GET(
      new Request(`http://localhost/api/workspaces/${WS}/conversations?cursor=${encodeURIComponent(nextCursor!)}`),
      { params: Promise.resolve({ id: WS }) }
    );
    expect(response.status).toBe(404);
  });
});
