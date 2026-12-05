import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("next-auth/react", () => ({ signOut: vi.fn() }));

import {
  __resetSessionExpiryForTests,
  clearIntentionalLogout,
  confirmSessionExpired,
  handleSessionExpired,
  installSessionExpiryFetchObserver,
  isProtectedApiRequest,
  isSessionExpiryResponse,
  isSessionRecoveryInProgress,
  markIntentionalLogout,
  onSessionExpired,
  registerQueryClient,
  sessionExpiryDeps,
} from "@/lib/sessionExpiry";
import { useAppStore } from "@/store/appStore";
import {
  __resetComposerDraftStateForTests,
  draftKey,
  flushDraftWrite,
  readDraft,
  scheduleDraftWrite,
} from "@/lib/composerDrafts";

/**
 * Task 17 — lib/sessionExpiry.ts: the 401 contract, the fetch observer, the single recovery flow and
 * its state cleanup. `fetch` is a stub per test; navigation and Auth.js signOut are injected mocks.
 */

const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const WS = "111111111111111111111111";
const CONV = "c00000000000000000000001";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const SESSION_401 = () => json(401, { error: "Unauthorized." });

let navigate: ReturnType<typeof vi.fn>;
let signOutMock: ReturnType<typeof vi.fn>;
let serverFetch: ReturnType<typeof vi.fn>;
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function seedSignedInState() {
  useAppStore.getState().setSession({ userId: USER });
  useAppStore.getState().setWorkspace({ id: WS, name: "DBMS" });
  useAppStore.getState().setActiveConversation(CONV, WS);
  useAppStore.getState().setStreaming(true);
  const key = draftKey({ userId: USER, workspaceId: WS }, CONV)!;
  scheduleDraftWrite(key, "unsent question");
  flushDraftWrite(key);
  return key;
}

beforeEach(() => {
  __resetSessionExpiryForTests();
  __resetComposerDraftStateForTests();
  localStorage.clear();
  useAppStore.getState().logout();
  navigate = vi.fn();
  signOutMock = vi.fn(async () => undefined);
  sessionExpiryDeps.navigate = navigate as unknown as (url: string) => void;
  sessionExpiryDeps.signOut = signOutMock as unknown as typeof sessionExpiryDeps.signOut;
  sessionExpiryDeps.currentPath = () => `/workspace/${WS}`;
  serverFetch = vi.fn(async () => json(200, {}));
  vi.stubGlobal("fetch", serverFetch);
});

afterEach(() => {
  __resetSessionExpiryForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the session-expiry contract", () => {
  it("is exactly 401 + {error:'Unauthorized.'} from a protected same-origin API", () => {
    expect(isSessionExpiryResponse("/api/workspaces", 401, { error: "Unauthorized." })).toBe(true);
    expect(isSessionExpiryResponse(`/api/conversations/x/messages?workspaceId=${WS}`, 401, { error: "Unauthorized." })).toBe(true);
    expect(isSessionExpiryResponse(`${window.location.origin}/api/chat`, 401, { error: "Unauthorized." })).toBe(true);
  });

  it.each([
    ["403", 403, { error: "Unauthorized." }],
    ["404", 404, { error: "Not found." }],
    ["409", 409, { error: "Conflict" }],
    ["429", 429, { error: "Too many requests." }],
    ["500", 500, { error: "Internal" }],
    ["400 validation", 400, { error: "Invalid request." }],
    ["401 from the backend service token (chat)", 401, { error: "Query service authentication failed." }],
    ["401 without the contract body", 401, { error: "Something else" }],
    ["401 with no body", 401, null],
  ])("%s is NOT a session expiry", (_label, status, body) => {
    expect(isSessionExpiryResponse("/api/chat", status, body)).toBe(false);
  });

  it.each([
    ["Auth.js session endpoint", "/api/auth/session"],
    ["Auth.js credentials callback (login)", "/api/auth/callback/credentials"],
    ["signup", "/api/auth/signup"],
    ["health", "/api/health"],
    ["network check", "/api/network-check"],
    ["another origin", "https://evil.example/api/workspaces"],
    ["a page, not an API", "/workspace/abc"],
    ["unparseable", "http://[::1"],
  ])("never intercepts %s", (_label, url) => {
    expect(isProtectedApiRequest(url)).toBe(false);
    expect(isSessionExpiryResponse(url, 401, { error: "Unauthorized." })).toBe(false);
  });
});

