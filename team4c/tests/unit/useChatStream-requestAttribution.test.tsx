import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";

/**
 * Completion status and stale-callback attribution in useChatStream.
 *
 * Mirrors the installed AI SDK's real behaviour (verified in
 * node_modules/@ai-sdk/react/dist/index.js and node_modules/ai/dist/index.js):
 * - every Chat instance, old or new, calls the LATEST render's callbacks, and
 *   changing `id` creates a new Chat without stopping the old one;
 * - a Chat keeps the `generateId` it was constructed with, so its messages'
 *   ids carry its own key;
 * - onFinish runs for every outcome with `isAbort`/`isError`/`isDisconnect`,
 *   and onError (when called) runs immediately before it.
 *
 * The mocked useChat records, per chat id, the generateId it was created
 * with (like the real useChat, which constructs a Chat only when the id
 * changes), so tests can build the exact `messages` a given Chat would pass.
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
  onData: (part: { type: string; id?: string; data: unknown }) => void;
  onFinish: (arg: FinishArg) => void;
  onError: (error: Error) => void;
};

const chatState = {
  status: "ready" as "ready" | "submitted" | "streaming" | "error",
  messages: [] as Array<{ id: string; role: string; parts: Array<Record<string, unknown>> }>,
};
const regenerateMock = vi.fn();
let latest: ChatOptions | null = null;
const generatorsByChat = new Map<string, () => string>();
const sendMessageMock = vi.fn();

vi.mock("@ai-sdk/react", () => ({
  useChat: (options: ChatOptions) => {
    latest = options;
    if (!generatorsByChat.has(options.id)) {
      generatorsByChat.set(options.id, options.generateId);
    }
    return {
      messages: chatState.messages,
      sendMessage: sendMessageMock,
      status: chatState.status,
      error: undefined,
      regenerate: regenerateMock,
      clearError: vi.fn(),
      setMessages: vi.fn(),
    };
  },
}));

vi.mock("ai", () => ({
  DefaultChatTransport: vi.fn(),
}));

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

/** The finish argument the Chat with id `chatId` would pass for one request. */
function finishFrom(
  chatId: string,
  question: string,
  answerParts: Array<Record<string, unknown>>,
  flags: Partial<Pick<FinishArg, "isAbort" | "isDisconnect" | "isError">> = {}
): FinishArg {
  const generateId = generatorsByChat.get(chatId);
  if (!generateId) throw new Error(`no chat instance ${chatId}`);
  const user = { id: generateId(), role: "user", parts: [{ type: "text", text: question }] };
  const assistant = { id: generateId(), role: "assistant", parts: answerParts };
  return {
    message: assistant,
    messages: [user, assistant],
    isAbort: false,
    isDisconnect: false,
    isError: false,
    ...flags,
  };
}

function draftPart(streamId: string, text: string) {
  return { type: "data-draft", id: streamId, data: { delta: text } };
}

/** Renders the hook in `conversationId` and starts one request there. */
function startIn(
  rendered: { result: { current: ReturnType<typeof useChatStream> }; rerender: (props: { conversationId: string }) => void },
  conversationId: string,
  question: string
) {
  chatState.status = "ready";
  rendered.rerender({ conversationId });
  act(() => rendered.result.current.submitMessage(question));
  chatState.status = "streaming";
  rendered.rerender({ conversationId });
}

function renderInConversation(conversationId: string) {
  return renderHook((props: { conversationId: string }) => useChatStream("ws-1", props.conversationId, []), {
    initialProps: { conversationId },
  });
}

const VERIFIED_PARTS = [
  { type: "text", text: "Verified answer [1]." },
  { type: "data-citations", data: [{ type: "pdf_page", sourceFile: "Notes.pdf", fileId: "f1", location: 3, label: "Notes.pdf, page 3" }] },
];

