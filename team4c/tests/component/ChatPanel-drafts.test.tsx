import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Task 15 — per-conversation composer drafts through the REAL ChatPanel + useChatStream +
 * useComposerDraft, with the same dependency mocks as tests/component/ChatPanel.test.tsx (the AI SDK's
 * useChat, conversation establishment, history fetch). jsdom's localStorage is isolated per test; no
 * network, no database.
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
import { __resetComposerDraftStateForTests, draftKey, readDraft } from "@/lib/composerDrafts";

const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const USER_2 = "bbbbbbbbbbbbbbbbbbbbbbbb";
const WS = "111111111111111111111111";
const WS_2 = "222222222222222222222222";
const A = "c0000000000000000000000a";
const B = "c0000000000000000000000b";
const setMessagesMock = vi.fn();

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

const input = () => screen.getByRole("textbox", { name: "Chat message" });
const storedDraft = (conversationId: string, workspaceId = WS, userId = USER) =>
  readDraft(draftKey({ userId, workspaceId }, conversationId)!);

function renderPanel(workspaceId = WS) {
  const utils = render(<ChatPanel workspaceId={workspaceId} />);
  return {
    ...utils,
    switchTo(conversationId: string | null, nextWorkspaceId = workspaceId) {
      activeConversationId = conversationId;
      utils.rerender(<ChatPanel workspaceId={nextWorkspaceId} />);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetComposerDraftStateForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: USER });
  activeConversationId = A;
  useChatMock.mockReturnValue(baseChatState());
  useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 500 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 400 });
});

describe("ChatPanel — per-conversation drafts (Task 15)", () => {
  it("keeps each conversation's draft across switches and restores it on return", async () => {
    const user = userEvent.setup();
    const panel = renderPanel();
    await user.type(input(), "question about joins");

    panel.switchTo(B);
    expect(input()).toHaveValue("");
    await user.type(input(), "question about paging");

    panel.switchTo(A);
    expect(input()).toHaveValue("question about joins");
    panel.switchTo(B);
    expect(input()).toHaveValue("question about paging");
  });

  it("New chat shows an empty input (the previous draft does not follow), and the old draft is still there", async () => {
    const user = userEvent.setup();
    const panel = renderPanel();
    await user.type(input(), "unfinished");

    panel.switchTo(null); // New chat: conversation being created
    expect(input()).toHaveValue("");
    panel.switchTo("c000000000000000000000ff"); // server assigned the permanent id
    expect(input()).toHaveValue("");
    await user.type(input(), "new conversation draft");

    panel.switchTo(A);
    expect(input()).toHaveValue("unfinished");
    panel.switchTo("c000000000000000000000ff");
    expect(input()).toHaveValue("new conversation draft");
    expect(storedDraft("c000000000000000000000ff")).toBe("new conversation draft");
  });

  it("sending clears only this conversation's draft; the message is sent once and never comes back as a draft", async () => {
    const user = userEvent.setup();
    const panel = renderPanel();
    panel.switchTo(B);
    await user.type(input(), "B is untouched");
    panel.switchTo(A);
    await user.type(input(), "What is 3NF?{Enter}");

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(input()).toHaveValue("");
    expect(storedDraft(A)).toBe("");
    expect(storedDraft(B)).toBe("B is untouched");

    panel.switchTo(B);
    expect(input()).toHaveValue("B is untouched");
    panel.switchTo(A);
    expect(input()).toHaveValue("");
  });

  it("manually clearing the input removes the stored draft", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(input(), "temporary");
    await user.clear(input());
    expect(input()).toHaveValue("");
    expect(storedDraft(A)).toBe("");
    expect(localStorage.getItem(draftKey({ userId: USER, workspaceId: WS }, A)!)).toBeNull();
  });

  it("a draft survives remounting ChatPanel (page refresh)", async () => {
    const user = userEvent.setup();
    const first = renderPanel();
    await user.type(input(), "still here after refresh");
    first.unmount();
    renderPanel();
    expect(input()).toHaveValue("still here after refresh");
  });

  it("switching workspace never shows the other workspace's drafts", async () => {
    const user = userEvent.setup();
    const panel = renderPanel(WS);
    await user.type(input(), "workspace one draft");

    panel.switchTo(null, WS_2);
    expect(input()).toHaveValue("");
    panel.switchTo(B, WS_2);
    expect(input()).toHaveValue("");

    panel.switchTo(A, WS);
    expect(input()).toHaveValue("workspace one draft");
  });

  it("logout clears drafts; the next user on this browser sees none of them", async () => {
    const user = userEvent.setup();
    const panel = renderPanel();
    await user.type(input(), "user one's private draft");

    act(() => useAppStore.getState().logout());
    expect(input()).toHaveValue("");
    panel.unmount();
    expect(Object.keys(localStorage).filter((k) => k.startsWith("educopilot.composerDraft."))).toEqual([]);

    act(() => useAppStore.getState().setSession({ userId: USER_2 }));
    renderPanel();
    expect(input()).toHaveValue("");
  });

  it("malformed stored data does not crash the chat", () => {
    localStorage.setItem(draftKey({ userId: USER, workspaceId: WS }, A)!, "]]not json[[");
    renderPanel();
    expect(input()).toHaveValue("");
    expect(input()).toBeEnabled();
  });

  it("storage unavailable / quota exceeded does not crash the chat; sending still works", async () => {
    // Only draft writes fail here: the app store's own zustand `persist` writes (key "app-store") are
    // pre-existing behaviour outside this task and are left working.
    const realSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith("educopilot.composerDraft.")) throw new DOMException("full", "QuotaExceededError");
      return realSetItem.call(this, k, v);
    });
    try {
      const user = userEvent.setup();
      const panel = renderPanel();
      await user.type(input(), "typed with a full disk");
      panel.switchTo(B); // forces a flush -> quota error, swallowed
      panel.switchTo(A);
      expect(input()).toHaveValue("typed with a full disk"); // still the newest known text in this page
      await user.type(input(), "{Enter}");
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
      expect(input()).toHaveValue("");
    } finally {
      setItem.mockRestore();
    }
  });

  it("streaming and Stop Generation are unaffected; a draft in another conversation is untouched by streaming", async () => {
    const user = userEvent.setup();
    const panel = renderPanel();
    panel.switchTo(B);
    await user.type(input(), "draft in B");
    panel.switchTo(A);

    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    panel.switchTo(A);
    expect(input()).toBeDisabled();
    const stopButton = screen.getByRole("button", { name: "Stop generating" });
    await user.click(stopButton);
    expect(stopMock).toHaveBeenCalledTimes(1);

    useChatMock.mockReturnValue(baseChatState());
    panel.switchTo(B);
    expect(input()).toHaveValue("draft in B");
  });

  it("without a known user (session not loaded) the input works in memory and nothing is persisted", async () => {
    act(() => useAppStore.getState().logout());
    const user = userEvent.setup();
    renderPanel();
    await user.type(input(), "anonymous typing");
    expect(input()).toHaveValue("anonymous typing");
    expect(Object.keys(localStorage).filter((k) => k.startsWith("educopilot.composerDraft."))).toEqual([]);
  });
});
