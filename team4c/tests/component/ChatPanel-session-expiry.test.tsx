import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Task 17 — expiry while chatting, through the REAL ChatPanel + useChatStream (same dependency mocks as
 * tests/component/ChatPanel.test.tsx): an in-flight answer is stopped once, nothing is re-sent, the
 * previous user's draft is gone, and after signing in again (fresh page) chat works normally.
 */

vi.mock("next-auth/react", () => ({ signOut: vi.fn() }));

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
import { __resetSessionExpiryForTests, handleSessionExpired, installSessionExpiryFetchObserver, sessionExpiryDeps } from "@/lib/sessionExpiry";

const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const USER_2 = "bbbbbbbbbbbbbbbbbbbbbbbb";
const WS = "111111111111111111111111";
const A = "c0000000000000000000000a";
const setMessagesMock = vi.fn();
let navigate: ReturnType<typeof vi.fn>;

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

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetComposerDraftStateForTests();
  __resetSessionExpiryForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: USER });
  activeConversationId = A;
  navigate = vi.fn();
  sessionExpiryDeps.navigate = navigate as unknown as (url: string) => void;
  sessionExpiryDeps.signOut = vi.fn(async () => undefined) as unknown as typeof sessionExpiryDeps.signOut;
  sessionExpiryDeps.currentPath = () => `/workspace/${WS}`;
  useChatMock.mockReturnValue(baseChatState());
  useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 500 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 400 });
});
afterEach(() => {
  __resetSessionExpiryForTests();
  vi.unstubAllGlobals();
});

describe("ChatPanel — session expiry (Task 17)", () => {
  it("an answer streaming when the session expires is stopped exactly once; the message is never re-sent", async () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    render(<ChatPanel workspaceId={WS} />);
    expect(sendMessageMock).not.toHaveBeenCalled();

    await act(async () => {
      await Promise.all([handleSessionExpired(), handleSessionExpired()]);
    });

    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().chat.isStreaming).toBe(false);
  });

  it("the chat request itself answering the session 401 triggers recovery without any retry", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "Unauthorized." }), { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    installSessionExpiryFetchObserver();
    render(<ChatPanel workspaceId={WS} />);

    // What DefaultChatTransport does on send: one POST /api/chat (simulated directly; useChat is mocked).
    await act(async () => {
      await fetch("/api/chat", { method: "POST", body: "{}" });
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(fetchMock).toHaveBeenCalledTimes(1); // no automatic re-submission
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("when idle, expiry stops nothing (no spurious stop call) and clears the user's unsent draft", async () => {
    const user = userEvent.setup();
    render(<ChatPanel workspaceId={WS} />);
    await user.type(input(), "half-written question");

    await act(async () => {
      await handleSessionExpired();
    });

    expect(stopMock).not.toHaveBeenCalled();
    expect(input()).toHaveValue("");
    expect(readDraft(draftKey({ userId: USER, workspaceId: WS }, A)!)).toBe("");
  });

  it("after signing in again (fresh page, another user), only the new user's state exists and sending works once", async () => {
    const user = userEvent.setup();
    const first = render(<ChatPanel workspaceId={WS} />);
    await user.type(input(), "old user's draft");
    await act(async () => {
      await handleSessionExpired();
    });
    first.unmount();

    // The browser navigated to /login and back: a fresh page for the new user.
    __resetSessionExpiryForTests();
    act(() => useAppStore.getState().setSession({ userId: USER_2 }));
    render(<ChatPanel workspaceId={WS} />);
    expect(input()).toHaveValue("");
    await user.type(input(), "new user's question{Enter}");

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(input()).toHaveValue("");
  });
});
