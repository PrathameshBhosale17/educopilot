import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/hooks/useHydrated", () => ({ useHydrated: vi.fn(() => true) }));
vi.mock("@/store/useToastStore", () => ({ toast: vi.fn() }));

import { WorkspaceFiles } from "@/components/shared/workspace-files";
import { toast } from "@/store/useToastStore";
import { PROCESSING_INTERRUPTED_MESSAGE } from "@/lib/processingRecovery";

/**
 * Task 18 — the Learning Materials list while a file is stuck "processing" and the server recovers it
 * (expired lease -> failed + interrupted message): the existing background poll picks the recovered
 * state up, the card shows Failed, the message and the existing Retry action, polling stops, and no
 * toast is raised (a background change never notifies twice).
 */

const POLL_MS = 4000;
const base = {
  id: "file-1",
  originalName: "lecture-notes.pdf",
  type: "pdf" as const,
  storageUrl: "/api/local-storage/ws/lecture-notes.pdf",
  createdAt: "2026-11-20T00:00:00.000Z",
  sizeBytes: 2048,
};
const processing = { ...base, status: "processing" as const, processingError: null };
const recovered = { ...base, status: "failed" as const, processingError: PROCESSING_INTERRUPTED_MESSAGE };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(toast).mockClear();
  fetchMock = vi.fn(async () => new Response(JSON.stringify([recovered]), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("WorkspaceFiles — a file recovered from an interrupted processing run (Task 18)", () => {
  it("the poll replaces the endless 'processing' state with Failed, the interrupted message and Retry", async () => {
    render(<WorkspaceFiles workspaceId="ws-1" initialMaterials={[processing]} />);
    expect(screen.getByText("Processing…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    await advance(POLL_MS);

    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/ws-1/files");
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText(PROCESSING_INTERRUPTED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.queryByText("Processing…")).not.toBeInTheDocument();
  });

  it("polling stops once nothing is pending (no refresh loop) and no toast is shown", async () => {
    render(<WorkspaceFiles workspaceId="ws-1" initialMaterials={[processing]} />);
    await advance(POLL_MS);
    const callsAfterRecovery = fetchMock.mock.calls.length;

    await advance(POLL_MS * 5);

    expect(fetchMock.mock.calls.length).toBe(callsAfterRecovery);
    expect(toast).not.toHaveBeenCalled();
  });

  it("a file still genuinely processing keeps polling and keeps its processing state", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify([processing]), { status: 200 }));
    render(<WorkspaceFiles workspaceId="ws-1" initialMaterials={[processing]} />);
    await advance(POLL_MS * 3);
    expect(fetchMock.mock.calls.length).toBe(3);
    expect(screen.getByText("Processing…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("Retry on the recovered file uses the existing retry endpoint for that file", async () => {
    render(<WorkspaceFiles workspaceId="ws-1" initialMaterials={[recovered]} />);
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ ...base, status: "ready", processingError: null }), { status: 200 })
    );
    await act(async () => {
      screen.getByRole("button", { name: "Retry" }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/ws-1/files/file-1/retry", expect.objectContaining({ method: "POST" }));
  });
});
