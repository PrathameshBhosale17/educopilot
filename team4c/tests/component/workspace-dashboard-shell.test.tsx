import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Tests the Dashboard Shell (Accion Labs Requirement 1.1-1.4). Mocks the
 * three heavy child panels (WorkspaceFiles, VideoPlayer, ChatPanel) and
 * useWorkspaceInit — their own real behavior is already covered by their
 * dedicated test files; these tests verify the SHELL's own job: which
 * panels render where, tab switching, and that useWorkspaceInit is
 * actually invoked with the right arguments (the exact gap the audit
 * found: it existed but was never called in production).
 */

const useWorkspaceInitMock = vi.fn();

vi.mock("@/hooks/useWorkspaceInit", () => ({
  useWorkspaceInit: (...args: unknown[]) => useWorkspaceInitMock(...args),
}));

let filesShouldThrow = false;

vi.mock("@/components/shared/workspace-files", () => ({
  WorkspaceFiles: ({ workspaceId }: { workspaceId: string }) => {
    if (filesShouldThrow) {
      throw new Error("Simulated Files panel crash");
    }
    return <div data-testid="mock-files">Files for {workspaceId}</div>;
  },
}));

let videoShouldThrow = false;

vi.mock("@/components/video/VideoPlayer", () => ({
  VideoPlayer: ({ title }: { title: string }) => {
    if (videoShouldThrow) {
      throw new Error("Simulated Video panel crash");
    }
    return <div data-testid="mock-video">Video: {title}</div>;
  },
}));

let chatShouldThrow = false;

vi.mock("@/components/chat/ChatPanel", () => ({
  ChatPanel: ({ workspaceId }: { workspaceId: string }) => {
    if (chatShouldThrow) {
      throw new Error("Simulated Chat panel crash");
    }
    return <div data-testid="mock-chat">Chat for {workspaceId}</div>;
  },
}));

// Step 5 (persistent chat history): ConversationSidebar uses React Query's
// useQuery for real, which throws without a QueryClientProvider ancestor —
// none of these shell tests provide one (they test the shell's own job:
// which panels render where, tab switching, error-boundary isolation), so
// a real ConversationSidebar would trip the Chat panel's own
// PanelErrorBoundary and fail every "mock-chat is present" assertion here.
// Mocked with the same lightweight stand-in convention as its three
// siblings above — ConversationSidebar's own real behavior is covered by
// tests/component/ConversationSidebar.test.tsx.
vi.mock("@/components/shared/ConversationSidebar", () => ({
  ConversationSidebar: ({ workspaceId }: { workspaceId: string }) => (
    <div data-testid="mock-conversation-sidebar">Conversations for {workspaceId}</div>
  ),
}));

// DF-03b: the PDF-citation test renders the real SourceAttribution, which
// looks up video.js players. VideoPlayer is mocked in this file, so no player
// ever exists: an empty registry is the faithful stand-in.
vi.mock("video.js", () => ({
  default: { getPlayers: () => ({}) },
}));

import { WorkspaceDashboardShell } from "@/components/shared/workspace-dashboard-shell";
import { SourceAttribution } from "@/components/chat/SourceAttribution";
import { useAppStore } from "@/store/appStore";

const initialVideoFile = {
  id: "file-1",
  originalName: "Lecture.mp4",
  type: "video" as const,
  status: "ready" as const,
  processingError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  storageUrl: "https://example.test/lecture.mp4",
  sizeBytes: 1000,
};

beforeEach(() => {
  vi.clearAllMocks();
  chatShouldThrow = false;
  videoShouldThrow = false;
  filesShouldThrow = false;
});

describe("WorkspaceDashboardShell — Requirement 1.2 (useWorkspaceInit wiring)", () => {
  it("invokes useWorkspaceInit with the workspace id and seeded initial data on mount", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={undefined}
      />
    );

    expect(useWorkspaceInitMock).toHaveBeenCalledWith("ws-1", { id: "ws-1", name: "DBMS" });
  });
});

