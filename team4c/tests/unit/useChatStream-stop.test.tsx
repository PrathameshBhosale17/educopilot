import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";

/**
 * Task 12 — useChatStream's Stop action.
 *
 * `stop` must be the installed AI SDK's own `useChat().stop` (verified in
 * node_modules/ai/dist/index.js: AbstractChat.stop aborts the active
 * request's AbortController, whose signal DefaultChatTransport gives to
 * fetch; makeRequest then sets status "ready" and calls onFinish with
 * `isAbort: true`, never onError). The mocked useChat below records the
 * options it receives so the tests can play back that exact sequence.
 */

type FinishArg = {
  message: { id: string; role: string; parts: Array<Record<string, unknown>> };
  messages: Array<{ id: string; role: string; parts: Array<Record<string, unknown>> }>;
  isAbort: boolean;
  isDisconnect: boolean;
  isError: boolean;
};

type ChatOptions = {
  id: string;
  generateId: () => string;
  onFinish: (arg: FinishArg) => void;
};

const chatState = { status: "ready" as "ready" | "submitted" | "streaming" | "error" };
const stopMock = vi.fn();
const sendMessageMock = vi.fn();
let latest: ChatOptions | null = null;
const generatorsByChat = new Map<string, () => string>();

vi.mock("@ai-sdk/react", () => ({
  useChat: (options: ChatOptions) => {
    latest = options;
    if (!generatorsByChat.has(options.id)) {
      generatorsByChat.set(options.id, options.generateId);
    }
    return {
      messages: [],
      sendMessage: sendMessageMock,
      status: chatState.status,
      error: undefined,
      regenerate: vi.fn(),
      clearError: vi.fn(),
      setMessages: vi.fn(),
      stop: stopMock,
    };
  },
}));

vi.mock("ai", () => ({ DefaultChatTransport: vi.fn() }));

const invalidateQueriesMock = vi.fn();
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: invalidateQueriesMock }),
}));

import { useChatStream } from "@/hooks/useChatStream";
import { useAppStore } from "@/store/appStore";
import { __resetOfflineQueueFlushGuardForTests } from "@/components/chat/OfflineQueue";

function callbacks(): ChatOptions {
  if (!latest) throw new Error("useChat was not called");
  return latest;
}

function finishFrom(chatId: string, question: string, flags: Partial<Pick<FinishArg, "isAbort" | "isError" | "isDisconnect">>, answerText = ""): FinishArg {
  const generateId = generatorsByChat.get(chatId);
  if (!generateId) throw new Error(`no chat instance ${chatId}`);
  return {
    message: { id: generateId(), role: "assistant", parts: answerText ? [{ type: "text", text: answerText }] : [] },
    messages: [{ id: generateId(), role: "user", parts: [{ type: "text", text: question }] }],
    isAbort: false,
    isError: false,
    isDisconnect: false,
    ...flags,
  };
}

function renderInConversation(conversationId: string) {
  return renderHook((props: { conversationId: string }) => useChatStream("ws-1", props.conversationId, []), {
    initialProps: { conversationId },
  });
}

/** Sends one question and puts the mocked chat into "streaming". */
function startStreaming(rendered: ReturnType<typeof renderInConversation>, conversationId: string, question: string) {
  act(() => rendered.result.current.submitMessage(question));
  chatState.status = "streaming";
  rendered.rerender({ conversationId });
}

/** Plays back what the real Chat does once the abort lands. */
function settleAbort(rendered: ReturnType<typeof renderInConversation>, conversationId: string, question: string) {
  act(() => callbacks().onFinish(finishFrom(`${conversationId}#0`, question, { isAbort: true })));
  chatState.status = "ready";
  rendered.rerender({ conversationId });
}