beforeEach(() => {
  vi.clearAllMocks();
  chatState.status = "ready";
  chatState.messages = [];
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

describe("useChatStream — completion status (Issue 1)", () => {
  it("a successful completion stores the verified answer and citations as complete", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "What is paging?");

    act(() => callbacks().onFinish(finishFrom("conv-1#0", "What is paging?", VERIFIED_PARTS)));

    const stored = useAppStore.getState().chat.messages;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ role: "assistant", content: "Verified answer [1].", status: "complete" });
    expect(stored[0].attributions).toEqual([expect.objectContaining({ fileId: "f1", location: 3 })]);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: ["conversations", "ws-1"] });
  });

  it("an aborted request is never stored or marked complete, and its draft is cleared", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "What is paging?");
    act(() => callbacks().onData(draftPart("conv-1#0::request-1", "Provisional draft")));
    expect(rendered.result.current.draft).toBe("Provisional draft");

    act(() =>
      callbacks().onFinish(finishFrom("conv-1#0", "What is paging?", [{ type: "text", text: "Partial" }], { isAbort: true }))
    );

    expect(useAppStore.getState().chat.messages).toHaveLength(0);
    expect(useAppStore.getState().chat.offlineQueue).toHaveLength(0); // a cancellation is never queued for retry
    expect(rendered.result.current.draft).toBe("");
  });

  it("a failed request is recorded as its own error entry, never as complete, and never rewrites an earlier answer", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "First question");
    act(() => callbacks().onFinish(finishFrom("conv-1#0", "First question", [{ type: "text", text: "First answer." }])));

    startIn(rendered, "conv-1", "Second question");
    act(() => callbacks().onData(draftPart("conv-1#0::request-2", "Provisional draft")));
    act(() => {
      callbacks().onError(new Error("The query service is temporarily unavailable."));
      callbacks().onFinish(finishFrom("conv-1#0", "Second question", [{ type: "text", text: "Partial" }], { isError: true }));
    });

    const stored = useAppStore.getState().chat.messages;
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ content: "First answer.", status: "complete" });
    expect(stored[1]).toMatchObject({ content: "The query service is temporarily unavailable.", status: "error" });
    expect(stored.some((message) => message.content === "Partial")).toBe(false);
    expect(rendered.result.current.draft).toBe("");
  });

  it("a network failure queues the message once and stores nothing", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "What is paging?");

    act(() => {
      callbacks().onError(new TypeError("Failed to fetch"));
      callbacks().onFinish(finishFrom("conv-1#0", "What is paging?", [], { isError: true, isDisconnect: true }));
    });

    expect(useAppStore.getState().chat.offlineQueue).toEqual([
      expect.objectContaining({ text: "What is paging?", conversationId: "conv-1", workspaceId: "ws-1" }),
    ]);
    expect(useAppStore.getState().chat.messages).toHaveLength(0);
  });

  it("an aborted offline replay stays queued (not dequeued as if it succeeded)", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const rendered = renderInConversation("conv-1");
    act(() => rendered.result.current.submitMessage("queued while offline"));
    expect(useAppStore.getState().chat.offlineQueue).toHaveLength(1);

    vi.stubGlobal("navigator", { onLine: true });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled());

    act(() => callbacks().onFinish(finishFrom("conv-1#0", "queued while offline", [], { isAbort: true })));

    await waitFor(() => expect(useAppStore.getState().chat.offlineQueue).toHaveLength(1));
    expect(useAppStore.getState().chat.messages).toHaveLength(0);
  });
});