describe("WorkspaceDashboardShell — Requirement 1.1 (all three panels present)", () => {
  it("renders Files, Video, and Chat panels all in the DOM at once", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    // All three exist in the DOM simultaneously — the responsive grid
    // shows all of them at md+ widths; only the mobile tab logic hides
    // the non-active ones via CSS, so this proves the actual requirement
    // ("render three primary panels") independent of viewport.
    expect(screen.getByTestId("mock-files")).toBeInTheDocument();
    expect(screen.getByTestId("mock-video")).toBeInTheDocument();
    expect(screen.getByTestId("mock-chat")).toBeInTheDocument();
  });
});

describe("WorkspaceDashboardShell — Requirement 1.3 (mobile tab navigation)", () => {
  it("shows tab navigation with Video, AI Tutor, and Materials tabs", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(screen.getByRole("tab", { name: "Video" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Materials" })).toBeInTheDocument();
  });

  it("defaults to the Video tab being selected", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(screen.getByRole("tab", { name: "Video" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Materials" })).toHaveAttribute("aria-selected", "false");
  });

  it("activating the AI Tutor tab marks it selected and marks Video unselected", async () => {
    const user = userEvent.setup();
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    await user.click(screen.getByRole("tab", { name: "AI Tutor" }));

    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Video" })).toHaveAttribute("aria-selected", "false");
  });

  it("activating the Materials tab marks it selected", async () => {
    const user = userEvent.setup();
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    await user.click(screen.getByRole("tab", { name: "Materials" }));

    expect(screen.getByRole("tab", { name: "Materials" })).toHaveAttribute("aria-selected", "true");
  });

  it("keyboard: ArrowRight moves selection to the next tab", async () => {
    const user = userEvent.setup();
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    const videoTab = screen.getByRole("tab", { name: "Video" });
    videoTab.focus();
    await user.keyboard("{ArrowRight}");

    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveFocus();
  });
});

describe("WorkspaceDashboardShell — Requirement 1.4 (accessible tab structure)", () => {
  it("each tab has aria-controls pointing to a real panel with a matching id", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    const videoTab = screen.getByRole("tab", { name: "Video" });
    const controlledId = videoTab.getAttribute("aria-controls");
    expect(controlledId).toBeTruthy();
    expect(document.getElementById(controlledId as string)).toHaveAttribute("role", "tabpanel");
  });

  it("only the active tab is in the natural tab order (roving tabindex)", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(screen.getByRole("tab", { name: "Video" })).toHaveAttribute("tabIndex", "0");
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("tabIndex", "-1");
    expect(screen.getByRole("tab", { name: "Materials" })).toHaveAttribute("tabIndex", "-1");
  });
});

describe("WorkspaceDashboardShell — Test 5/6: real PanelErrorBoundary integration (Requirement 1.5)", () => {
  it("Test 5 — the real Dashboard wraps panels with independent boundaries: a Chat crash shows Chat's error UI while Files/Video keep rendering", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    chatShouldThrow = true;

    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(
      screen.getByText("Something went wrong while loading this panel.")
    ).toBeInTheDocument();
    expect(screen.queryByTestId("mock-chat")).not.toBeInTheDocument();
    // Files and Video are untouched, independent subtrees — this is the
    // real WorkspaceDashboardShell + real PanelErrorBoundary, not a
    // standalone fake example.
    expect(screen.getByTestId("mock-files")).toBeInTheDocument();
    expect(screen.getByTestId("mock-video")).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it("Property 19 — a Video crash shows Video's error UI while Files/Chat keep rendering", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    videoShouldThrow = true;

    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(
      screen.getByText("Something went wrong while loading this panel.")
    ).toBeInTheDocument();
    expect(screen.queryByTestId("mock-video")).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-files")).toBeInTheDocument();
    expect(screen.getByTestId("mock-chat")).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it("Property 19 — a Files crash shows Files' error UI while Video/Chat keep rendering", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    filesShouldThrow = true;

    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(
      screen.getByText("Something went wrong while loading this panel.")
    ).toBeInTheDocument();
    expect(screen.queryByTestId("mock-files")).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-video")).toBeInTheDocument();
    expect(screen.getByTestId("mock-chat")).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it("Property 19 — Retry recovers a crashed panel without affecting its siblings", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    videoShouldThrow = true;
    const user = userEvent.setup();

    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(
      screen.getByText("Something went wrong while loading this panel.")
    ).toBeInTheDocument();

    videoShouldThrow = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(screen.getByTestId("mock-video")).toBeInTheDocument();
    expect(screen.getByTestId("mock-files")).toBeInTheDocument();
    expect(screen.getByTestId("mock-chat")).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it("Test 6 — normal rendering (no errors) is completely unaffected by adding error boundaries", () => {
    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    expect(screen.getByTestId("mock-files")).toBeInTheDocument();
    expect(screen.getByTestId("mock-video")).toBeInTheDocument();
    expect(screen.getByTestId("mock-chat")).toBeInTheDocument();
    expect(
      screen.queryByText("Something went wrong while loading this panel.")
    ).not.toBeInTheDocument();
  });
});

describe("WorkspaceDashboardShell — Test 7: mobile tab navigation unaffected by error boundaries", () => {
  it("tab switching still works correctly when a sibling panel has crashed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    chatShouldThrow = true;
    const user = userEvent.setup();

    render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[]}
        initialVideoFile={initialVideoFile}
      />
    );

    // Chat has crashed, but switching to the Materials tab must still work
    // normally — the boundary around Chat doesn't affect tab navigation
    // itself, which lives outside any single panel's boundary.
    await user.click(screen.getByRole("tab", { name: "Materials" }));
    expect(screen.getByRole("tab", { name: "Materials" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("mock-files")).toBeInTheDocument();

    vi.restoreAllMocks();
  });
});

describe("WorkspaceDashboardShell — DF-03b (citations reveal their video; selection uses current materials)", () => {
  const videoA = { ...initialVideoFile, id: "video-a", originalName: "Lecture A.mp4" };
  const videoB = {
    ...initialVideoFile,
    id: "video-b",
    originalName: "Lecture B.mp4",
    type: "youtube_url" as const,
    storageUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    sizeBytes: null,
  };
  const newlyReadyVideo = { ...initialVideoFile, id: "video-new", originalName: "New Lecture.mp4" };

  // jsdom loads no Tailwind CSS, so visibility is asserted through the shell's
  // own responsive classes: the active panel is `block`, inactive panels are
  // `hidden md:block` (hidden below md:).
  function expectMobileVisible(panelId: string, visible: boolean) {
    const className = document.getElementById(panelId)?.className ?? "";
    if (visible) {
      expect(className).not.toMatch(/(^|\s)hidden(\s|$)/);
    } else {
      expect(className).toMatch(/(^|\s)hidden(\s|$)/);
    }
  }

  function renderShell(initialMaterials: Array<typeof videoA | typeof videoB>, initialVideo = videoA) {
    return render(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={initialMaterials}
        initialVideoFile={initialVideo}
      />
    );
  }

  function filesResponse(body: unknown) {
    return { ok: true, json: vi.fn(async () => body) } as unknown as Response;
  }

  beforeEach(() => {
    useAppStore.getState().logout();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.getState().logout();
  });

  it("selecting a different video while the AI Tutor tab is active switches to the Video tab and shows that video", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const user = userEvent.setup();
    renderShell([videoA, videoB]);
    await user.click(screen.getByRole("tab", { name: "AI Tutor" }));
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("aria-selected", "true");
    expectMobileVisible("panel-video", false);

    // What a video citation does (SourceAttribution -> existing store action).
    act(() => {
      useAppStore.getState().setActiveMedia("video-b");
    });

    expect(screen.getByRole("tab", { name: "Video" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("aria-selected", "false");
    expectMobileVisible("panel-video", true);
    expectMobileVisible("panel-chat", false);
    expect(screen.getByTestId("mock-video")).toHaveTextContent("Video: Lecture B.mp4");
    // B was already in the materials list: no refresh request was needed.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a seek of the current video (timestamp jump > 0.5 s) while the AI Tutor tab is active switches to the Video tab", async () => {
    useAppStore.getState().setActiveMedia("video-a");
    useAppStore.getState().setVideoTimestamp(10);
    const user = userEvent.setup();
    renderShell([videoA, videoB]);
    await user.click(screen.getByRole("tab", { name: "AI Tutor" }));

    // Ordinary playback progress of a hidden player (below the threshold) does not switch.
    act(() => {
      useAppStore.getState().setVideoTimestamp(10.3);
    });
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("aria-selected", "true");

    // A citation for the same video: the existing seek mechanism sets the timestamp.
    act(() => {
      useAppStore.getState().setVideoTimestamp(95);
    });

    expect(screen.getByRole("tab", { name: "Video" })).toHaveAttribute("aria-selected", "true");
    expectMobileVisible("panel-video", true);
    expect(useAppStore.getState().video.activeMediaId).toBe("video-a");
    expect(screen.getByTestId("mock-video")).toHaveTextContent("Video: Lecture A.mp4");
  });

  it("a PDF citation opens its page and leaves the AI Tutor tab active", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    useAppStore.getState().setActiveMedia("video-a");
    useAppStore.getState().setVideoTimestamp(10);
    const user = userEvent.setup();
    render(
      <>
        <WorkspaceDashboardShell
          workspaceId="ws-1"
          workspaceName="DBMS"
          initialMaterials={[videoA, videoB]}
          initialVideoFile={videoA}
        />
        <SourceAttribution
          attribution={{
            type: "pdf_page",
            sourceFile: "Course-Notes.pdf",
            fileId: "pdf-1",
            location: 12,
            label: "Course-Notes.pdf, page 12",
            fileUrl: "https://example.test/course-notes.pdf",
          }}
        />
      </>
    );
    await user.click(screen.getByRole("tab", { name: "AI Tutor" }));

    await user.click(screen.getByRole("button", { name: /Course-Notes\.pdf/ }));

    expect(openSpy).toHaveBeenCalledWith(
      "https://example.test/course-notes.pdf#page=12",
      "_blank",
      "noopener,noreferrer"
    );
    expect(screen.getByRole("tab", { name: "AI Tutor" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Video" })).toHaveAttribute("aria-selected", "false");
    expectMobileVisible("panel-chat", true);
    expect(useAppStore.getState().video.activeMediaId).toBe("video-a");
    expect(useAppStore.getState().video.currentTimestamp).toBe(10);
  });

  it("a selected video missing from the server snapshot triggers one materials refresh and is then displayed", async () => {
    const response = filesResponse([newlyReadyVideo, videoA]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    // Selected before the snapshot knew it was ready (e.g. ingestion finished later).
    useAppStore.getState().setActiveMedia("video-new");

    renderShell([videoA]);

    // Until the refresh answers, the valid server default keeps playing.
    expect(screen.getByTestId("mock-video")).toHaveTextContent("Video: Lecture A.mp4");
    expect(await screen.findByText("Video: New Lecture.mp4")).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/workspaces/ws-1/files",
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it("a stale selected id that the refreshed list does not contain causes exactly one request, never a loop", async () => {
    const response = filesResponse([videoA]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    useAppStore.getState().setActiveMedia("some-other-workspaces-file-id");

    const { rerender } = renderShell([videoA]);

    // Wait (deterministically) until the refresh has been answered and applied.
    await waitFor(() => expect(response.json).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Further renders — including a new server snapshot (as router.refresh()
    // produces) and unrelated store updates — must not request again.
    rerender(
      <WorkspaceDashboardShell
        workspaceId="ws-1"
        workspaceName="DBMS"
        initialMaterials={[{ ...videoA }]}
        initialVideoFile={videoA}
      />
    );
    act(() => {
      useAppStore.getState().setVideoTimestamp(42);
    });
    await act(async () => {});

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The foreign id never resolves: the workspace's own default video stays.
    expect(screen.getByTestId("mock-video")).toHaveTextContent("Video: Lecture A.mp4");
  });
});
