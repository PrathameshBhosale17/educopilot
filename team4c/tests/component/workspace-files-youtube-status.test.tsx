import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/hooks/useHydrated", () => ({
  useHydrated: vi.fn(() => true),
}));

vi.mock("@/store/useToastStore", () => ({
  toast: vi.fn(),
}));

import { WorkspaceFiles } from "@/components/shared/workspace-files";
import { toast } from "@/store/useToastStore";

/**
 * Task 4 (YouTube verification): the files route answers 201 with
 * `status: "failed"` when the backend cannot ingest a YouTube link
 * (verified live: unavailable video -> backend 422 `no_text`). The YouTube
 * submit path used to show the green "Material added" toast for that
 * response. It must report the failure, like the PDF path does.
 */
const URL_OK = "https://www.youtube.com/watch?v=bSrm9RXwBaI";

function material(overrides: Record<string, unknown>) {
  return {
    id: "file-1",
    originalName: URL_OK,
    type: "youtube_url",
    status: "ready",
    processingError: null,
    storageUrl: URL_OK,
    createdAt: "2026-11-19T00:00:00.000Z",
    sizeBytes: null,
    ...overrides,
  };
}

async function submitYoutube(responseBody: Record<string, unknown>, status = 201) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(responseBody), { status }));
  vi.stubGlobal("fetch", fetchMock);
  const user = userEvent.setup();
  render(<WorkspaceFiles workspaceId="workspace-1" initialMaterials={[]} />);
  await user.click(screen.getByRole("button", { name: "Add Material" }));
  await user.click(screen.getByRole("button", { name: "Add YouTube URL" }));
  await user.type(screen.getByLabelText("YouTube URL"), URL_OK);
  await user.click(screen.getByRole("dialog").querySelector('button[type="submit"]') as HTMLButtonElement);
  return fetchMock;
}

describe("WorkspaceFiles — YouTube submit outcome toast", () => {
  beforeEach(() => {
    vi.mocked(toast).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports a failed ingestion as a failure, with the stored processing error, never as success", async () => {
    const processingError =
      "This YouTube video could not be processed. It may be private, unavailable, or have no captions. Please check the link or try another video.";
    await submitYoutube(material({ status: "failed", processingError }));

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledWith({
      title: "Link saved, but processing failed",
      description: processingError,
      variant: "destructive",
    });
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Material added" }));
    // The failed material is still listed (its card offers Retry).
    expect(await screen.findByText("Failed")).toBeInTheDocument();
  });

  it("still announces success for a ready YouTube material (unchanged)", async () => {
    await submitYoutube(material({ status: "ready" }));

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledWith({ title: "Material added", description: URL_OK, variant: "success" });
  });

  it("keeps the dialog open and shows the server's validation error for a refused URL (unchanged)", async () => {
    await submitYoutube({ error: "Enter a valid YouTube video URL starting with https://" }, 400);

    expect(await screen.findByText("Enter a valid YouTube video URL starting with https://")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });
});
