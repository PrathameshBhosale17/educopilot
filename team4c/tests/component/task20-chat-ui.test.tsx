import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Task 20 (P3) — ChatPanel: the conversation-start failure banner (PCA-09), the question length counter
 * and Send guard (PCA-10), and the chat transport sending only the last user message (PCA-19). Same
 * dependency mocks as ChatPanel.test.tsx; the AI SDK's DefaultChatTransport is a mock whose constructor
 * options are inspected.
 */

const useChatMock = vi.fn();
const sendMessageMock = vi.fn();
const regenerateMock = vi.fn();
const clearErrorMock = vi.fn();
const stopMock = vi.fn();

vi.mock("@ai-sdk/react", () => ({
  useChat: (...args: unknown[]) => useChatMock(...args),
}));

vi.mock("ai", () => ({
  DefaultChatTransport: vi.fn(),
}));

// MVP M5 correction: ChatPanel now also calls useActiveConversation
// (hooks/useActiveConversation.ts) directly, which performs a real
// fetch() to establish the active Conversation -- mocked here to a
// fixed, already-established id so this file's existing tests (which
// predate M5 and don't exercise conversation establishment itself,
// covered separately in tests/unit/useActiveConversation.test.tsx)
// don't depend on real network/async timing.
// Task 15: the active conversation is switchable per test (the sidebar / New chat change it).
let activeConversationId: string | null = "c0000000000000000000000a";
vi.mock("@/hooks/useActiveConversation", () => ({
  useActiveConversation: () => activeConversationId,
}));

vi.mock("@/hooks/useSourceScope", () => ({
  useSourceScope: () => ({
    sources: [],
    readySources: [],
    isLoadingSources: false,
    selectedDocumentIds: null,
    updateScope: vi.fn(),
  }),
}));

// Step 6: ChatPanel now also calls useConversationMessages directly
// (a real useQuery call, which throws without a QueryClientProvider —
// none of these pre-existing tests provide one, and none of them are
// about restoration itself, which has its own dedicated test file).
// Defaults to "confirmed no history, not loading" so every existing test
// here keeps behaving exactly as it did before Step 6 — they all render
// ChatPanel as a fresh, empty conversation.
const useConversationMessagesMock = vi.fn();
vi.mock("@/hooks/useConversationMessages", () => ({
  useConversationMessages: (...args: unknown[]) => useConversationMessagesMock(...args),
}));

// Stage 6: useChatStream now also calls useQueryClient() (sidebar
// invalidation on message completion, covered separately in
// tests/unit/useChatStream-sidebarInvalidation.test.tsx) -- another real
// react-query hook that throws without a QueryClientProvider, same
// reasoning as the useConversationMessages mock above.
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import { ChatPanel } from "@/components/chat/ChatPanel";
import { DefaultChatTransport } from "ai";
import { useAppStore } from "@/store/appStore";
import { __resetComposerDraftStateForTests } from "@/lib/composerDrafts";

const WS = "111111111111111111111111";
const setMessagesMock = vi.fn();
function baseChatState(overrides: Record<string, unknown> = {}) {
  return { messages: [], sendMessage: sendMessageMock, status: "ready", error: undefined, regenerate: regenerateMock,
    clearError: clearErrorMock, setMessages: setMessagesMock, stop: stopMock, ...overrides };
}
const input = () => screen.getByRole("textbox", { name: "Chat message" });
const send = () => screen.getByRole("button", { name: "Send" });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetComposerDraftStateForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: "aaaaaaaaaaaaaaaaaaaaaaaa" });
  activeConversationId = "c0000000000000000000000a";
  useChatMock.mockReturnValue(baseChatState());
  useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 500 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 400 });
});

describe("conversation start failure (PCA-09)", () => {
  it("explains the failure and offers Try again (keyboard accessible), which requests another attempt", async () => {
    activeConversationId = null;
    useAppStore.getState().setConversationInitFailed(WS);
    render(<ChatPanel workspaceId={WS} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("We couldn't start a conversation.");
    const attemptBefore = useAppStore.getState().chat.conversationInitAttempt;

    screen.getByRole("button", { name: "Try again" }).focus();
    await userEvent.setup().keyboard("{Enter}");

    expect(useAppStore.getState().chat.conversationInitAttempt).toBe(attemptBefore + 1);
    expect(useAppStore.getState().chat.conversationInitFailedFor).toBeNull();
    expect(screen.queryByText("We couldn't start a conversation.", { exact: false })).not.toBeInTheDocument();
  });

  it("is not shown for another workspace's failure, nor once a conversation exists", () => {
    useAppStore.getState().setConversationInitFailed("222222222222222222222222");
    activeConversationId = null;
    const first = render(<ChatPanel workspaceId={WS} />);
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    first.unmount();
    useAppStore.getState().setConversationInitFailed(WS);
    activeConversationId = "c0000000000000000000000a";
    render(<ChatPanel workspaceId={WS} />);
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});

describe("question length (PCA-10)", () => {
  async function typeChars(n: number) {
    const user = userEvent.setup();
    await user.click(input());
    await user.paste("x".repeat(n));
    return user;
  }

  it("no counter for an ordinary question", async () => {
    render(<ChatPanel workspaceId={WS} />);
    await typeChars(120);
    expect(screen.queryByText(/\/ 2,000/)).not.toBeInTheDocument();
  });

  it("a counter appears near the limit; exactly 2,000 characters can still be sent", async () => {
    render(<ChatPanel workspaceId={WS} />);
    const user = await typeChars(2000);
    expect(screen.getByText("2,000 / 2,000")).toBeInTheDocument();
    expect(input()).not.toHaveAttribute("aria-invalid");
    expect(send()).toBeEnabled();
    await user.keyboard("{Enter}");
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
  });

  it("over the limit: clear message, input marked invalid, Send disabled, Enter does not send", async () => {
    render(<ChatPanel workspaceId={WS} />);
    const user = await typeChars(2001);
    const note = screen.getByText(/Your question is too long\. Please keep it under 2,000 characters\./);
    expect(note).toHaveTextContent("2,001 / 2,000");
    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(input()).toHaveAttribute("aria-describedby", "question-length");
    expect(send()).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(sendMessageMock).not.toHaveBeenCalled();
  });
});

describe("chat transport (PCA-19)", () => {
  it("sends only the last user message, keeping the body fields, id, trigger and messageId", () => {
    render(<ChatPanel workspaceId={WS} />);
    // useChatStream constructs the real transport options; DefaultChatTransport itself is mocked.
    const options = vi.mocked(DefaultChatTransport).mock.calls.at(-1)?.[0] as unknown as {
      prepareSendMessagesRequest: (o: Record<string, unknown>) => { body: Record<string, unknown> };
    };
    const history = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "one" }] },
      { id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
    ];
    const prepared = options.prepareSendMessagesRequest({
      id: "chat-1", messages: history, trigger: "submit-message", messageId: undefined,
      body: { workspaceId: WS, conversationId: "c1", videoTimestamp: null },
    });
    expect(prepared.body).toEqual({
      workspaceId: WS, conversationId: "c1", videoTimestamp: null,
      id: "chat-1", trigger: "submit-message", messageId: undefined,
      messages: [history[2]],
    });
  });
});
