import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Tests ChatPanel's rendering/interaction logic with @ai-sdk/react's
 * useChat mocked — no real network call, no real streaming. The actual
 * streaming behavior (real SSE bytes) is covered separately in
 * tests/unit/chat-api.test.ts, which exercises the real AI SDK streaming
 * primitives server-side. This file verifies the UI reacts correctly to
 * whatever useChat reports (empty state, streaming state, error+retry,
 * disabled submit) — the two together cover the full client+server path.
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
vi.mock("@/hooks/useActiveConversation", () => ({
  useActiveConversation: () => "conv-established-1",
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

const setMessagesMock = vi.fn();

function baseChatState(overrides: Partial<ReturnType<typeof useChatMock>> = {}) {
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

beforeEach(() => {
  vi.clearAllMocks();
  useChatMock.mockReturnValue(baseChatState());
  useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });

  // @tanstack/react-virtual measures the scroll container's real layout
  // size via `offsetWidth`/`offsetHeight` (confirmed by reading
  // node_modules/@tanstack/virtual-core/dist/esm/index.js's getRect()
  // directly, not assumed) to decide which rows are "visible." jsdom does
  // not compute real layout, so both report 0 by default and the
  // virtualizer correctly — per its own logic — renders zero rows. This
  // is the standard, documented way to test virtualized lists under
  // jsdom, not a workaround for a bug in the component.
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    value: 500,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    value: 400,
  });
});

