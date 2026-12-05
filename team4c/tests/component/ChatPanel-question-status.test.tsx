import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Task 19 — how ChatPanel presents stored questions without a completed answer (restored history), and
 * the stopped notice. Real ChatPanel + useChatStream with the same dependency mocks as ChatPanel.test.tsx
 * (the AI SDK's useChat is mocked: regenerate() is the retry path, sendMessage() a new question).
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
import { useAppStore } from "@/store/appStore";
import { __resetComposerDraftStateForTests } from "@/lib/composerDrafts";
import { QUESTION_FAILED_MESSAGE } from "@/lib/questionPersistence";

const setMessagesMock = vi.fn();
type Generation = { state: string; error?: string | null; partialAnswer?: string };

function baseChatState(overrides: Record<string, unknown> = {}) {
  return {
    messages: [],
    sendMessage: sendMessageMock,
    status: "ready",
    error: undefined,
    regenerate: regenerateMock,
    clearError: clearErrorMock,
    setMessages: setMessagesMock,
    stop: stopMock,
    ...overrides,
  };
}
const question = (id: string, text: string, generation?: Generation) => ({
  id,
  role: "user",
  parts: [{ type: "text", text }, ...(generation ? [{ type: "data-generation", data: generation }] : [])],
});
const answer = (id: string, text: string) => ({ id, role: "assistant", parts: [{ type: "text", text }] });
function show(messages: unknown[], overrides: Record<string, unknown> = {}) {
  useChatMock.mockReturnValue(baseChatState({ messages, ...overrides }));
  return render(<ChatPanel workspaceId="111111111111111111111111" />);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetComposerDraftStateForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: "aaaaaaaaaaaaaaaaaaaaaaaa" });
  activeConversationId = "c0000000000000000000000a";
  useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 400 });
});

describe("ChatPanel — stored questions without a completed answer (Task 19)", () => {
  it("a FAILED latest question: the question stays, the fixed message and an accessible Retry are shown", async () => {
    show([question("q1", "What is paging?", { state: "failed", error: QUESTION_FAILED_MESSAGE })]);
    expect(screen.getByText("What is paging?")).toBeInTheDocument();
    const status = screen.getByTestId("question-status");
    expect(within(status).getByText(QUESTION_FAILED_MESSAGE)).toBeInTheDocument();
    const retry = within(status).getByRole("button", { name: "Retry" });

    retry.focus();
    await userEvent.setup().keyboard("{Enter}");

    expect(regenerateMock).toHaveBeenCalledTimes(1); // re-asks the SAME stored question
    expect(sendMessageMock).not.toHaveBeenCalled(); // never a second, new question
  });

  it("a STOPPED question shows its verified partial text as an INCOMPLETE answer (not as an answer bubble) and offers 'Ask again'", async () => {
    show([question("q1", "What is a deadlock?", { state: "stopped", partialAnswer: "Deadlock needs four conditions" })]);
    const status = screen.getByTestId("question-status");
    expect(within(status).getByText("Incomplete answer")).toBeInTheDocument();
    const partial = within(status).getByText("Deadlock needs four conditions");
    expect(partial.closest(".bg-muted")).toBeNull(); // never styled as a real (complete) answer bubble
    expect(within(status).getByText("This answer was stopped before it finished.")).toBeInTheDocument();
    expect(within(status).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    await userEvent.setup().click(within(status).getByRole("button", { name: "Ask again" }));
    expect(regenerateMock).toHaveBeenCalledTimes(1);
  });

  it("an INTERRUPTED question (server request gone) offers Retry", () => {
    show([question("q1", "Q", { state: "interrupted" })]);
    expect(screen.getByText("This answer was interrupted before it finished.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("a question still being answered elsewhere: explained, and no retry offered (it would be refused anyway)", () => {
    show([question("q1", "Q", { state: "generating" })]);
    expect(screen.getByText(/still being answered/)).toBeInTheDocument();
    expect(within(screen.getByTestId("question-status")).queryByRole("button")).not.toBeInTheDocument();
  });

  it("an older unanswered question in the middle of history is labelled but has no Retry (only the latest can be retried)", () => {
    show([
      question("q1", "Old failed", { state: "failed", error: QUESTION_FAILED_MESSAGE }),
      question("q2", "Newer", undefined),
      answer("a2", "Newer answer"),
    ]);
    const statuses = screen.getAllByTestId("question-status");
    expect(statuses).toHaveLength(1);
    expect(within(statuses[0]).queryByRole("button")).not.toBeInTheDocument();
  });

  it("after a successful retry the status disappears: an answer now follows the question (no duplicate question)", () => {
    show([question("q1", "Q", { state: "failed", error: QUESTION_FAILED_MESSAGE }), answer("a1", "The answer.")]);
    expect(screen.queryByTestId("question-status")).not.toBeInTheDocument();
    expect(screen.getAllByText("Q")).toHaveLength(1);
  });

  it("no Retry while an answer is streaming, and none while a live error banner already offers one", () => {
    const view = show([question("q1", "Q", { state: "failed", error: QUESTION_FAILED_MESSAGE })], { status: "streaming" });
    expect(within(screen.getByTestId("question-status")).queryByRole("button")).not.toBeInTheDocument();
    view.unmount();
    show([question("q1", "Q", { state: "failed", error: QUESTION_FAILED_MESSAGE })], { error: new Error("The query service is temporarily unavailable.") });
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1); // only the live banner's
  });

  it("retrying leaves the composer draft untouched (drafts are separate from submitted questions)", async () => {
    const user = userEvent.setup();
    show([question("q1", "Submitted question", { state: "failed", error: QUESTION_FAILED_MESSAGE })]);
    await user.type(screen.getByRole("textbox", { name: "Chat message" }), "a new draft");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("a new draft");
    expect(regenerateMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });
});