describe("useChatStream — stale callbacks after a conversation switch (Issue 2)", () => {
  it("switching conversations during generation hides the old draft, and the old request's late callbacks change nothing visible", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    act(() => callbacks().onData(draftPart("conv-1#0::old-request", "Old draft")));
    expect(rendered.result.current.draft).toBe("Old draft");

    // The user switches to conv-2; nothing has been sent there yet.
    chatState.status = "ready";
    rendered.rerender({ conversationId: "conv-2" });
    expect(rendered.result.current.draft).toBe("");

    // The old Chat keeps streaming and its callbacks reach the hook.
    act(() => callbacks().onData(draftPart("conv-1#0::old-request", "more old draft")));
    act(() => callbacks().onFinish(finishFrom("conv-1#0", "Old question", [{ type: "text", text: "Old answer." }])));

    expect(rendered.result.current.draft).toBe("");
    expect(useAppStore.getState().chat.messages).toHaveLength(0); // the store mirrors only the current conversation
    expect(invalidateQueriesMock).toHaveBeenCalled(); // the old conversation's title/order may have changed
  });

  it("late callbacks from the earlier request cannot overwrite the newer request's draft or result", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    act(() => callbacks().onData(draftPart("conv-1#0::old-request", "Old draft")));

    startIn(rendered, "conv-2", "New question");
    act(() => callbacks().onData(draftPart("conv-2#0::new-request", "New draft")));
    act(() => callbacks().onData(draftPart("conv-1#0::old-request", " + stale old text")));
    expect(rendered.result.current.draft).toBe("New draft");

    // The old request finishes first: it must not clear or replace anything.
    act(() => callbacks().onFinish(finishFrom("conv-1#0", "Old question", [{ type: "text", text: "Old answer." }])));
    expect(rendered.result.current.draft).toBe("New draft");
    expect(useAppStore.getState().chat.messages).toHaveLength(0);

    // The new request finishes: only its own verified answer is stored.
    act(() => callbacks().onFinish(finishFrom("conv-2#0", "New question", [{ type: "text", text: "New answer." }])));
    expect(rendered.result.current.draft).toBe("");
    expect(useAppStore.getState().chat.messages).toEqual([
      expect.objectContaining({ content: "New answer.", status: "complete" }),
    ]);
  });

  it("an old request's network failure is queued under ITS conversation, never the current one", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    chatState.status = "ready";
    rendered.rerender({ conversationId: "conv-2" });

    act(() => {
      callbacks().onError(new TypeError("Failed to fetch"));
      callbacks().onFinish(finishFrom("conv-1#0", "Old question", [], { isError: true, isDisconnect: true }));
    });

    expect(useAppStore.getState().chat.offlineQueue).toEqual([
      expect.objectContaining({ text: "Old question", conversationId: "conv-1" }),
    ]);
    expect(useAppStore.getState().chat.messages).toHaveLength(0);
  });

  it("with both requests in flight, an old request's error is attributed to it (via onFinish), leaving the new request untouched", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    startIn(rendered, "conv-2", "New question");
    act(() => callbacks().onData(draftPart("conv-2#0::new-request", "New draft")));

    act(() => {
      callbacks().onError(new Error("The query service is temporarily unavailable."));
      callbacks().onFinish(finishFrom("conv-1#0", "Old question", [], { isError: true }));
    });

    expect(rendered.result.current.draft).toBe("New draft");
    expect(useAppStore.getState().chat.messages).toHaveLength(0); // not shown as the current conversation's error

    act(() => callbacks().onData(draftPart("conv-2#0::new-request", " continues")));
    expect(rendered.result.current.draft).toBe("New draft continues");
  });

  it("two successive requests in different conversations are each stored once, in order, with their own content", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Question one");
    act(() => callbacks().onFinish(finishFrom("conv-1#0", "Question one", [{ type: "text", text: "Answer one." }])));

    startIn(rendered, "conv-2", "Question two");
    act(() => callbacks().onFinish(finishFrom("conv-2#0", "Question two", VERIFIED_PARTS)));

    const stored = useAppStore.getState().chat.messages;
    expect(stored.map((message) => [message.content, message.status])).toEqual([
      ["Answer one.", "complete"],
      ["Verified answer [1].", "complete"],
    ]);
    expect(stored[1].attributions).toHaveLength(1);
  });
});