describe("ChatPanel", () => {
  it("shows the empty state when there are no messages", () => {
    render(<ChatPanel workspaceId="ws-1" />);
    expect(
      screen.getByText("Ask questions about your uploaded course material and learn faster.")
    ).toBeInTheDocument();
  });

  it("renders user and assistant messages with their text content", () => {
    useChatMock.mockReturnValue(
      baseChatState({
        messages: [
          { id: "m1", role: "user", parts: [{ type: "text", text: "What is normalization?" }] },
          {
            id: "m2",
            role: "assistant",
            parts: [{ type: "text", text: "Normalization reduces redundancy." }],
          },
        ],
      })
    );

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("What is normalization?")).toBeInTheDocument();
    expect(screen.getByText("Normalization reduces redundancy.")).toBeInTheDocument();
  });

  it("submitting the form calls sendMessage with the typed text and clears the input", async () => {
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    const input = screen.getByLabelText("Chat message");
    await user.type(input, "What is normalization?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(sendMessageMock).toHaveBeenCalledWith({ text: "What is normalization?" });
    expect(input).toHaveValue("");
  });

  it("does not submit an empty/whitespace-only message", async () => {
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    await user.type(screen.getByLabelText("Chat message"), "   ");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("shows a loading indicator and disables input/submit while streaming — Requirement 2.3", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Thinking…")).toBeInTheDocument();
    expect(screen.getByLabelText("Chat message")).toBeDisabled();
    // Task 12: while streaming, Send is replaced by an enabled Stop button,
    // so a new message still cannot be submitted (input disabled, no Send).
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop generating" })).toBeEnabled();
  });

  it(
    "Stage 2 — shows a reassuring 'still working' message once a stream has been running a while, without hiding the original Thinking… indicator",
    async () => {
      vi.useFakeTimers();
      try {
        useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));

        render(<ChatPanel workspaceId="ws-1" />);
        expect(screen.getByText("Thinking…")).toBeInTheDocument();
        expect(screen.queryByText(/still working/i)).not.toBeInTheDocument();

        await act(async () => {
          vi.advanceTimersByTime(15_000);
        });

        expect(screen.getByText("Thinking…")).toBeInTheDocument(); // still there, not replaced
        expect(screen.getByText(/still working/i)).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("Stage 2 — never shows the 'still working' message before the threshold elapses", async () => {
    vi.useFakeTimers();
    try {
      useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));

      render(<ChatPanel workspaceId="ws-1" />);

      await act(async () => {
        vi.advanceTimersByTime(14_000);
      });

      expect(screen.queryByText(/still working/i)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stage 2 — clears the 'still working' message once streaming finishes, and a later stream starts its own fresh timer", async () => {
    vi.useFakeTimers();
    try {
      useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
      const { rerender } = render(<ChatPanel workspaceId="ws-1" />);

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      expect(screen.getByText(/still working/i)).toBeInTheDocument();

      useChatMock.mockReturnValue(baseChatState({ status: "ready" }));
      rerender(<ChatPanel workspaceId="ws-1" />);
      expect(screen.queryByText(/still working/i)).not.toBeInTheDocument();

      // A brand new stream must not inherit the previous one's elapsed
      // time -- confirms the timer genuinely resets per stream rather
      // than the flag simply never being cleared.
      useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
      rerender(<ChatPanel workspaceId="ws-1" />);
      expect(screen.queryByText(/still working/i)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-enables input once streaming completes — Requirement 2.4", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "ready" }));
    render(<ChatPanel workspaceId="ws-1" />);
    expect(screen.getByLabelText("Chat message")).not.toBeDisabled();
  });

  it("shows an inline error with a retry button on failure, and retry calls regenerate — Requirement 2.5", async () => {
    useChatMock.mockReturnValue(
      baseChatState({ error: new Error("Stream disconnected.") })
    );
    const user = userEvent.setup();

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Stream disconnected.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(clearErrorMock).toHaveBeenCalled();
    expect(regenerateMock).toHaveBeenCalled();
  });
});

/**
 * Requirement 2.6 — "scrollback through previous messages without
 * performance degradation for up to 500 messages," implemented via
 * virtualization (Accion Labs Implementation Plan Task 2.1: "Build
 * message list with virtual scrolling support for 500+ messages").
 *
 * These tests verify the actual behavior the requirement cares about —
 * correct order, bounded DOM footprint, scrollability, and that new/
 * streaming messages still work — not merely that "500 messages can be
 * placed in an array."
 */
describe("ChatPanel — Requirement 2.6 (500-message virtualization)", () => {
  function makeMessages(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      parts: [{ type: "text", text: `Message number ${i}` }],
    }));
  }

  it("renders a 500-message conversation with messages in correct chronological order", () => {
    useChatMock.mockReturnValue(baseChatState({ messages: makeMessages(500) }));

    render(<ChatPanel workspaceId="ws-1" />);

    // The virtualizer only mounts rows near the scroll position (top, by
    // default, before any scroll/streaming-triggered scrollToIndex runs),
    // so early messages are what should be present and in order.
    const rendered = screen.getAllByText(/^Message number \d+$/).map((el) => el.textContent);
    const indices = rendered.map((text) => Number(text?.replace("Message number ", "")));
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1]);
    }
  });

  it("does NOT mount a DOM node per message for a 500-message conversation — the actual virtualization mechanism", () => {
    useChatMock.mockReturnValue(baseChatState({ messages: makeMessages(500) }));

    render(<ChatPanel workspaceId="ws-1" />);

    // If this were unvirtualized, exactly 500 message nodes would be in
    // the DOM. The whole point of Task 2.1's "virtual scrolling" is that
    // far fewer are mounted at once, regardless of total message count —
    // this is the mechanism that actually prevents performance
    // degradation, not an incidental test detail.
    const rendered = screen.getAllByText(/^Message number \d+$/);
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(100);
  });

  it("keeps the message list container scrollable with a 500-message conversation", () => {
    useChatMock.mockReturnValue(baseChatState({ messages: makeMessages(500) }));

    const { container } = render(<ChatPanel workspaceId="ws-1" />);

    const scrollContainer = container.querySelector(".overflow-y-auto");
    expect(scrollContainer).toBeInTheDocument();
    // The virtualizer's total-size element reflects all 500 messages'
    // estimated/measured height, not just the mounted subset — this is
    // what makes the scrollbar reflect the true conversation length.
    const sizedElement = scrollContainer?.querySelector("ul");
    const totalHeight = Number(sizedElement?.getAttribute("style")?.match(/height: (\d+)/)?.[1]);
    expect(totalHeight).toBeGreaterThan(500 * 40); // well over a single screen's worth
  });

  it("still shows a newly appended message correctly in a long conversation", () => {
    const messages501 = [...makeMessages(500), {
      id: "m500",
      role: "user",
      parts: [{ type: "text", text: "The newest message" }],
    }];
    useChatMock.mockReturnValue(baseChatState({ messages: messages501 }));

    const { container } = render(<ChatPanel workspaceId="ws-1" />);

    // jsdom does not fire native "scroll" events from a programmatic
    // scrollTop/scrollTo() write (a documented jsdom limitation, not a
    // bug in the virtualizer or this component) — @tanstack/react-virtual
    // tracks scroll position via exactly that native event
    // (confirmed by reading virtual-core's observeElementOffset directly),
    // so the auto-scroll-to-newest effect's real effect has to be
    // simulated manually here the same way a real scroll would trigger it.
    const scrollContainer = container.querySelector(".overflow-y-auto") as HTMLElement;
    scrollContainer.scrollTop = 999999;
    act(() => {
      scrollContainer.dispatchEvent(new Event("scroll"));
    });

    expect(screen.getByText("The newest message")).toBeInTheDocument();
  });

  it("still renders incremental streaming token updates correctly within a long conversation", () => {
    const streamingMessages = [
      ...makeMessages(500),
      { id: "m500", role: "assistant", parts: [{ type: "text", text: "Partial resp" }] },
    ];
    const { container, rerender } = render(<ChatPanel workspaceId="ws-1" />);
    useChatMock.mockReturnValue(baseChatState({ messages: streamingMessages, status: "streaming" }));
    rerender(<ChatPanel workspaceId="ws-1" />);

    const scrollContainer = container.querySelector(".overflow-y-auto") as HTMLElement;
    scrollContainer.scrollTop = 999999;
    act(() => {
      scrollContainer.dispatchEvent(new Event("scroll"));
    });

    expect(screen.getByText("Partial resp")).toBeInTheDocument();

    // Simulate the next streamed token arriving — same message id, more text.
    const updatedMessages = [
      ...makeMessages(500),
      { id: "m500", role: "assistant", parts: [{ type: "text", text: "Partial response now longer" }] },
    ];
    useChatMock.mockReturnValue(baseChatState({ messages: updatedMessages, status: "streaming" }));
    rerender(<ChatPanel workspaceId="ws-1" />);
    act(() => {
      scrollContainer.dispatchEvent(new Event("scroll"));
    });

    expect(screen.getByText("Partial response now longer")).toBeInTheDocument();
    expect(screen.queryByText("Partial resp")).not.toBeInTheDocument();
  });

  it("still works correctly for a normal short conversation (not just the 500-message case)", () => {
    useChatMock.mockReturnValue(baseChatState({ messages: makeMessages(3) }));

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Message number 0")).toBeInTheDocument();
    expect(screen.getByText("Message number 1")).toBeInTheDocument();
    expect(screen.getByText("Message number 2")).toBeInTheDocument();
  });
});

