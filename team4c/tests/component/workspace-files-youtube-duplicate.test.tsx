import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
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
import { useAppStore } from "@/store/appStore";

/**
 * Task 13 — when the files API reports that the submitted video is already in this workspace (200 +
 * `reusedExisting`, or 409 + `duplicate`/`existingFile` while it is still being added), the dialog says
 * so, never adds a second card and offers to open the existing video.
 */
const EXISTING_URL = "https://youtu.be/dQw4w9WgXcQ";
const SUBMITTED_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s";

function material(overrides: Record<string, unknown> = {}) {
  return {
    id: "file-existing",
    originalName: EXISTING_URL,
    type: "youtube_url" as const,
    status: "ready" as const,
    processingError: null,
    storageUrl: EXISTING_URL,
    createdAt: "2026-11-19T00:00:00.000Z",
    sizeBytes: null,
    ...overrides,
  };
}

async function submitYoutube(
  responseBody: Record<string, unknown>,
  status: number,
  initialMaterials: ReturnType<typeof material>[] = [material()]
) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(responseBody), { status }));
  vi.stubGlobal("fetch", fetchMock);
  const user = userEvent.setup();
  render(<WorkspaceFiles workspaceId="workspace-1" initialMaterials={initialMaterials} />);
  await user.click(screen.getByRole("button", { name: "Add Material" }));
  await user.click(screen.getByRole("button", { name: "Add YouTube URL" }));
  await user.type(screen.getByLabelText("YouTube URL"), SUBMITTED_URL);
  await user.click(screen.getByRole("dialog").querySelector('button[type="submit"]') as HTMLButtonElement);
  return { user, fetchMock };
}

const cardsFor = (name: string) => screen.queryAllByText(name).filter((el) => !el.closest('[role="dialog"]'));

describe("WorkspaceFiles — YouTube duplicate notification", () => {
  beforeEach(() => {
    vi.mocked(toast).mockClear();
    useAppStore.getState().setActiveMedia(null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("an already-added ready video: the dialog stays open with a clear notice, no 'Material added' toast, no second card", async () => {
    await submitYoutube({ ...material(), reusedExisting: true }, 200);

    const dialog = screen.getByRole("dialog");
    const notice = await within(dialog).findByRole("status");
    expect(notice).toHaveTextContent("This video is already in this workspace.");
    expect(notice).toHaveTextContent(`It was added as “${EXISTING_URL}”, so it was not added again.`);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Material added" }));
    expect(cardsFor(EXISTING_URL)).toHaveLength(1);
  });

  it("'Open existing video' selects the existing material in the player and closes the dialog", async () => {
    const { user } = await submitYoutube({ ...material(), reusedExisting: true }, 200);

    await user.click(await screen.findByRole("button", { name: "Open existing video" }));

    expect(useAppStore.getState().video.activeMediaId).toBe("file-existing");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("the existing material is shown even if this page had not listed it yet (replaced in place, never duplicated)", async () => {
    await submitYoutube({ ...material(), reusedExisting: true }, 200, []);

    expect(await screen.findByText("This video is already in this workspace.")).toBeInTheDocument();
    expect(cardsFor(EXISTING_URL)).toHaveLength(1);
  });

  it("a video still being added (409 + existingFile): explains it is processing, offers no Open button yet, shows no raw error", async () => {
    await submitYoutube(
      {
        error: "This video is already being added to this workspace. Please wait for it to finish processing.",
        duplicate: true,
        existingFile: material({ status: "processing" }),
      },
      409,
      [material({ status: "processing" })]
    );

    const notice = await within(screen.getByRole("dialog")).findByRole("status");
    expect(notice).toHaveTextContent("This video is already in this workspace.");
    expect(notice).toHaveTextContent("It is still being processed and will be available shortly.");
    expect(screen.queryByRole("button", { name: "Open existing video" })).not.toBeInTheDocument();
    expect(cardsFor(EXISTING_URL)).toHaveLength(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("an existing video whose processing failed points the user at its Retry action (not re-ingested here)", async () => {
    await submitYoutube(
      { ...material({ status: "failed", processingError: "No captions." }), reusedExisting: true },
      200,
      [material({ status: "failed", processingError: "No captions." })]
    );

    const notice = await within(screen.getByRole("dialog")).findByRole("status");
    expect(notice).toHaveTextContent("Its processing failed earlier. Use Retry on its card in Learning Materials.");
    expect(screen.queryByRole("button", { name: "Open existing video" })).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Link saved, but processing failed" }));
  });

  it("editing the URL clears the duplicate notice", async () => {
    const { user } = await submitYoutube({ ...material(), reusedExisting: true }, 200);
    await screen.findByRole("status");

    await user.type(screen.getByLabelText("YouTube URL"), "x");

    expect(within(screen.getByRole("dialog")).queryByRole("status")).not.toBeInTheDocument();
  });

  it("a genuinely new video is still announced as added (unchanged), with no duplicate notice", async () => {
    await submitYoutube(material({ id: "file-new", originalName: SUBMITTED_URL, storageUrl: SUBMITTED_URL }), 201);

    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: "Material added", description: SUBMITTED_URL, variant: "success" }));
    expect(screen.queryByText("This video is already in this workspace.")).not.toBeInTheDocument();
  });

  it("an ordinary 409 without duplicate details still shows the server's message inline (unchanged)", async () => {
    await submitYoutube({ error: "This upload is already in progress. Please wait a moment before trying again." }, 409);

    expect(await screen.findByText("This upload is already in progress. Please wait a moment before trying again.")).toBeInTheDocument();
    expect(screen.queryByText("This video is already in this workspace.")).not.toBeInTheDocument();
  });
});
