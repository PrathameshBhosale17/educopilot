import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import type { UIMessage } from "ai";

/**
 * Restoration-race fix — history readiness.
 *
 * ROOT CAUSE this guards: useChatStream seeds a conversation's saved history
 * with `setMessages(initialMessages)`, which REPLACES the chat's message
 * list. Sending was allowed as soon as a conversationId existed, so a
 * message sent while the history request was still pending was erased from
 * the list when the history arrived (it stayed saved server-side and the
 * answer was appended after the restored history). Sending, and offline
 * replay into the current chat, now wait until the active conversation's
 * history has been seeded.
 *
 * useChat is mocked (as in the other useChatStream tests). Its status is
 * "streaming" only for chat ids listed in `streamingIds`, so the watchdog
 * can be exercised.
 */

type ChatOptions = {
  id: string;
  generateId: () => string;
  onData: (part: { type: string; id?: string; data: unknown }) => void;
  onFinish: (arg: unknown) => void;
};

let latestOptions: ChatOptions | null = null;
const streamingIds = new Set<string>();
const sendMessageMock = vi.fn();
const setMessagesMock = vi.fn();
const invalidateQueriesMock = vi.fn();

vi.mock("@ai-sdk/react", () => ({
  useChat: (options: ChatOptions) => {
    latestOptions = options;
    return {
      messages: [],
      sendMessage: sendMessageMock,
      status: streamingIds.has(options.id) ? "streaming" : "ready",
      error: undefined,
      regenerate: vi.fn(),
      clearError: vi.fn(),
      setMessages: setMessagesMock,
    };
  },
}));

vi.mock("ai", () => ({
  DefaultChatTransport: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: invalidateQueriesMock }),
}));

import { useChatStream, type ChatHistoryStatus } from "@/hooks/useChatStream";
import { useAppStore } from "@/store/appStore";
import { __resetOfflineQueueFlushGuardForTests } from "@/components/chat/OfflineQueue";

type Props = {
  conversationId: string | null;
  initialMessages: UIMessage[] | undefined;
  status?: ChatHistoryStatus;
};

function renderChat(initialProps: Props) {
  return renderHook(
    ({ conversationId, initialMessages, status }: Props) =>
      useChatStream("ws-1", conversationId, initialMessages, status),
    { initialProps }
  );
}

function message(id: string, role: "user" | "assistant", text: string): UIMessage {
  return { id, role, parts: [{ type: "text", text }] } as UIMessage;
}