describe("ChatPanel — Source Attribution rendering (Requirement 3.1)", () => {
  it("renders multiple citations alongside an assistant message without altering the message text", () => {
    useChatMock.mockReturnValue(
      baseChatState({
        messages: [
          {
            id: "m1",
            role: "assistant",
            parts: [
              { type: "text", text: "Normalization reduces redundancy." },
              {
                type: "data-citations",
                data: [
                  {
                    type: "video_timestamp",
                    sourceFile: "Lecture12.mp4",
                    fileId: "file-1",
                    location: 155,
                    label: "Lecture12.mp4 at 155s",
                  },
                  {
                    type: "pdf_page",
                    sourceFile: "Notes.pdf",
                    fileId: "file-2",
                    location: 12,
                    label: "Notes.pdf, page 12",
                    fileUrl: "https://example.test/notes.pdf",
                  },
                ],
              },
            ],
          },
        ],
      })
    );

    render(<ChatPanel workspaceId="ws-1" />);

    // Normal message text renders exactly as before.
    expect(screen.getByText("Normalization reduces redundancy.")).toBeInTheDocument();
    // Both citations render as separate clickable elements.
    expect(screen.getByRole("button", { name: /Lecture12\.mp4/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Notes\.pdf/ })).toBeInTheDocument();
  });

  it("renders a message with no citations exactly as before (no empty attribution row)", () => {
    useChatMock.mockReturnValue(
      baseChatState({
        messages: [
          { id: "m1", role: "assistant", parts: [{ type: "text", text: "Plain answer, no sources." }] },
        ],
      })
    );

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Plain answer, no sources.")).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: /\.mp4|\.pdf/ })).toHaveLength(0);
  });
});

