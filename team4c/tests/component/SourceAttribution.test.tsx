import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SourceAttribution } from "@/components/chat/SourceAttribution";
import { useAppStore } from "@/store/appStore";
import type { SourceAttribution as SourceAttributionType } from "@/store/appStore";

// DF-03a: SourceAttribution finds the video.js player VideoPlayer mounts via
// `videojs.getPlayers()`. Only that registry is mocked; it stays empty (as in a
// page with no player) unless a test registers fake players in it.
const { playerRegistry } = vi.hoisted(() => ({
  playerRegistry: {} as Record<string, unknown>,
}));

vi.mock("video.js", () => ({
  default: { getPlayers: () => playerRegistry },
}));

/**
 * The slice of the video.js Player lifecycle SourceAttribution relies on:
 * ready(), one() for one-shot events, readyState(), isDisposed(), currentTime()
 * and play(). Readiness and media events are fired explicitly by each test.
 */
class FakePlayer {
  readonly currentTime = vi.fn();
  readonly play = vi.fn(() => Promise.resolve());
  private disposed = false;
  private isReady = false;
  private metadataLoaded = false;
  private readyCallbacks: Array<() => void> = [];
  private listeners = new Map<string, Array<() => void>>();

  constructor(readonly id: string) {
    playerRegistry[id] = this;
  }

  isDisposed() {
    return this.disposed;
  }

  readyState() {
    return this.metadataLoaded ? 1 : 0;
  }

  ready(callback: () => void) {
    if (this.isReady) {
      callback();
    } else {
      this.readyCallbacks.push(callback);
    }
  }

  one(types: string | string[], callback: () => void) {
    for (const type of Array.isArray(types) ? types : [types]) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
    }
  }

  markReady() {
    this.isReady = true;
    const callbacks = this.readyCallbacks;
    this.readyCallbacks = [];
    callbacks.forEach((callback) => callback());
  }

  emit(type: string) {
    if (type === "loadedmetadata") {
      this.metadataLoaded = true;
    }
    const callbacks = this.listeners.get(type) ?? [];
    this.listeners.delete(type);
    callbacks.forEach((callback) => callback());
  }

  dispose() {
    this.disposed = true;
    playerRegistry[this.id] = null;
    this.emit("dispose");
  }
}

function clearPlayerRegistry() {
  for (const id of Object.keys(playerRegistry)) {
    delete playerRegistry[id];
  }
}

const videoAttribution: SourceAttributionType = {
  type: "video_timestamp",
  sourceFile: "Lecture12.mp4",
  fileId: "file-1",
  location: 155,
  label: "Lecture12.mp4 at 155s",
};

const pdfAttribution: SourceAttributionType = {
  type: "pdf_page",
  sourceFile: "Course-Notes.pdf",
  fileId: "file-2",
  location: 12,
  label: "Course-Notes.pdf, page 12",
  fileUrl: "https://example.test/course-notes.pdf",
};

const unavailableAttribution: SourceAttributionType = {
  type: "video_timestamp",
  sourceFile: "Deleted.mp4",
  fileId: "file-missing",
  location: 42,
  label: "Deleted.mp4 at 42s",
  disabled: true,
};

beforeEach(() => {
  useAppStore.getState().logout();
});

describe("SourceAttribution — Property 4 (attribution rendering completeness)", () => {
  it("renders source type icon, filename, and formatted timestamp for a video attribution", () => {
    render(<SourceAttribution attribution={videoAttribution} />);

    const element = screen.getByRole("button");
    expect(element).toHaveTextContent("Lecture12.mp4");
    expect(element).toHaveTextContent("2:35"); // 155 seconds formatted
  });

  it("renders source type icon, filename, and page number for a PDF attribution", () => {
    render(<SourceAttribution attribution={pdfAttribution} />);

    const element = screen.getByRole("button");
    expect(element).toHaveTextContent("Course-Notes.pdf");
    expect(element).toHaveTextContent("Page 12");
  });
});

describe("SourceAttribution — Property 5 (timestamp seek round-trip)", () => {
  it("clicking a video attribution invokes the existing setVideoTimestamp seek mechanism with the correct value", async () => {
    const user = userEvent.setup();
    render(<SourceAttribution attribution={videoAttribution} />);

    await user.click(screen.getByRole("button"));

    expect(useAppStore.getState().video.currentTimestamp).toBe(155);
  });

  it("is keyboard activatable (real button semantics, not a div onClick)", async () => {
    const user = userEvent.setup();
    render(<SourceAttribution attribution={videoAttribution} />);

    await user.tab();
    expect(screen.getByRole("button")).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(useAppStore.getState().video.currentTimestamp).toBe(155);
  });

  it("does not introduce a feedback loop — clicking twice with the same timestamp is a stable no-op on the second click", async () => {
    const user = userEvent.setup();
    render(<SourceAttribution attribution={videoAttribution} />);

    await user.click(screen.getByRole("button"));
    await user.click(screen.getByRole("button"));

    expect(useAppStore.getState().video.currentTimestamp).toBe(155);
  });
});

