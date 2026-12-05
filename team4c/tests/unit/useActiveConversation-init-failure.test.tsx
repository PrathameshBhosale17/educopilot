import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

import { useActiveConversation } from "@/hooks/useActiveConversation";
import { useAppStore } from "@/store/appStore";

/**
 * Task 20 (PCA-09) — a failed conversation start is no longer silent: the hook records it in the store
 * (ChatPanel shows it), and "Try again" (retryConversationInit) re-runs the adopt-or-create flow.
 */

const WS = "111111111111111111111111";
const json = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, statusText: "", json: async () => body }) as Response;

beforeEach(() => {
  useAppStore.getState().logout();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useActiveConversation — conversation start failure", () => {
  it("a failed create (500) is recorded for this workspace; Try again re-runs it and success clears it", async () => {
    let createOk = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return createOk ? json({ id: "c-new" }, true, 201) : json({ error: "x" }, false, 500);
      return json({ conversations: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useActiveConversation(WS));
    await waitFor(() => expect(useAppStore.getState().chat.conversationInitFailedFor).toBe(WS));
    expect(result.current).toBeNull();

    createOk = true;
    act(() => useAppStore.getState().retryConversationInit());

    await waitFor(() => expect(result.current).toBe("c-new"));
    expect(useAppStore.getState().chat.conversationInitFailedFor).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toHaveLength(2);
  });

  it("a network failure is recorded too", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") throw new TypeError("Failed to fetch");
      return json({ conversations: [] });
    }));
    renderHook(() => useActiveConversation(WS));
    await waitFor(() => expect(useAppStore.getState().chat.conversationInitFailedFor).toBe(WS));
  });

  it("adopting an existing empty conversation after a failure clears the failure", async () => {
    useAppStore.getState().setConversationInitFailed(WS);
    vi.stubGlobal("fetch", vi.fn(async () => json({ conversations: [{ id: "c-empty", hasMessages: false }] })));
    const { result } = renderHook(() => useActiveConversation(WS));
    await waitFor(() => expect(result.current).toBe("c-empty"));
    expect(useAppStore.getState().chat.conversationInitFailedFor).toBeNull();
  });

  it("no retry happens on its own (only when the student asks)", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? json({ error: "x" }, false, 500) : json({ conversations: [] }));
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useActiveConversation(WS));
    await waitFor(() => expect(useAppStore.getState().chat.conversationInitFailedFor).toBe(WS));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toHaveLength(1);
  });

  it("logout clears the failure state", () => {
    useAppStore.getState().setConversationInitFailed(WS);
    useAppStore.getState().logout();
    expect(useAppStore.getState().chat.conversationInitFailedFor).toBeNull();
    expect(useAppStore.getState().chat.conversationInitAttempt).toBe(0);
  });
});