describe("ChatPanel — Requirement 8.1 (visible queued-message notification)", () => {
  it("shows a queued notification when the offline queue has a message, and none when it's empty", async () => {
    const { useAppStore } = await import("@/store/appStore");
    useAppStore.getState().clearOfflineQueue();
    useAppStore.getState().enqueueOfflineMessage({
      id: "q1",
      text: "queued question",
      workspaceId: "ws-1",
      conversationId: "conv-1",
      videoTimestamp: null,
      queuedAt: new Date(),
    });

    render(<ChatPanel workspaceId="ws-1" />);

    expect(
      screen.getByText("Message queued — it will send when you're back online.")
    ).toBeInTheDocument();

    act(() => {
      useAppStore.getState().clearOfflineQueue();
    });
  });

  it("does not show a queued notification when the offline queue is empty", async () => {
    const { useAppStore } = await import("@/store/appStore");
    useAppStore.getState().clearOfflineQueue();

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByText(/queued/i)).not.toBeInTheDocument();
  });
});

describe("ChatPanel — restoring a selected conversation (Step 6)", () => {
  it("shows a loading state, not the empty-conversation prompt, while a conversation's history is still loading", () => {
    useConversationMessagesMock.mockReturnValue({ initialMessages: undefined, isLoading: true, isError: false });
    useChatMock.mockReturnValue(baseChatState({ messages: [] }));

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Loading conversation…")).toBeInTheDocument();
    expect(screen.queryByText("Ask your AI tutor")).not.toBeInTheDocument();
  });

  it("shows the real empty-conversation prompt once loading finishes and there is genuinely no history", () => {
    useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });
    useChatMock.mockReturnValue(baseChatState({ messages: [] }));

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByText("Loading conversation…")).not.toBeInTheDocument();
    expect(screen.getByText("Ask your AI tutor")).toBeInTheDocument();
  });

  it("does not show a loading state once restored messages are already present", () => {
    // Restoration-race fix: "restoring" now means "not yet seeded", so the
    // restored history is what is supplied here (previously this mocked
    // `initialMessages: undefined` with messages already present, a state
    // the seeding gate no longer allows).
    const restored = [{ id: "m1", role: "assistant", parts: [{ type: "text", text: "Restored answer" }] }];
    useConversationMessagesMock.mockReturnValue({ initialMessages: restored, isLoading: false, isError: false });
    useChatMock.mockReturnValue(baseChatState({ messages: restored }));

    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Restored answer")).toBeInTheDocument();
    expect(screen.queryByText("Loading conversation…")).not.toBeInTheDocument();
  });
});

/**
 * Step 3 — draft display. ChatPanel runs the REAL useChatStream; the options
 * it passes to the mocked useChat are captured so the real `onData` callback
 * can deliver transient `data-draft` parts exactly as the AI SDK would.
 */