beforeEach(() => {
  vi.clearAllMocks();
  chatState.status = "ready";
  latest = null;
  generatorsByChat.clear();
  useAppStore.getState().clearMessages();
  useAppStore.setState((state) => ({ chat: { ...state.chat, offlineQueue: [] } }));
  __resetOfflineQueueFlushGuardForTests();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useChatStream — Stop generation (Task 12)", () => {
  it("does nothing when no response is generating", () => {
    const rendered = renderInConversation("conv-1");
    act(() => rendered.result.current.stop());
    expect(stopMock).not.toHaveBeenCalled();
    expect(rendered.result.current.isStopping).toBe(false);
  });

  it("calls useChat().stop exactly once per request, however often Stop is pressed", () => {
    const rendered = renderInConversation("conv-1");
    startStreaming(rendered, "conv-1", "What is paging?");

    act(() => {
      rendered.result.current.stop();
      rendered.result.current.stop();
    });
    act(() => rendered.result.current.stop());

    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(rendered.result.current.isStopping).toBe(true);
  });

  it("once the abort settles: not streaming, not stopping, 'stopped' set, nothing stored as complete", () => {
    const rendered = renderInConversation("conv-1");
    startStreaming(rendered, "conv-1", "What is paging?");
    act(() => rendered.result.current.stop());
    settleAbort(rendered, "conv-1", "What is paging?");

    expect(rendered.result.current.isStreaming).toBe(false);
    expect(rendered.result.current.isStopping).toBe(false);
    expect(rendered.result.current.stopped).toBe(true);
    expect(rendered.result.current.error).toBeUndefined();
    expect(rendered.result.current.draft).toBe("");
    // An aborted request is never recorded as a completed message, and the
    // sidebar is not refreshed as if a turn had been saved.
    expect(useAppStore.getState().chat.messages).toHaveLength(0);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().chat.isStreaming).toBe(false);
  });

  it("a new question can be sent after stopping; it clears 'stopped' and can itself be stopped", () => {
    const rendered = renderInConversation("conv-1");
    startStreaming(rendered, "conv-1", "First question");
    act(() => rendered.result.current.stop());
    settleAbort(rendered, "conv-1", "First question");

    startStreaming(rendered, "conv-1", "Second question");
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock).toHaveBeenLastCalledWith({ text: "Second question" });
    expect(rendered.result.current.stopped).toBe(false);
    expect(rendered.result.current.isStopping).toBe(false);

    act(() => rendered.result.current.stop());
    expect(stopMock).toHaveBeenCalledTimes(2);
  });

  it("a normal completion after an earlier stop is stored as complete and shows no stopped state", () => {
    const rendered = renderInConversation("conv-1");
    startStreaming(rendered, "conv-1", "First question");
    act(() => rendered.result.current.stop());
    settleAbort(rendered, "conv-1", "First question");

    startStreaming(rendered, "conv-1", "Second question");
    act(() => callbacks().onFinish(finishFrom("conv-1#0", "Second question", {}, "Verified answer.")));
    chatState.status = "ready";
    rendered.rerender({ conversationId: "conv-1" });

    expect(rendered.result.current.stopped).toBe(false);
    expect(useAppStore.getState().chat.messages).toEqual([
      expect.objectContaining({ role: "assistant", content: "Verified answer.", status: "complete" }),
    ]);
  });

  it("an abort the student did not request (e.g. the app's own cancellation) is not reported as stopped", () => {
    const rendered = renderInConversation("conv-1");
    startStreaming(rendered, "conv-1", "What is paging?");
    settleAbort(rendered, "conv-1", "What is paging?");
    expect(rendered.result.current.stopped).toBe(false);
  });

  it("the stopped state belongs to its conversation: switching away hides it", () => {
    const rendered = renderInConversation("conv-1");
    startStreaming(rendered, "conv-1", "What is paging?");
    act(() => rendered.result.current.stop());
    settleAbort(rendered, "conv-1", "What is paging?");
    expect(rendered.result.current.stopped).toBe(true);

    rendered.rerender({ conversationId: "conv-2" });
    expect(rendered.result.current.stopped).toBe(false);
  });

  it("stopping a replayed offline question removes it from the queue (it is not re-sent automatically)", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const rendered = renderInConversation("conv-1");
    act(() => rendered.result.current.submitMessage("queued while offline"));
    expect(useAppStore.getState().chat.offlineQueue).toHaveLength(1);

    vi.stubGlobal("navigator", { onLine: true });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));
    chatState.status = "streaming";
    rendered.rerender({ conversationId: "conv-1" });

    act(() => rendered.result.current.stop());
    settleAbort(rendered, "conv-1", "queued while offline");

    await waitFor(() => expect(useAppStore.getState().chat.offlineQueue).toHaveLength(0));
    expect(rendered.result.current.stopped).toBe(true);
  });
});