/**
 * Draft-attribution race. The route tags every draft part with the id of the
 * request's own last user message (lib/draftStream.ts: draftPartIdFor), which
 * the originating Chat generated with useChatStream's `generateId`
 * (`<chatId>::<uuid>`). `requestTag()` produces exactly such an id from the
 * Chat instance's own generator, and `finishWith()` finishes a request whose
 * user message has that id — as the real AI SDK would.
 */
function requestTag(chatId: string): string {
  const generateId = generatorsByChat.get(chatId);
  if (!generateId) throw new Error(`no chat instance ${chatId}`);
  return generateId();
}

function finishWith(
  chatId: string,
  userMessageId: string,
  answerParts: Array<Record<string, unknown>>,
  flags: Partial<Pick<FinishArg, "isAbort" | "isDisconnect" | "isError">> = {}
): FinishArg {
  const generateId = generatorsByChat.get(chatId);
  if (!generateId) throw new Error(`no chat instance ${chatId}`);
  const user = { id: userMessageId, role: "user", parts: [{ type: "text", text: "question" }] };
  const assistant = { id: generateId(), role: "assistant", parts: answerParts };
  return { message: assistant, messages: [user, assistant], isAbort: false, isDisconnect: false, isError: false, ...flags };
}

describe("useChatStream — draft attribution race (old request's FIRST draft after a switch)", () => {
  it("an old request emitting its first draft after the switch (nothing sent in the new conversation) is never shown", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    const oldTag = requestTag("conv-1#0"); // no draft emitted before the switch

    chatState.status = "ready";
    rendered.rerender({ conversationId: "conv-2" });
    act(() => callbacks().onData(draftPart(oldTag, "Old first draft")));

    expect(rendered.result.current.draft).toBe("");
  });

  it("the old request's first draft arriving BEFORE the new request's first draft is refused; the new draft is shown", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    const oldTag = requestTag("conv-1#0");
    startIn(rendered, "conv-2", "New question");
    const newTag = requestTag("conv-2#0");

    act(() => callbacks().onData(draftPart(oldTag, "Old first draft")));
    expect(rendered.result.current.draft).toBe("");

    act(() => callbacks().onData(draftPart(newTag, "New ")));
    act(() => callbacks().onData(draftPart(newTag, "draft")));
    expect(rendered.result.current.draft).toBe("New draft");
  });

  it("the old request's first draft arriving AFTER the new request's first draft is refused and does not alter it", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Old question");
    const oldTag = requestTag("conv-1#0");
    startIn(rendered, "conv-2", "New question");
    const newTag = requestTag("conv-2#0");

    act(() => callbacks().onData(draftPart(newTag, "New draft")));
    act(() => callbacks().onData(draftPart(oldTag, " + old first draft")));
    act(() => callbacks().onData({ type: "data-draft", id: oldTag, data: { clear: true } }));

    expect(rendered.result.current.draft).toBe("New draft");
  });

  it("a draft tag naming an older chat instance of the SAME conversation (watchdog reset) is refused", async () => {
    vi.useFakeTimers();
    try {
      const rendered = renderInConversation("conv-1");
      startIn(rendered, "conv-1", "Question");
      const abandonedTag = requestTag("conv-1#0");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(240_000);
      });
      startIn(rendered, "conv-1", "Asked again");
      const newTag = requestTag("conv-1#1");

      act(() => callbacks().onData(draftPart(abandonedTag, "Abandoned draft")));
      act(() => callbacks().onData(draftPart(newTag, "Fresh draft")));

      expect(rendered.result.current.draft).toBe("Fresh draft");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an untagged or foreign-format draft id is refused (fail closed)", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Question");

    act(() => callbacks().onData({ type: "data-draft", data: { delta: "no id" } }));
    act(() => callbacks().onData(draftPart("3f2c9a1e-random-server-uuid", "random id")));
    act(() => callbacks().onData(draftPart("conv-2#0::someone-else", "other chat")));

    expect(rendered.result.current.draft).toBe("");
  });
});