describe("ChatPanel — Step 3 draft display", () => {
  type ChatOptions = { onData: (part: { type: string; id?: string; data: unknown }) => void };

  function latestChatOptions(): ChatOptions {
    return useChatMock.mock.calls.at(-1)?.[0] as ChatOptions;
  }

  function deliverDraft(text: string) {
    act(() => latestChatOptions().onData({ type: "data-draft", id: "conv-established-1#0::request-1", data: { delta: text } }));
  }

  const userTurn = { id: "u1", role: "user", parts: [{ type: "text", text: "What is a deadlock?" }] };
  const emptyAssistant = { id: "a1", role: "assistant", parts: [{ type: "text", text: "" }] };
  const verifiedCitation = {
    type: "pdf_page",
    sourceFile: "Notes.pdf",
    fileId: "file-2",
    location: 12,
    label: "Notes.pdf, page 12",
    fileUrl: "https://example.test/notes.pdf",
  };

  it("shows the draft under the 'Drafting — verifying sources…' label, without citation markers or chips", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    render(<ChatPanel workspaceId="ws-1" />);

    deliverDraft("A deadlock is a circular wait [1] between processes [C2]");

    expect(screen.getByText("Drafting — verifying sources…")).toBeInTheDocument();
    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
    const draft = screen.getByTestId("draft-answer");
    expect(draft).toHaveTextContent("A deadlock is a circular wait between processes");
    expect(draft.textContent).not.toMatch(/\[/);
    expect(draft).toHaveAttribute("aria-live", "off");
    expect(draft.className).not.toContain("bg-muted");
    expect(screen.queryByRole("button", { name: /Notes\.pdf/ })).not.toBeInTheDocument();
  });

  it("hides a citation marker that is still being typed at the end of the draft", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    render(<ChatPanel workspaceId="ws-1" />);

    deliverDraft("A deadlock is a circular wait [");

    expect(screen.getByTestId("draft-answer").textContent).toBe("A deadlock is a circular wait");
  });

  it("shows 'Thinking…' (no draft area) while streaming with no draft", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Thinking…")).toBeInTheDocument();
    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
  });

  it("replaces the draft entirely once verified answer text arrives", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("Provisional wording");
    expect(screen.getByTestId("draft-answer")).toBeInTheDocument();

    useChatMock.mockReturnValue(
      baseChatState({
        status: "streaming",
        messages: [userTurn, { id: "a1", role: "assistant", parts: [{ type: "text", text: "Verified wording." }] }],
      })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
    expect(screen.queryByText("Provisional wording")).not.toBeInTheDocument();
    expect(screen.getByText("Verified wording.")).toBeInTheDocument();
  });

  it("shows citation chips only for the verified message, never alongside a draft", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("Provisional wording [1]");
    expect(screen.queryByRole("button", { name: /Notes\.pdf/ })).not.toBeInTheDocument();

    useChatMock.mockReturnValue(
      baseChatState({
        status: "ready",
        messages: [
          userTurn,
          {
            id: "a1",
            role: "assistant",
            parts: [
              { type: "text", text: "Verified wording [1]." },
              { type: "data-citations", data: [verifiedCitation] },
            ],
          },
        ],
      })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Notes\.pdf/ })).toBeInTheDocument();
  });

  it("a withheld answer replaces the draft", () => {
    const withheld = "The available documents do not provide enough context to answer this question.";
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("A confident but unsupported answer");

    useChatMock.mockReturnValue(
      baseChatState({
        status: "ready",
        messages: [userTurn, { id: "a1", role: "assistant", parts: [{ type: "text", text: withheld }] }],
      })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByText("A confident but unsupported answer")).not.toBeInTheDocument();
    expect(screen.getByText(withheld)).toBeInTheDocument();
  });

  it("an error clears the draft and shows the error with Retry", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("Provisional wording");

    useChatMock.mockReturnValue(
      baseChatState({ status: "error", error: new Error("The query service is temporarily unavailable."), messages: [userTurn, emptyAssistant] })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("an abort or a stream that ends without done (chat back to ready, no verified text) leaves no draft", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("Provisional wording");

    useChatMock.mockReturnValue(baseChatState({ status: "ready", messages: [userTurn, emptyAssistant] }));
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
    expect(screen.queryByText("Provisional wording")).not.toBeInTheDocument();
  });
});

/**
 * Browser-verification defect 1 — an assistant message exists as soon as its
 * stream starts, before any verified text. ChatPanel used to render an empty
 * grey `rounded-lg bg-muted` bubble for it: visible above the draft area while
 * drafting, and left above the error after a mid-stream failure. An assistant
 * message with no text now renders no bubble; the bubble appears (with the same
 * E2E-contract classes) once verified text exists. Covered for drafts on and off.
 */