beforeEach(() => {
  vi.clearAllMocks();
  latestOptions = null;
  streamingIds.clear();
  useAppStore.getState().clearOfflineQueue();
  useAppStore.getState().clearMessages();
  useAppStore.getState().setActiveMedia(null);
  __resetOfflineQueueFlushGuardForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useChatStream — sending waits for history restoration", () => {
  it("refuses to send while the active conversation's history is still loading", () => {
    const { result } = renderChat({ conversationId: "conv-1", initialMessages: undefined });

    expect(result.current.historyReady).toBe(false);
    act(() => result.current.submitMessage("Sent too early"));

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(setMessagesMock).not.toHaveBeenCalled();
  });

  it("sends immediately once the history has been seeded, and the seed is never applied again afterwards", () => {
    const restored = [message("m1", "user", "Earlier question"), message("m2", "assistant", "Earlier answer")];
    const { result, rerender } = renderChat({ conversationId: "conv-1", initialMessages: undefined });

    rerender({ conversationId: "conv-1", initialMessages: restored });
    expect(setMessagesMock).toHaveBeenCalledExactlyOnceWith(restored);
    expect(result.current.historyReady).toBe(true);

    act(() => result.current.submitMessage("Right after restore"));
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: "Right after restore" });

    // A later history update (e.g. a background refetch) must not replace
    // the list now that the user has sent a message.
    rerender({ conversationId: "conv-1", initialMessages: [...restored, message("m3", "user", "x")] });
    expect(setMessagesMock).toHaveBeenCalledTimes(1);
  });

  it("is not ready while no conversation is active", () => {
    const { result } = renderChat({ conversationId: null, initialMessages: undefined });

    expect(result.current.historyReady).toBe(false);
    act(() => result.current.submitMessage("No conversation"));
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("a failed history request seeds an empty history so sending is not blocked permanently", () => {
    const { result, rerender } = renderChat({ conversationId: "conv-1", initialMessages: undefined });
    expect(result.current.historyReady).toBe(false);

    rerender({ conversationId: "conv-1", initialMessages: undefined, status: { historyFailed: true } });

    expect(setMessagesMock).toHaveBeenCalledExactlyOnceWith([]);
    expect(result.current.historyReady).toBe(true);
    act(() => result.current.submitMessage("Despite the failure"));
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: "Despite the failure" });
  });

  it("a failed refetch with cached history available seeds that cached history", () => {
    const cached = [message("m1", "user", "Cached")];
    const { result } = renderChat({ conversationId: "conv-1", initialMessages: cached, status: { historyFailed: true } });

    expect(setMessagesMock).toHaveBeenCalledExactlyOnceWith(cached);
    expect(result.current.historyReady).toBe(true);
  });

  it("switching conversations resets readiness until the new conversation's history is seeded", () => {
    const historyA = [message("a1", "user", "In A")];
    const historyB = [message("b1", "user", "In B")];
    const { result, rerender } = renderChat({ conversationId: "conv-A", initialMessages: historyA });
    expect(result.current.historyReady).toBe(true);

    rerender({ conversationId: "conv-B", initialMessages: undefined });
    expect(result.current.historyReady).toBe(false);
    act(() => result.current.submitMessage("Too early for B"));
    expect(sendMessageMock).not.toHaveBeenCalled();

    rerender({ conversationId: "conv-B", initialMessages: historyB });
    expect(result.current.historyReady).toBe(true);
    expect(setMessagesMock).toHaveBeenLastCalledWith(historyB);
    act(() => result.current.submitMessage("Now in B"));
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: "Now in B" });

    // Returning to A re-seeds A into its fresh chat instance before sending.
    rerender({ conversationId: "conv-A", initialMessages: undefined });
    expect(result.current.historyReady).toBe(false);
    rerender({ conversationId: "conv-A", initialMessages: historyA });
    expect(result.current.historyReady).toBe(true);
    expect(setMessagesMock).toHaveBeenLastCalledWith(historyA);
  });
});

describe("useChatStream — watchdog recovery re-seeds fresh history", () => {
  it("invalidates the history, waits for a copy fetched after the timeout, then re-seeds and allows sending", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
    const fetchedAt = Date.now();
    const stale = [message("m1", "user", "Old question")];
    streamingIds.add("conv-1#0");

    const { result, rerender } = renderChat({
      conversationId: "conv-1",
      initialMessages: stale,
      status: { historyUpdatedAt: fetchedAt },
    });
    expect(result.current.historyReady).toBe(true);
    expect(setMessagesMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });

    expect(result.current.timedOut).toBe(true);
    expect(latestOptions?.id).toBe("conv-1#1");
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: ["conversation-messages", "conv-1"] });
    // The cached copy predates the timeout: not re-seeded, not ready.
    expect(result.current.historyReady).toBe(false);
    expect(setMessagesMock).toHaveBeenCalledTimes(1);
    act(() => result.current.submitMessage("Too early"));
    expect(sendMessageMock).not.toHaveBeenCalled();

    const fresh = [...stale, message("m2", "assistant", "Answer saved since")];
    rerender({ conversationId: "conv-1", initialMessages: fresh, status: { historyUpdatedAt: Date.now() } });

    expect(setMessagesMock).toHaveBeenLastCalledWith(fresh);
    expect(result.current.historyReady).toBe(true);
    act(() => result.current.submitMessage("Try again"));
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: "Try again" });
    expect(result.current.timedOut).toBe(false);
  });

  it("does not stay blocked if the post-watchdog refresh fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
    const stale = [message("m1", "user", "Old question")];
    streamingIds.add("conv-1#0");
    const { result, rerender } = renderChat({
      conversationId: "conv-1",
      initialMessages: stale,
      status: { historyUpdatedAt: Date.now() },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });
    expect(result.current.historyReady).toBe(false);

    rerender({
      conversationId: "conv-1",
      initialMessages: stale,
      status: { historyUpdatedAt: Date.now() - 240_000, historyFailed: true },
    });
    expect(result.current.historyReady).toBe(true);
    expect(setMessagesMock).toHaveBeenLastCalledWith(stale);
  });
});