describe("recovery flow", () => {
  it("clears session, workspace, active conversation, streaming flag, drafts and the query cache; signs out; redirects once", async () => {
    const key = seedSignedInState();
    const queryClient = new QueryClient();
    queryClient.setQueryData(["conversations", WS], { pages: [{ conversations: [{ id: CONV }] }] });
    registerQueryClient(queryClient);

    expect(await handleSessionExpired()).toBe(true);

    const state = useAppStore.getState();
    expect(state.session).toBeNull();
    expect(state.workspace).toBeNull();
    expect(state.chat.activeConversationId).toBeNull();
    expect(state.chat.activeConversationWorkspaceId).toBeNull();
    expect(state.chat.isStreaming).toBe(false);
    expect(readDraft(key)).toBe("");
    expect(Object.keys(localStorage).filter((k) => k.startsWith("educopilot.composerDraft."))).toEqual([]);
    expect(queryClient.getQueryData(["conversations", WS])).toBeUndefined();
    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(`/login?reason=session-expired&callbackUrl=%2Fworkspace%2F${WS}`);
  });

  it("runs listeners first (e.g. stop streaming); a throwing listener does not block recovery", async () => {
    const order: string[] = [];
    onSessionExpired(() => {
      order.push("listener");
      throw new Error("listener failed");
    });
    onSessionExpired(() => order.push(useAppStore.getState().session ? "before-cleanup" : "after-cleanup"));
    useAppStore.getState().setSession({ userId: USER });
    await handleSessionExpired();
    expect(order).toEqual(["listener", "before-cleanup"]);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("is single-flight: concurrent and later calls do nothing", async () => {
    const results = await Promise.all([handleSessionExpired(), handleSessionExpired(), handleSessionExpired()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await handleSessionExpired()).toBe(false);
    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(isSessionRecoveryInProgress()).toBe(true);
  });

  it("an intentional logout suppresses the flow; if that logout fails, expiry handling applies again", async () => {
    markIntentionalLogout();
    expect(await handleSessionExpired()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    clearIntentionalLogout();
    expect(await handleSessionExpired()).toBe(true);
  });

  it("still redirects when Auth.js signOut fails or hangs", async () => {
    signOutMock.mockRejectedValueOnce(new Error("network"));
    await handleSessionExpired();
    expect(navigate).toHaveBeenCalledTimes(1);

    __resetSessionExpiryForTests();
    vi.useFakeTimers();
    sessionExpiryDeps.signOut = (() => new Promise(() => undefined)) as unknown as typeof sessionExpiryDeps.signOut;
    const pending = handleSessionExpired();
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("an unsafe current path is not used as the callback", async () => {
    sessionExpiryDeps.currentPath = () => "//evil.example/x";
    await handleSessionExpired();
    expect(navigate).toHaveBeenCalledWith("/login?reason=session-expired");
  });

  it("deletes nothing on the server: recovery itself makes no API request (signOut is Auth.js's own endpoint)", async () => {
    seedSignedInState();
    await handleSessionExpired();
    expect(serverFetch).not.toHaveBeenCalled();
  });

  it("clears only composer drafts and app state; unrelated browser storage is kept", async () => {
    seedSignedInState();
    localStorage.setItem("unrelated", "kept");
    await handleSessionExpired();
    expect(localStorage.getItem("unrelated")).toBe("kept");
  });
});

describe("fetch observer", () => {
  it("returns the original response untouched (status, body readable by the caller)", async () => {
    serverFetch.mockResolvedValueOnce(json(200, { ok: 1 }));
    installSessionExpiryFetchObserver();
    const response = await fetch("/api/workspaces");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: 1 });
  });

  it("a protected 401 contract response starts recovery; the caller still receives its 401", async () => {
    serverFetch.mockResolvedValueOnce(SESSION_401());
    installSessionExpiryFetchObserver();
    const response = await fetch(`/api/workspaces/${WS}/conversations`);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized." }); // body not consumed by the observer
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("several simultaneous 401s (sidebar, files, history, chat) cause exactly one recovery", async () => {
    serverFetch.mockImplementation(async () => SESSION_401());
    installSessionExpiryFetchObserver();
    await Promise.all([
      fetch(`/api/workspaces/${WS}/conversations`),
      fetch(`/api/workspaces/${WS}/files`),
      fetch(`/api/conversations/${CONV}/messages?workspaceId=${WS}`),
      fetch("/api/chat", { method: "POST" }),
      fetch(new Request(`${window.location.origin}/api/workspaces`)),
    ]);
    await flush();
    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["403", () => json(403, { error: "Query service authorization failed." })],
    ["404", () => json(404, { error: "Not found." })],
    ["429", () => json(429, { error: "Too many requests." })],
    ["500", () => json(500, { error: "Internal" })],
    ["backend-token 401", () => json(401, { error: "Query service authentication failed." })],
    ["non-JSON 401", () => new Response("<html>401</html>", { status: 401 })],
  ])("%s from a protected API does not start recovery and clears nothing", async (_label, respond) => {
    seedSignedInState();
    serverFetch.mockResolvedValueOnce(respond());
    installSessionExpiryFetchObserver();
    await fetch("/api/chat", { method: "POST" });
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().session).toEqual({ userId: USER });
    expect(readDraft(draftKey({ userId: USER, workspaceId: WS }, CONV)!)).toBe("unsent question");
  });

  it("a login validation failure (Auth.js endpoint 401) is not intercepted", async () => {
    serverFetch.mockResolvedValueOnce(json(401, { error: "Unauthorized." }));
    installSessionExpiryFetchObserver();
    await fetch("/api/auth/callback/credentials", { method: "POST" });
    await flush();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a network failure propagates to the caller unchanged and does not start recovery", async () => {
    seedSignedInState();
    serverFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    installSessionExpiryFetchObserver();
    await expect(fetch("/api/workspaces")).rejects.toThrow("Failed to fetch");
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().session).toEqual({ userId: USER });
  });

  it("during an intentional logout, the 401s it causes are ignored (no second redirect)", async () => {
    serverFetch.mockImplementation(async () => SESSION_401());
    installSessionExpiryFetchObserver();
    markIntentionalLogout();
    await Promise.all([fetch("/api/workspaces"), fetch(`/api/workspaces/${WS}/files`)]);
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(signOutMock).not.toHaveBeenCalled();
  });

  it("install is idempotent and uninstall restores the original fetch", () => {
    const original = window.fetch;
    const uninstall = installSessionExpiryFetchObserver();
    const wrapped = window.fetch;
    expect(wrapped).not.toBe(original);
    installSessionExpiryFetchObserver();
    expect(window.fetch).toBe(wrapped);
    uninstall();
    expect(window.fetch).toBe(original);
  });
});

describe("confirmSessionExpired (Auth.js reported 'unauthenticated')", () => {
  it("offline / network failure: not an expiry, nothing cleared", async () => {
    seedSignedInState();
    serverFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await confirmSessionExpired()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().session).toEqual({ userId: USER });
  });

  it.each([
    ["200 (still signed in)", () => json(200, [])],
    ["500", () => json(500, { error: "x" })],
    ["403", () => json(403, { error: "x" })],
  ])("%s: not an expiry", async (_label, respond) => {
    serverFetch.mockResolvedValueOnce(respond());
    expect(await confirmSessionExpired()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("the protected probe answers the session contract: recovery runs", async () => {
    serverFetch.mockResolvedValueOnce(SESSION_401());
    expect(await confirmSessionExpired()).toBe(true);
    expect(serverFetch).toHaveBeenCalledWith("/api/workspaces", { cache: "no-store" });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("makes no probe during an intentional logout", async () => {
    markIntentionalLogout();
    expect(await confirmSessionExpired()).toBe(false);
    expect(serverFetch).not.toHaveBeenCalled();
  });
});
