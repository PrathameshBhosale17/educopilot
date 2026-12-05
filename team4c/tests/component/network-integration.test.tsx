import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Network Intelligence integration: slow/offline connections must NEVER
 * block chat or uploads, and existing retry/queue behavior must survive.
 *
 * Ported from the original Team 4C project. The assertions are unchanged;
 * only the module mocks were extended for the integrated components
 * (useConversationMessages, react-query's useQueryClient, useHydrated and
 * useChat's setMessages), mirroring the integrated project's own
 * ChatPanel and workspace-files tests.
 */

const useChatMock = vi.fn();
const sendMessageMock = vi.fn();

vi.mock("@ai-sdk/react", () => ({
  useChat: (...args: unknown[]) => useChatMock(...args),
}));
vi.mock("ai", () => ({ DefaultChatTransport: vi.fn() }));
vi.mock("@/hooks/useActiveConversation", () => ({
  useActiveConversation: () => "conv-1",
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
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/hooks/useConversationMessages", () => ({
  useConversationMessages: () => ({ initialMessages: [], isLoading: false, isError: false }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/hooks/useHydrated", () => ({
  useHydrated: () => true,
}));

import { ChatPanel } from "@/components/chat/ChatPanel";
import { WorkspaceFiles } from "@/components/shared/workspace-files";
import { useAppStore } from "@/store/appStore";
import { useNetworkQualityStore } from "@/store/networkQualityStore";
import type { NetworkQuality } from "@/lib/networkQuality";

class MockXHR {
  static instances: MockXHR[] = [];
  upload = { onprogress: null as ((e: ProgressEvent) => void) | null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  status = 0;
  responseText = "";
  open() {}
  send() {
    MockXHR.instances.push(this);
  }
}

function setQuality(quality: NetworkQuality) {
  act(() => {
    useNetworkQualityStore.getState().update({ quality, isOnline: quality !== "offline" });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useNetworkQualityStore.getState().reset();
  useAppStore.getState().clearUploads();
  useAppStore.getState().clearOfflineQueue();
  MockXHR.instances = [];
  vi.stubGlobal("XMLHttpRequest", MockXHR);
  useChatMock.mockReturnValue({
    messages: [],
    sendMessage: sendMessageMock,
    status: "ready",
    error: undefined,
    regenerate: vi.fn(),
    clearError: vi.fn(),
    setMessages: vi.fn(),
  });
});

describe("11. chat during a slow connection", () => {
  it("shows the warning but keeps the input enabled and still sends", async () => {
    setQuality("very-poor");
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("Very slow connection — your response may take significantly longer.")).toBeInTheDocument();
    const input = screen.getByLabelText("Chat message");
    expect(input).not.toBeDisabled();

    await user.type(input, "What is a deadlock?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(sendMessageMock).toHaveBeenCalledWith({ text: "What is a deadlock?" });
  });

  it("formats a server error without blaming the network", () => {
    useChatMock.mockReturnValue({
      messages: [],
      sendMessage: sendMessageMock,
      status: "error",
      error: new Error(JSON.stringify({ error: "The query service is temporarily unavailable." })),
      regenerate: vi.fn(),
      clearError: vi.fn(),
      setMessages: vi.fn(),
    });
    render(<ChatPanel workspaceId="ws-1" />);
    expect(screen.getByText("The query service is temporarily unavailable.")).toBeInTheDocument();
    expect(screen.queryByText(/check your connection/)).not.toBeInTheDocument();
  });
});

describe("12. chat while offline uses the EXISTING OfflineQueue", () => {
  it("queues the message instead of sending, with the offline hint shown", async () => {
    setQuality("offline");
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    const user = userEvent.setup();
    render(<ChatPanel workspaceId="ws-1" />);

    expect(screen.getByText("You're offline — your message will be queued.")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Chat message"), "Queued question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().chat.offlineQueue).toHaveLength(1);
    expect(useAppStore.getState().chat.offlineQueue[0].text).toBe("Queued question");
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
  });
});

describe("10. upload during a slow connection", () => {
  it("still uploads, shows the warning, and a network failure keeps Retry with the new message", async () => {
    setQuality("very-poor");
    const user = userEvent.setup();
    render(<WorkspaceFiles workspaceId="ws-1" initialMaterials={[]} />);

    await user.click(screen.getByRole("button", { name: "Add Material" }));
    expect(screen.getByText("Very slow connection — this upload may take significantly longer.")).toBeInTheDocument();

    const file = new File(["%PDF"], "notes.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText("PDF or MP4 file"), file);
    await user.click(screen.getByRole("button", { name: "Add Material" }));

    // Not blocked: the upload request was actually sent.
    expect(MockXHR.instances).toHaveLength(1);
    // The warning is also shown above the in-progress upload.
    expect(screen.getByText("Very slow connection — this upload may take significantly longer.")).toBeInTheDocument();

    act(() => {
      MockXHR.instances[0].onerror?.();
    });
    await waitFor(() =>
      expect(screen.getByText("Network error. Please check your connection and try again.")).toBeInTheDocument()
    );
    // Existing Retry remains, and the failure was reported to the monitor.
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(useNetworkQualityStore.getState().snapshot.consecutiveFailures).toBe(1);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(MockXHR.instances).toHaveLength(2);
  });

  it("14. an HTTP 500 without a JSON body is reported as a server error, not a network error", async () => {
    const user = userEvent.setup();
    render(<WorkspaceFiles workspaceId="ws-1" initialMaterials={[]} />);
    await user.click(screen.getByRole("button", { name: "Add Material" }));
    await user.upload(
      screen.getByLabelText("PDF or MP4 file"),
      new File(["%PDF"], "notes.pdf", { type: "application/pdf" })
    );
    await user.click(screen.getByRole("button", { name: "Add Material" }));

    act(() => {
      const xhr = MockXHR.instances[0];
      xhr.status = 500;
      xhr.responseText = "<html>Internal Server Error</html>";
      xhr.onload?.();
    });
    await waitFor(() =>
      expect(screen.getByText("Something went wrong on the server. Please try again.")).toBeInTheDocument()
    );
    expect(useNetworkQualityStore.getState().snapshot.consecutiveFailures).toBe(0);
  });
});