describe("useChatStream — offline replay waits for history readiness", () => {
  function queueItem(id: string, text: string) {
    useAppStore.getState().enqueueOfflineMessage({
      id,
      text,
      workspaceId: "ws-original",
      conversationId: "conv-original",
      videoTimestamp: 42,
      queuedAt: new Date(),
    });
  }

  it("defers an 'online' replay until history is seeded, then replays once with the item's original metadata", () => {
    queueItem("q1", "Queued while offline");
    const { rerender } = renderChat({ conversationId: "conv-1", initialMessages: undefined });

    act(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
    });
    expect(sendMessageMock).not.toHaveBeenCalled();

    rerender({ conversationId: "conv-1", initialMessages: [] });

    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith(
      { text: "Queued while offline" },
      { body: { conversationId: "conv-original", workspaceId: "ws-original", videoTimestamp: 42 } }
    );

    // Another "online" event while that replay is in flight, and further
    // re-renders, never send the same item again.
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    rerender({ conversationId: "conv-1", initialMessages: [] });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
  });

  it("completes the deferred replay: the item is dequeued on success and not replayed again", async () => {
    queueItem("q1", "Queued while offline");
    const { rerender } = renderChat({ conversationId: "conv-1", initialMessages: undefined });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    rerender({ conversationId: "conv-1", initialMessages: [] });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    const userMessageId = latestOptions!.generateId();
    await act(async () => {
      latestOptions!.onFinish({
        message: { id: latestOptions!.generateId(), role: "assistant", parts: [{ type: "text", text: "Answer" }] },
        messages: [{ id: userMessageId, role: "user" }],
      });
      await Promise.resolve();
    });

    expect(useAppStore.getState().chat.offlineQueue).toHaveLength(0);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
  });

  it("replays immediately on 'online' when history is already ready (unchanged behaviour)", () => {
    queueItem("q1", "Queued while offline");
    renderChat({ conversationId: "conv-1", initialMessages: [] });

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
  });

  it("does not replay on readiness when no 'online' event was missed", () => {
    queueItem("q1", "Queued while offline");
    const { rerender } = renderChat({ conversationId: "conv-1", initialMessages: undefined });
    rerender({ conversationId: "conv-1", initialMessages: [] });

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().chat.offlineQueue).toHaveLength(1);
  });

  it("an offline send is still queued (not sent) once history is ready", () => {
    vi.stubGlobal("navigator", { onLine: false });
    const { result } = renderChat({ conversationId: "conv-1", initialMessages: [] });

    act(() => result.current.submitMessage("Offline question"));

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().chat.offlineQueue).toMatchObject([
      { text: "Offline question", conversationId: "conv-1", workspaceId: "ws-1" },
    ]);
  });
});

describe("useChatStream — request attribution and drafts after restoration", () => {
  it("a send right after restoration still tags messages with the chat instance and accepts its own drafts", () => {
    const { result, rerender } = renderChat({ conversationId: "conv-1", initialMessages: undefined });
    rerender({ conversationId: "conv-1", initialMessages: [message("m1", "user", "Earlier")] });

    streamingIds.add("conv-1#0");
    act(() => result.current.submitMessage("Question"));
    rerender({ conversationId: "conv-1", initialMessages: [message("m1", "user", "Earlier")] });
    expect(result.current.isStreaming).toBe(true);

    const userMessageId = latestOptions!.generateId();
    expect(userMessageId.startsWith("conv-1#0::")).toBe(true);
    act(() => latestOptions!.onData({ type: "data-draft", id: userMessageId, data: { delta: "Draft text" } }));
    expect(result.current.draft).toBe("Draft text");

    // A draft from another chat instance is still refused.
    act(() => latestOptions!.onData({ type: "data-draft", id: "conv-other#0::x", data: { delta: " intruder" } }));
    expect(result.current.draft).toBe("Draft text");

    // Completion ends the request: no draft survives, and the answer is
    // recorded as complete for the current chat.
    act(() =>
      latestOptions!.onFinish({
        message: { id: latestOptions!.generateId(), role: "assistant", parts: [{ type: "text", text: "Final" }] },
        messages: [{ id: userMessageId, role: "user" }],
      })
    );
    streamingIds.clear();
    rerender({ conversationId: "conv-1", initialMessages: [message("m1", "user", "Earlier")] });
    expect(result.current.draft).toBe("");
    expect(useAppStore.getState().chat.messages.at(-1)).toMatchObject({ content: "Final", status: "complete" });
    // The late draft of the finished request is refused.
    act(() => latestOptions!.onData({ type: "data-draft", id: userMessageId, data: { delta: "late" } }));
    expect(result.current.draft).toBe("");
  });
});