describe("SourceAttribution — Property 7 (missing source attribution)", () => {
  it("renders a disabled, non-interactive element with an unavailable tooltip when the source is missing from the workspace", () => {
    render(<SourceAttribution attribution={unavailableAttribution} />);

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    // Phase 6J: `sourceFile` now renders inside its own truncating
    // <span> (for long-title handling), so the outer disabled/title-
    // bearing element is the text's ancestor, not the exact node
    // getByText resolves to.
    const element = screen.getByText(/Deleted\.mp4/).closest('[aria-disabled="true"]');
    expect(element).toHaveAttribute("aria-disabled", "true");
    expect(element).toHaveAttribute("title", expect.stringMatching(/unavailable/i));
  });

  it("clicking a disabled attribution does not seek the video", async () => {
    const user = userEvent.setup();
    render(<SourceAttribution attribution={unavailableAttribution} />);

    const element = screen.getByText(/Deleted\.mp4/).closest('[aria-disabled="true"]')!;
    await user.click(element);

    expect(useAppStore.getState().video.currentTimestamp).toBe(0);
  });
});

describe("SourceAttribution — PDF navigation (Requirement 3.3)", () => {
  it("opens the file URL with a #page= fragment when a valid PDF attribution is clicked", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<SourceAttribution attribution={pdfAttribution} />);

    await user.click(screen.getByRole("button"));

    expect(openSpy).toHaveBeenCalledWith(
      "https://example.test/course-notes.pdf#page=12",
      "_blank",
      "noopener,noreferrer"
    );
    openSpy.mockRestore();
  });
});