describe("ChatPanel — no empty assistant bubble before verified text", () => {
  type ChatOptions = { onData: (part: { type: string; id?: string; data: unknown }) => void };
  const userTurn = { id: "u1", role: "user", parts: [{ type: "text", text: "What is a deadlock?" }] };
  const emptyAssistant = { id: "a1", role: "assistant", parts: [{ type: "text", text: "" }] };
  const partlessAssistant = { id: "a1", role: "assistant", parts: [] };

  function deliverDraft(text: string) {
    const options = useChatMock.mock.calls.at(-1)?.[0] as ChatOptions;
    act(() => options.onData({ type: "data-draft", id: "conv-established-1#0::request-1", data: { delta: text } }));
  }

  function assistantBubbles(container: HTMLElement) {
    return container.querySelectorAll(".rounded-lg.bg-muted");
  }

  it("drafts ON: while drafting, only the draft area shows — no empty assistant bubble above it", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { container } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("Provisional wording");

    expect(screen.getByTestId("draft-answer")).toHaveTextContent("Provisional wording");
    expect(assistantBubbles(container)).toHaveLength(0);
    expect(screen.getByText("What is a deadlock?")).toBeInTheDocument();
  });

  it("drafts OFF: while 'Thinking…' with an assistant message that has no text (or no parts), no empty bubble", () => {
    for (const assistant of [emptyAssistant, partlessAssistant]) {
      useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, assistant] }));
      const { container, unmount } = render(<ChatPanel workspaceId="ws-1" />);

      expect(screen.getByText("Thinking…")).toBeInTheDocument();
      expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
      expect(assistantBubbles(container)).toHaveLength(0);
      unmount();
    }
  });

  it("the bubble appears, with its E2E-contract classes, once verified text arrives (drafts on)", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { container, rerender } = render(<ChatPanel workspaceId="ws-1" />);
    deliverDraft("Provisional wording");
    expect(assistantBubbles(container)).toHaveLength(0);

    useChatMock.mockReturnValue(
      baseChatState({
        status: "ready",
        messages: [userTurn, { id: "a1", role: "assistant", parts: [{ type: "text", text: "Verified wording." }] }],
      })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    const bubbles = assistantBubbles(container);
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toHaveTextContent("Verified wording.");
    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
  });

  it.each([
    { label: "drafts ON", withDraft: true },
    { label: "drafts OFF", withDraft: false },
  ])("$label: a mid-stream error leaves no empty bubble — only the error with Retry", ({ withDraft }) => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { container, rerender } = render(<ChatPanel workspaceId="ws-1" />);
    if (withDraft) deliverDraft("Provisional wording");

    useChatMock.mockReturnValue(
      baseChatState({ status: "error", error: new Error("The query service is temporarily unavailable."), messages: [userTurn, emptyAssistant] })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(assistantBubbles(container)).toHaveLength(0);
    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
    expect(screen.getByText("The query service is temporarily unavailable.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it.each([
    { label: "drafts ON", withDraft: true },
    { label: "drafts OFF", withDraft: false },
  ])("$label: an abort (back to ready with no verified text) leaves no empty bubble and no draft", ({ withDraft }) => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [userTurn, emptyAssistant] }));
    const { container, rerender } = render(<ChatPanel workspaceId="ws-1" />);
    if (withDraft) deliverDraft("Provisional wording");

    useChatMock.mockReturnValue(baseChatState({ status: "ready", messages: [userTurn, emptyAssistant] }));
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(assistantBubbles(container)).toHaveLength(0);
    expect(screen.queryByTestId("draft-answer")).not.toBeInTheDocument();
    expect(screen.getByText("What is a deadlock?")).toBeInTheDocument();
  });

  it("an earlier completed answer keeps its bubble while the next request is still empty", () => {
    const earlier = [
      { id: "u0", role: "user", parts: [{ type: "text", text: "Earlier question" }] },
      { id: "a0", role: "assistant", parts: [{ type: "text", text: "Earlier verified answer." }] },
    ];
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [...earlier, userTurn, emptyAssistant] }));
    const { container } = render(<ChatPanel workspaceId="ws-1" />);

    const bubbles = assistantBubbles(container);
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toHaveTextContent("Earlier verified answer.");
  });
});

/**
 * Restoration-race fix — sending controls follow history readiness. Seeding
 * a conversation's history replaces the message list, so the input, send
 * button and suggestion chips stay disabled until it has happened.
 */
describe("ChatPanel — sending controls wait for history restoration", () => {
  const chips = () => screen.getAllByRole("button").filter((button) => button.closest('[aria-label="Suggested questions"]'));

  it("disables the input and send button while history is loading, and a submit cannot send", async () => {
    useConversationMessagesMock.mockReturnValue({ initialMessages: undefined, isLoading: true, isError: false });
    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Loading conversation…")).toBeInTheDocument();
    expect(screen.getByLabelText("Chat message")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    // Chips are not offered at all until the conversation is known to be empty.
    expect(screen.queryByRole("group", { name: "Suggested questions" })).not.toBeInTheDocument();

    act(() => {
      screen.getByRole("button", { name: "Send" }).closest("form")!.requestSubmit();
    });
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("enables input, send and chips as soon as the history is restored, and the first send goes through", async () => {
    const user = userEvent.setup();
    useConversationMessagesMock.mockReturnValue({ initialMessages: undefined, isLoading: true, isError: false });
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    expect(screen.getByLabelText("Chat message")).toBeDisabled();

    useConversationMessagesMock.mockReturnValue({ initialMessages: [], isLoading: false, isError: false });
    rerender(<ChatPanel workspaceId="ws-1" />);

    const input = screen.getByLabelText("Chat message");
    expect(input).toBeEnabled();
    expect(chips().length).toBeGreaterThan(0);
    chips().forEach((chip) => expect(chip).toBeEnabled());

    await user.type(input, "First question");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: "First question" });
  });

  it("a suggestion chip sends once history is restored", async () => {
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    await user.click(screen.getByRole("button", { name: "Summarize the material" }));
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: "Summarize the main points of this material." });
  });

  it("a failed history request does not leave sending disabled", () => {
    useConversationMessagesMock.mockReturnValue({ initialMessages: undefined, isLoading: false, isError: true });
    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByText("Loading conversation…")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Chat message")).toBeEnabled();
    chips().forEach((chip) => expect(chip).toBeEnabled());
  });

  it("chips are disabled while a response is streaming", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming", messages: [] }));
    render(<ChatPanel workspaceId="ws-1" />);

    expect(chips().length).toBeGreaterThan(0);
    chips().forEach((chip) => expect(chip).toBeDisabled());
    expect(screen.getByLabelText("Chat message")).toBeDisabled();
  });
});