describe("useChatStream — successive requests and late drafts in the same conversation", () => {
  it("two successive requests: the first request's late draft never reaches the second; drafts are never stored", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "First question");
    const firstTag = requestTag("conv-1#0");
    act(() => callbacks().onData(draftPart(firstTag, "First draft")));
    act(() => callbacks().onFinish(finishWith("conv-1#0", firstTag, [{ type: "text", text: "First answer." }])));

    startIn(rendered, "conv-1", "Second question");
    const secondTag = requestTag("conv-1#0");
    act(() => callbacks().onData(draftPart(firstTag, "late first draft")));
    act(() => callbacks().onData(draftPart(secondTag, "Second ")));
    act(() => callbacks().onData(draftPart(secondTag, "draft")));
    expect(rendered.result.current.draft).toBe("Second draft");

    act(() => callbacks().onFinish(finishWith("conv-1#0", secondTag, [{ type: "text", text: "Second answer." }])));
    expect(rendered.result.current.draft).toBe("");
    expect(useAppStore.getState().chat.messages.map((message) => message.content)).toEqual(["First answer.", "Second answer."]);
    const persisted = JSON.stringify(useAppStore.getState());
    expect(persisted).not.toContain("First draft");
    expect(persisted).not.toContain("Second draft");
  });

  it.each([
    ["abort", { isAbort: true }],
    ["error", { isError: true }],
    ["completion", {}],
  ])("a late draft from a request that ended by %s is refused, with or without a newer request", (_label, flags) => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "First question");
    const firstTag = requestTag("conv-1#0");
    act(() => callbacks().onData(draftPart(firstTag, "First draft")));
    act(() => callbacks().onFinish(finishWith("conv-1#0", firstTag, [{ type: "text", text: "Done." }], flags)));

    // No newer request yet: nothing is shown.
    act(() => callbacks().onData(draftPart(firstTag, "late")));
    expect(rendered.result.current.draft).toBe("");

    // A newer request is generating: the late draft still cannot reach it.
    startIn(rendered, "conv-1", "Second question");
    const secondTag = requestTag("conv-1#0");
    act(() => callbacks().onData(draftPart(firstTag, "late again")));
    act(() => callbacks().onData(draftPart(secondTag, "Second draft")));
    expect(rendered.result.current.draft).toBe("Second draft");
  });

  it("a retry resends the SAME user message id, and the retried request's drafts are accepted", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Question");
    const tag = requestTag("conv-1#0");
    act(() => {
      callbacks().onError(new Error("The query service is temporarily unavailable."));
      callbacks().onFinish(finishWith("conv-1#0", tag, [], { isError: true }));
    });

    chatState.status = "error";
    chatState.messages = [{ id: tag, role: "user", parts: [{ type: "text", text: "Question" }] }];
    rendered.rerender({ conversationId: "conv-1" });
    act(() => rendered.result.current.retry());
    expect(regenerateMock).toHaveBeenCalledTimes(1);
    chatState.status = "streaming";
    rendered.rerender({ conversationId: "conv-1" });

    act(() => callbacks().onData(draftPart(tag, "Retried draft")));
    expect(rendered.result.current.draft).toBe("Retried draft");
  });

  it("draft accumulation and clearing still work for the current request", () => {
    const rendered = renderInConversation("conv-1");
    startIn(rendered, "conv-1", "Question");
    const tag = requestTag("conv-1#0");

    act(() => callbacks().onData(draftPart(tag, "Part one, ")));
    act(() => callbacks().onData(draftPart(tag, "part two")));
    expect(rendered.result.current.draft).toBe("Part one, part two");

    act(() => callbacks().onData({ type: "data-draft", id: tag, data: { clear: true } }));
    expect(rendered.result.current.draft).toBe("");
  });
});