describe("SourceAttribution — DF-03a (a video citation selects and seeks its own video)", () => {
  const citationForVideoB: SourceAttributionType = {
    type: "video_timestamp",
    sourceFile: "Lecture-B.mp4",
    fileId: "video-b",
    location: 312,
    label: "Lecture-B.mp4 at 312s",
  };

  // Fake timers drive the component's player lookup deterministically. Clicks
  // use fireEvent (synchronous): Testing Library's async wrapper around
  // userEvent awaits a real setTimeout(0) that never fires under Vitest's fake
  // timers (it only recognises Jest's), which would hang these tests.
  beforeEach(() => {
    vi.useFakeTimers();
    clearPlayerRegistry();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    clearPlayerRegistry();
  });

  it("selects video B and seeks only the newly mounted B player, after it is ready and its metadata has loaded — never video A", async () => {
    const playerA = new FakePlayer("player-a");
    playerA.markReady();
    playerA.emit("loadedmetadata");
    useAppStore.getState().setActiveMedia("video-a");
    useAppStore.getState().setVideoTimestamp(30); // A's own playback position
    render(<SourceAttribution attribution={citationForVideoB} />);

    fireEvent.click(screen.getByRole("button"));

    // B is selected through the existing setActiveMedia action...
    expect(useAppStore.getState().video.activeMediaId).toBe("video-b");
    // ...while A, still on screen, is not seeked: neither directly nor via the
    // store timestamp VideoPlayer's seek subscription would apply to it.
    expect(playerA.currentTime).not.toHaveBeenCalled();
    expect(playerA.play).not.toHaveBeenCalled();
    expect(useAppStore.getState().video.currentTimestamp).toBe(30);

    // The first lookup runs while A is still the only live player: nothing to seek.
    await vi.advanceTimersByTimeAsync(0);
    expect(playerA.currentTime).not.toHaveBeenCalled();

    // VideoPlayer remounts for B: A is disposed and a new player is created.
    playerA.dispose();
    const playerB = new FakePlayer("player-b");
    await vi.advanceTimersByTimeAsync(50);

    // Found, but not ready: no seek yet.
    expect(playerB.currentTime).not.toHaveBeenCalled();
    playerB.markReady();
    // Ready, but no metadata yet: still no seek.
    expect(playerB.currentTime).not.toHaveBeenCalled();
    playerB.emit("loadedmetadata");

    expect(playerB.currentTime).toHaveBeenCalledTimes(1);
    expect(playerB.currentTime).toHaveBeenCalledWith(312);
    expect(playerB.play).toHaveBeenCalledTimes(1);
    expect(playerA.currentTime).not.toHaveBeenCalled();
    expect(playerA.play).not.toHaveBeenCalled();
    expect(useAppStore.getState().video.activeMediaId).toBe("video-b");
  });

  it("re-applies the cited time if the newly mounted video then starts playing from 0:00 (dropped YouTube seek)", async () => {
    const playerA = new FakePlayer("player-a");
    playerA.markReady();
    playerA.emit("loadedmetadata");
    useAppStore.getState().setActiveMedia("video-a");
    render(<SourceAttribution attribution={citationForVideoB} />);
    fireEvent.click(screen.getByRole("button"));
    await vi.advanceTimersByTimeAsync(0);
    playerA.dispose();
    const playerB = new FakePlayer("player-b");
    await vi.advanceTimersByTimeAsync(50);
    playerB.markReady();
    playerB.emit("loadedmetadata");
    expect(playerB.currentTime).toHaveBeenLastCalledWith(312);

    playerB.currentTime.mockReturnValue(0); // the seek was dropped: playback starts at the beginning
    playerB.emit("playing");
    expect(playerB.currentTime).toHaveBeenLastCalledWith(312);
    expect(playerB.currentTime.mock.calls.filter((call) => call.length === 1)).toHaveLength(2);
  });

  it("does not move a video that already plays at the cited time", async () => {
    const playerA = new FakePlayer("player-a");
    playerA.markReady();
    playerA.emit("loadedmetadata");
    useAppStore.getState().setActiveMedia("video-a");
    render(<SourceAttribution attribution={citationForVideoB} />);
    fireEvent.click(screen.getByRole("button"));
    await vi.advanceTimersByTimeAsync(0);
    playerA.dispose();
    const playerB = new FakePlayer("player-b");
    await vi.advanceTimersByTimeAsync(50);
    playerB.markReady();
    playerB.emit("loadedmetadata");

    playerB.currentTime.mockReturnValue(312);
    playerB.emit("playing");
    expect(playerB.currentTime.mock.calls.filter((call) => call.length === 1)).toHaveLength(1);
  });

  it("with no player mounted, selects the cited video and updates the timestamp immediately", async () => {
    render(<SourceAttribution attribution={citationForVideoB} />);

    fireEvent.click(screen.getByRole("button"));

    expect(useAppStore.getState().video.activeMediaId).toBe("video-b");
    expect(useAppStore.getState().video.currentTimestamp).toBe(312);

    // Once the wait for a player gives up, the selection and timestamp stand.
    await vi.advanceTimersByTimeAsync(5000);
    expect(useAppStore.getState().video.activeMediaId).toBe("video-b");
    expect(useAppStore.getState().video.currentTimestamp).toBe(312);
  });

  it("for the video already selected, uses the existing store seek mechanism without switching or remounting", async () => {
    const playerB = new FakePlayer("player-b");
    playerB.markReady();
    playerB.emit("loadedmetadata");
    useAppStore.getState().setActiveMedia("video-b");
    useAppStore.getState().setVideoTimestamp(30);
    render(<SourceAttribution attribution={citationForVideoB} />);

    fireEvent.click(screen.getByRole("button"));

    // The store timestamp VideoPlayer subscribes to is set synchronously...
    expect(useAppStore.getState().video.currentTimestamp).toBe(312);
    expect(useAppStore.getState().video.activeMediaId).toBe("video-b");
    // ...and the player is not driven directly (VideoPlayer's subscription does that).
    expect(playerB.currentTime).not.toHaveBeenCalled();

    // No switch is pending: nothing changes later.
    await vi.advanceTimersByTimeAsync(5000);
    expect(useAppStore.getState().video.activeMediaId).toBe("video-b");
    expect(useAppStore.getState().video.currentTimestamp).toBe(312);
    expect(playerB.currentTime).not.toHaveBeenCalled();
  });

  it("a PDF citation still opens its page and does not change or seek the active video", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const playerA = new FakePlayer("player-a");
    playerA.markReady();
    playerA.emit("loadedmetadata");
    useAppStore.getState().setActiveMedia("video-a");
    useAppStore.getState().setVideoTimestamp(30);
    render(<SourceAttribution attribution={pdfAttribution} />);

    fireEvent.click(screen.getByRole("button"));
    await vi.advanceTimersByTimeAsync(5000);

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.test/course-notes.pdf#page=12",
      "_blank",
      "noopener,noreferrer"
    );
    expect(useAppStore.getState().video.activeMediaId).toBe("video-a");
    expect(useAppStore.getState().video.currentTimestamp).toBe(30);
    expect(playerA.currentTime).not.toHaveBeenCalled();
    expect(playerA.play).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });
});

describe("SourceAttribution — visual distinction (Requirement 3.4)", () => {
  it("renders valid and disabled attributions with different visual treatment", () => {
    const { rerender } = render(<SourceAttribution attribution={videoAttribution} />);
    const validElement = screen.getByRole("button");
    expect(validElement.className).toMatch(/underline/);
    expect(validElement.className).not.toMatch(/opacity-60/);

    rerender(<SourceAttribution attribution={unavailableAttribution} />);
    const disabledElement = screen.getByText(/Deleted\.mp4/).closest('[aria-disabled="true"]');
    expect(disabledElement?.className).toMatch(/opacity-60/);
  });
});
