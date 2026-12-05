// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

/**
 * Task 17 — the server side of the session-expiry contract that lib/sessionExpiry.ts relies on: EVERY
 * protected application API answers a request without a valid session (expired or revoked JWT -> Auth.js
 * `auth()` returns null) with exactly 401 {"error":"Unauthorized."}, before touching the database or any
 * backend service. If a route ever changes that shape, this test fails instead of the client silently
 * missing an expiry.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
const connectToDatabase = vi.fn();
vi.mock("@/lib/mongodb", () => ({ connectToDatabase }));
const getTeamAService = vi.fn();
const getTeamBService = vi.fn();
vi.mock("@/services/teamA", () => ({ getTeamAService }));
vi.mock("@/services/teamB", () => ({ getTeamBService }));

import { SESSION_UNAUTHORIZED_ERROR } from "@/lib/sessionExpiry";

const ID = "6aff16b961c71cb2e4ff3e0a";
const ctx = (params: Record<string, unknown>) => ({ params: Promise.resolve(params) });
const req = (method: string, path: string, body?: unknown) =>
  new Request(`http://localhost${path}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
  });

type Handler = (request: Request, context: { params: Promise<Record<string, unknown>> }) => Promise<Response>;
const cases: Array<[string, () => Promise<Handler>, string, string, Record<string, unknown>, unknown?]> = [
  ["GET /api/workspaces", async () => (await import("@/app/api/workspaces/route")).GET as unknown as Handler, "GET", "/api/workspaces", {}],
  ["POST /api/workspaces", async () => (await import("@/app/api/workspaces/route")).POST as unknown as Handler, "POST", "/api/workspaces", {}, { name: "x" }],
  ["GET /api/workspaces/[id]", async () => (await import("@/app/api/workspaces/[id]/route")).GET as unknown as Handler, "GET", `/api/workspaces/${ID}`, { id: ID }],
  ["DELETE /api/workspaces/[id]", async () => (await import("@/app/api/workspaces/[id]/route")).DELETE as unknown as Handler, "DELETE", `/api/workspaces/${ID}`, { id: ID }],
  ["GET files", async () => (await import("@/app/api/workspaces/[id]/files/route")).GET as unknown as Handler, "GET", `/api/workspaces/${ID}/files`, { id: ID }],
  ["POST files", async () => (await import("@/app/api/workspaces/[id]/files/route")).POST as unknown as Handler, "POST", `/api/workspaces/${ID}/files`, { id: ID }],
  ["DELETE file", async () => (await import("@/app/api/workspaces/[id]/files/[fileId]/route")).DELETE as unknown as Handler, "DELETE", `/api/workspaces/${ID}/files/${ID}`, { id: ID, fileId: ID }],
  ["POST file retry", async () => (await import("@/app/api/workspaces/[id]/files/[fileId]/retry/route")).POST as unknown as Handler, "POST", `/api/workspaces/${ID}/files/${ID}/retry`, { id: ID, fileId: ID }],
  ["GET conversations", async () => (await import("@/app/api/workspaces/[id]/conversations/route")).GET as unknown as Handler, "GET", `/api/workspaces/${ID}/conversations`, { id: ID }],
  ["POST conversations", async () => (await import("@/app/api/workspaces/[id]/conversations/route")).POST as unknown as Handler, "POST", `/api/workspaces/${ID}/conversations`, { id: ID }, {}],
  ["DELETE conversation", async () => (await import("@/app/api/conversations/[id]/route")).DELETE as unknown as Handler, "DELETE", `/api/conversations/${ID}?workspaceId=${ID}`, { id: ID }],
  ["PATCH conversation (rename)", async () => (await import("@/app/api/conversations/[id]/route")).PATCH as unknown as Handler, "PATCH", `/api/conversations/${ID}?workspaceId=${ID}`, { id: ID }, { title: "x" }],
  ["GET messages (history)", async () => (await import("@/app/api/conversations/[id]/messages/route")).GET as unknown as Handler, "GET", `/api/conversations/${ID}/messages?workspaceId=${ID}`, { id: ID }],
  ["GET scope", async () => (await import("@/app/api/conversations/[id]/scope/route")).GET as unknown as Handler, "GET", `/api/conversations/${ID}/scope`, { id: ID }],
  ["PATCH scope", async () => (await import("@/app/api/conversations/[id]/scope/route")).PATCH as unknown as Handler, "PATCH", `/api/conversations/${ID}/scope`, { id: ID }, { document_ids: null }],
  ["POST chat", async () => (await import("@/app/api/chat/route")).POST as unknown as Handler, "POST", "/api/chat", {}, { messages: [], workspaceId: ID }],
  ["GET local-storage (no capability)", async () => (await import("@/app/api/local-storage/[...path]/route")).GET as unknown as Handler, "GET", `/api/local-storage/${ID}/a.pdf`, { path: [ID, "a.pdf"] }],
];

describe("protected API session contract (Task 17)", () => {
  it.each(cases)("%s -> 401 {error:'Unauthorized.'} without a session, touching nothing", async (_label, load, method, path, params, body) => {
    connectToDatabase.mockClear();
    getTeamAService.mockClear();
    getTeamBService.mockClear();
    const handler = await load();
    const response = await handler(req(method, path, body), ctx(params));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: SESSION_UNAUTHORIZED_ERROR });
    expect(connectToDatabase).not.toHaveBeenCalled();
    expect(getTeamAService).not.toHaveBeenCalled();
    expect(getTeamBService).not.toHaveBeenCalled();
  });
});
