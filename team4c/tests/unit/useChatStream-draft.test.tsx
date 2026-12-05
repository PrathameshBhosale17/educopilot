import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

/**
 * Step 3 — draft streaming state in useChatStream. useChat() is mocked (as in
 * the other useChatStream-*.test.tsx files) with a controllable status, and
 * the options useChatStream passes to it are captured so the real
 * `onData`/`onFinish`/`onError` callbacks can be driven exactly as the AI SDK
 * drives them: transient `data-draft` parts arrive only via `onData`
 * (verified in node_modules/ai/dist/index.js), and `onFinish` runs for every
 * outcome, including errors and aborts.
 */

type CapturedOptions = {
  id: string;
  onData: (part: { type: string; id?: string; data: unknown }) => void;
  onFinish: (options: { message: unknown; messages: unknown[]; isAbort: boolean; isDisconnect: boolean; isError: boolean }) => void;
  onError: (error: Error) => void;
};

const chatState = { status: "streaming" as "ready" | "submitted" | "streaming" | "error" };
let latestOptions: CapturedOptions | null = null;
const sendMessageMock = vi.fn();

vi.mock("@ai-sdk/react", () => ({
  useChat: (options: CapturedOptions) => {
    latestOptions = options;
    return {
      messages: [],
      sendMessage: sendMessageMock,
      status: chatState.status,
      error: undefined,
      regenerate: vi.fn(),
      clearError: vi.fn(),
      setMessages: vi.fn(),
    };
  },
}));

vi.mock("ai", () => ({
  DefaultChatTransport: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import { useChatStream } from "@/hooks/useChatStream";
import { useAppStore } from "@/store/appStore";

const DRAFT = "Provisional draft text";

function options(): CapturedOptions {
  if (!latestOptions) throw new Error("useChat was not called");
  return latestOptions;
}

function sendDraft(text: string) {
  act(() => options().onData({ type: "data-draft", id: "conv-1#0::request-1", data: { delta: text } }));
}

function assistantMessage(text: string) {
  return { id: "a1", role: "assistant", parts: [{ type: "text", text }] };
}

beforeEach(() => {
  vi.clearAllMocks();
  chatState.status = "streaming";
  latestOptions = null;
  useAppStore.getState().clearMessages();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useChatStream — Step 3 draft state", () => {
  it("accumulates draft deltas received via onData while streaming", () => {
    const { result } = renderHook(() => useChatStream("ws-1", "conv-1", []));

    sendDraft("Provisional ");
    sendDraft("draft text");

    expect(result.current.draft).toBe("Provisional draft text");
  });

  it("a clear part discards the whole draft", () => {
    const { result } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    sendDraft(DRAFT);

    act(() => options().onData({ type: "data-draft", id: "conv-1#0::request-1", data: { clear: true } }));

    expect(result.current.draft).toBe("");
  });

  it("ignores data parts that are not well-formed drafts", () => {
    const { result } = renderHook(() => useChatStream("ws-1", "conv-1", []));

    act(() => options().onData({ type: "data-citations", data: [{ fileId: "f1" }] }));
    act(() => options().onData({ type: "data-draft", data: { delta: 42 } }));
    act(() => options().onData({ type: "data-draft", data: null }));

    expect(result.current.draft).toBe("");
  });

  it("completion clears the draft, and the saved message holds only the verified text", () => {
    const { result } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    sendDraft(DRAFT);

    act(() =>
      options().onFinish({
        message: assistantMessage("Verified answer."),
        messages: [],
        isAbort: false,
        isDisconnect: false,
        isError: false,
      })
    );

    expect(result.current.draft).toBe("");
    const stored = useAppStore.getState().chat.messages;
    expect(stored.at(-1)?.content).toBe("Verified answer.");
    expect(JSON.stringify(useAppStore.getState())).not.toContain(DRAFT);
  });

  it.each([
    ["an abort", { isAbort: true, isDisconnect: false, isError: false }],
    ["an error", { isAbort: false, isDisconnect: false, isError: true }],
    ["a disconnect", { isAbort: false, isDisconnect: true, isError: true }],
  ])("onFinish after %s clears the draft and never stores it", (_label, flags) => {
    const { result } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    sendDraft(DRAFT);

    act(() => options().onFinish({ message: { id: "a1", role: "assistant", parts: [] }, messages: [], ...flags }));

    expect(result.current.draft).toBe("");
    expect(JSON.stringify(useAppStore.getState())).not.toContain(DRAFT);
  });

  it("onError clears the draft and never queues it for offline replay", () => {
    const { result } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    sendDraft(DRAFT);

    act(() => options().onError(new TypeError("Failed to fetch")));

    expect(result.current.draft).toBe("");
    expect(JSON.stringify(useAppStore.getState().chat.offlineQueue)).not.toContain(DRAFT);
  });

  it("the draft is hidden as soon as the chat is no longer streaming, even without a clear part", () => {
    const { result, rerender } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    sendDraft(DRAFT);
    expect(result.current.draft).toBe(DRAFT);

    chatState.status = "ready";
    rerender();

    expect(result.current.draft).toBe("");
  });

  it("a conversation switch hides the previous conversation's draft", () => {
    const { result, rerender } = renderHook(({ conversationId }) => useChatStream("ws-1", conversationId, []), {
      initialProps: { conversationId: "conv-1" },
    });
    sendDraft(DRAFT);
    expect(result.current.draft).toBe(DRAFT);

    rerender({ conversationId: "conv-2" });

    expect(result.current.draft).toBe("");
  });

  it("the stuck-stream watchdog (new chat instance) hides the draft", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    sendDraft(DRAFT);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });
    rerender();

    expect(result.current.timedOut).toBe(true);
    expect(result.current.draft).toBe("");
  });

  it("submitting a new message starts with an empty draft", () => {
    chatState.status = "ready";
    const { result, rerender } = renderHook(() => useChatStream("ws-1", "conv-1", []));
    chatState.status = "streaming";
    rerender();
    sendDraft("old draft");
    chatState.status = "ready";
    rerender();

    act(() => result.current.submitMessage("next question"));
    chatState.status = "streaming";
    rerender();

    expect(result.current.draft).toBe("");
    expect(sendMessageMock).toHaveBeenCalledWith({ text: "next question" });
  });
});