// Task 7 (browser E2E): axe reported scrollable-region-focusable on the chat scroll area (the empty chat has
// nothing focusable, so keyboard users could not scroll it). It is now a named, focusable region.
describe("ChatPanel — keyboard-scrollable message region", () => {
  it("exposes the scroll area as a focusable region named 'Message list' (distinct from the 'Chat message' input)", () => {
    render(<ChatPanel workspaceId="ws-1" />);
    const region = screen.getByRole("region", { name: "Message list" });
    expect(region).toHaveAttribute("tabindex", "0");
    region.focus();
    expect(region).toHaveFocus();
    // Regression found in the browser run: "Chat messages" also matched label queries for the
    // "Chat message" input. Exactly one element may carry a label containing "Chat message".
    expect(screen.getAllByLabelText(/chat message/i)).toHaveLength(1);
  });
});

/**
 * Task 12 — Stop generation. useChat is mocked (as everywhere in this
 * file); `stop` is the installed AI SDK's own `useChat().stop`, which the
 * real Chat implements by aborting the request's AbortController and then
 * calling onFinish with `isAbort: true` and status "ready" (never onError).
 * The tests drive exactly that sequence through the options ChatPanel's
 * hook passed to useChat.
 */
describe("ChatPanel — Stop generation (Task 12)", () => {
  type UseChatOptions = { onFinish: (finished: Record<string, unknown>) => void };
  const latestOptions = () => useChatMock.mock.calls[useChatMock.mock.calls.length - 1][0] as UseChatOptions;

  /** What the real Chat reports when the student's Stop aborts the request. */
  function finishAborted(question = "What is paging?") {
    act(() => {
      latestOptions().onFinish({
        message: { role: "assistant", parts: [] },
        messages: [
          { role: "user", parts: [{ type: "text", text: question }] },
          { role: "assistant", parts: [] },
        ],
        isAbort: true,
        isError: false,
        isDisconnect: false,
      });
    });
  }

  it("shows a Stop button instead of Send while a response is streaming", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    render(<ChatPanel workspaceId="ws-1" />);

    const stopButton = screen.getByRole("button", { name: "Stop generating" });
    expect(stopButton).toBeEnabled();
    expect(stopButton).toHaveAttribute("type", "button");
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("also offers Stop while the request is submitted but no text has arrived yet", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "submitted" }));
    render(<ChatPanel workspaceId="ws-1" />);
    expect(screen.getByRole("button", { name: "Stop generating" })).toBeEnabled();
  });

  it("has no Stop button when nothing is generating (ready, or after an error)", () => {
    const { unmount } = render(<ChatPanel workspaceId="ws-1" />);
    expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    unmount();

    useChatMock.mockReturnValue(baseChatState({ status: "error", error: new Error("Stream disconnected.") }));
    render(<ChatPanel workspaceId="ws-1" />);
    expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument();
  });

  it("clicking Stop calls useChat().stop exactly once, even when clicked repeatedly", async () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    await user.click(screen.getByRole("button", { name: "Stop generating" }));
    expect(stopMock).toHaveBeenCalledTimes(1);

    // Still streaming while the abort settles: the button now reads
    // "Stopping…" and is disabled, so further clicks do nothing.
    const stopping = screen.getByRole("button", { name: "Stopping…" });
    expect(stopping).toBeDisabled();
    await user.click(stopping);
    await user.dblClick(stopping);
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it("Stop is keyboard operable (Tab to it, then Enter)", async () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    const stopButton = screen.getByRole("button", { name: "Stop generating" });
    stopButton.focus();
    expect(stopButton).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it("after the stop settles: no loading state, input re-enabled, 'Response stopped' announced", async () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const user = userEvent.setup();
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    await user.click(screen.getByRole("button", { name: "Stop generating" }));

    finishAborted();
    useChatMock.mockReturnValue(
      baseChatState({
        status: "ready",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "What is paging?" }] }],
      })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /stop/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Chat message")).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(/Response stopped/);
    // Not presented as a failure: no error banner, no Retry.
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    // The student's question stays visible in the current view.
    expect(screen.getByText("What is paging?")).toBeInTheDocument();
  });

  it("Task 19: the stopped note says the question is saved and offers 'Ask again', which re-asks it via regenerate (no new message)", async () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const user = userEvent.setup();
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    await user.click(screen.getByRole("button", { name: "Stop generating" }));
    finishAborted();
    useChatMock.mockReturnValue(
      baseChatState({ status: "ready", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "What is paging?" }] }] })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByRole("status")).toHaveTextContent(/Your question is saved/);
    const askAgain = screen.getByRole("button", { name: "Ask again" });
    askAgain.focus();
    await user.keyboard("{Enter}");
    expect(regenerateMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("a new question can be sent after stopping, and the stopped note then disappears", async () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const user = userEvent.setup();
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    await user.click(screen.getByRole("button", { name: "Stop generating" }));
    finishAborted();
    useChatMock.mockReturnValue(baseChatState({ status: "ready" }));
    rerender(<ChatPanel workspaceId="ws-1" />);
    expect(screen.getByText(/Response stopped/)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Chat message"), "Next question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith({ text: "Next question" });
    expect(screen.queryByText(/Response stopped/)).not.toBeInTheDocument();
  });

  it("an abort the student did not request does not show 'Response stopped'", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    finishAborted();
    useChatMock.mockReturnValue(baseChatState({ status: "ready" }));
    rerender(<ChatPanel workspaceId="ws-1" />);
    expect(screen.queryByText(/Response stopped/)).not.toBeInTheDocument();
    expect(stopMock).not.toHaveBeenCalled();
  });

  it("a normally completed answer with citations is unaffected (no stopped note, Send back)", () => {
    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    const { rerender } = render(<ChatPanel workspaceId="ws-1" />);
    act(() => {
      latestOptions().onFinish({
        message: {
          role: "assistant",
          parts: [
            { type: "text", text: "Paging splits memory [1]." },
            { type: "data-citations", data: [{ type: "pdf_page", sourceFile: "OS.pdf", fileId: "f1", location: 4, label: "OS.pdf, page 4" }] },
          ],
        },
        isAbort: false,
        isError: false,
        isDisconnect: false,
      });
    });
    useChatMock.mockReturnValue(
      baseChatState({
        status: "ready",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "What is paging?" }] },
          {
            id: "a1",
            role: "assistant",
            parts: [
              { type: "text", text: "Paging splits memory [1]." },
              { type: "data-citations", data: [{ type: "pdf_page", sourceFile: "OS.pdf", fileId: "f1", location: 4, label: "OS.pdf, page 4" }] },
            ],
          },
        ],
      })
    );
    rerender(<ChatPanel workspaceId="ws-1" />);

    expect(stopMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/Response stopped/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /OS\.pdf/ })).toBeInTheDocument();
  });

  it("Stop keeps the Send button's footprint in the input row (same size, does not shrink on narrow screens)", () => {
    const { unmount } = render(<ChatPanel workspaceId="ws-1" />);
    const sendClasses = screen.getByRole("button", { name: "Send" }).className;
    unmount();

    useChatMock.mockReturnValue(baseChatState({ status: "streaming" }));
    render(<ChatPanel workspaceId="ws-1" />);
    const stopButton = screen.getByRole("button", { name: "Stop generating" });
    expect(stopButton).toHaveClass("shrink-0");
    // size="icon" gives both buttons the same fixed square dimensions.
    for (const sizeClass of sendClasses.split(/\s+/).filter((c) => /^(h|w|size)-/.test(c))) {
      expect(stopButton).toHaveClass(sizeClass);
    }
  });
});
