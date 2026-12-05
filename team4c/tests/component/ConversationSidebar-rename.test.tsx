import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

vi.mock("@/store/useToastStore", () => ({ toast: vi.fn() }));

import { ConversationSidebar } from "@/components/shared/ConversationSidebar";
import { useAppStore } from "@/store/appStore";
import { toast } from "@/store/useToastStore";
import { MAX_CONVERSATION_TITLE_LENGTH } from "@/lib/validation";

/**
 * Task 14 — renaming a conversation from the sidebar. Real React Query (as in
 * ConversationSidebar.test.tsx) and a fake server behind `fetch`: GET returns the server's current
 * list, PATCH is answered by `patchHandler` (default: persists the title like the real route).
 */

interface Row { id: string; title: string; createdAt: string; updatedAt: string }
let serverRows: Row[];
let patchHandler: (id: string, body: { title: string }) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function renderSidebar() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(<ConversationSidebar workspaceId="ws-1" />, { wrapper });
}

const patchCalls = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
const listItems = () => within(screen.getByRole("region", { name: "Conversation history" })).getAllByRole("listitem");

async function openRenameFor(user: ReturnType<typeof userEvent.setup>, title: string) {
  await user.click(await screen.findByRole("button", { name: `Rename ${title}` }));
  return screen.getByRole("dialog", { name: "Rename conversation" });
}

beforeEach(() => {
  useAppStore.getState().logout();
  vi.mocked(toast).mockClear();
  serverRows = [
    { id: "c1", title: "Chapter 3 questions", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" },
    { id: "c2", title: "Normalization", createdAt: "2026-01-03T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ];
  patchHandler = async (id, body) => {
    const row = serverRows.find((r) => r.id === id)!;
    row.title = body.title;
    return json(200, { id, title: body.title, createdAt: row.createdAt, updatedAt: row.updatedAt });
  };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const id = String(url).split("/api/conversations/")[1].split("?")[0];
      return patchHandler(id, JSON.parse(String(init.body)));
    }
    return json(200, { conversations: serverRows.map((r) => ({ ...r })), nextCursor: null });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ConversationSidebar — rename (Task 14)", () => {
  it("offers a labelled Rename action per conversation, opening a dialog pre-filled with the current title, focused", async () => {
    const user = userEvent.setup();
    renderSidebar();

    expect(await screen.findByRole("button", { name: "Rename Chapter 3 questions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename Normalization" })).toBeInTheDocument();

    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");
    expect(input).toHaveValue("Chapter 3 questions");
    await waitFor(() => expect(input).toHaveFocus());
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("saves: sends only {title} (trimmed) to the scoped PATCH endpoint, closes, and updates the sidebar immediately", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");

    await user.clear(input);
    await user.type(input, "  Joins and keys  ");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("Joins and keys")).toBeInTheDocument();
    expect(screen.queryByText("Chapter 3 questions")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename Joins and keys" })).toBeInTheDocument();

    expect(patchCalls()).toHaveLength(1);
    const [url, init] = patchCalls()[0];
    expect(url).toBe("/api/conversations/c1?workspaceId=ws-1");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ title: "Joins and keys" });
    expect(toast).toHaveBeenCalledWith({ title: "Conversation renamed", description: "Joins and keys", variant: "success" });
    // Order and other rows are unchanged.
    expect(listItems().map((li) => li.textContent)).toEqual([
      expect.stringContaining("Joins and keys"),
      expect.stringContaining("Normalization"),
    ]);
  });

  it("the new title persists across a remount (page refresh) because it comes from the server", async () => {
    const user = userEvent.setup();
    const first = renderSidebar();
    const dialog = await openRenameFor(user, "Normalization");
    const input = within(dialog).getByLabelText("Conversation title");
    await user.clear(input);
    await user.type(input, "Normal forms");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    first.unmount();

    renderSidebar();
    expect(await screen.findByText("Normal forms")).toBeInTheDocument();
    expect(screen.queryByText("Normalization")).not.toBeInTheDocument();
  });

  it("Cancel closes without a request and keeps the old title", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");
    await user.clear(input);
    await user.type(input, "Something else");

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patchCalls()).toHaveLength(0);
    expect(screen.getByText("Chapter 3 questions")).toBeInTheDocument();
  });

  it("Escape cancels without a request", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    await user.type(within(dialog).getByLabelText("Conversation title"), " edited");

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patchCalls()).toHaveLength(0);
    expect(screen.getByText("Chapter 3 questions")).toBeInTheDocument();
  });

  it.each([
    ["empty", "", "Conversation title can't be empty."],
    ["whitespace-only", "     ", "Conversation title can't be empty."],
    ["too long", "x".repeat(MAX_CONVERSATION_TITLE_LENGTH + 1), `Conversation title must be ${MAX_CONVERSATION_TITLE_LENGTH} characters or fewer.`],
    ["zero-width-only (renders blank)", "\u200B\u200B", "Conversation title can't be empty."],
    ["containing a line separator", "two\u2028lines", "Conversation title contains characters that aren't allowed."],
  ])("rejects a %s title inline (accessible error, no request)", async (_label, value, message) => {
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");
    await user.clear(input);
    if (value) {
      await user.click(input);
      await user.paste(value);
    }

    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-describedby", alert.id);
    expect(patchCalls()).toHaveLength(0);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("an unchanged title closes without sending a request", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patchCalls()).toHaveLength(0);
  });

  it.each([
    ["a server failure (500)", () => json(500, { error: "Couldn't rename this conversation. Please try again." }), "Couldn't rename this conversation. Please try again."],
    ["a 404 (deleted elsewhere)", () => json(404, { error: "Not found." }), "This conversation no longer exists. It may have been deleted."],
    ["a server-side validation error (400)", () => json(400, { error: "Conversation title contains characters that aren't allowed." }), "Conversation title contains characters that aren't allowed."],
    ["a non-JSON gateway error (502)", () => new Response("<html>Bad gateway</html>", { status: 502 }), "Couldn't rename this conversation. Please try again."],
  ])("on %s: shows a useful error in the dialog and keeps the previous title", async (_label, respond, message) => {
    patchHandler = async () => respond();
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");
    await user.clear(input);
    await user.type(input, "New name");

    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
    expect(input).toHaveValue("New name"); // the user's edit is kept so they can retry
    // The background is aria-hidden while the modal is open (Radix), so query it with hidden: true.
    const list = screen.getByRole("region", { name: "Conversation history", hidden: true });
    expect(within(list).getByText("Chapter 3 questions")).toBeInTheDocument();
    expect(within(list).queryByText("New name")).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it("on a network failure: shows a connection error and keeps the previous title", async () => {
    patchHandler = async () => {
      throw new TypeError("Failed to fetch");
    };
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");
    await user.clear(input);
    await user.type(input, "New name");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Check your connection and try again.");
    expect(within(screen.getByRole("region", { name: "Conversation history", hidden: true })).getByText("Chapter 3 questions")).toBeInTheDocument();
  });

  it("prevents duplicate submissions: Save is disabled ('Saving…') while in flight and repeated clicks / Enter send one request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    patchHandler = async (id, body) => {
      await gate;
      return json(200, { id, title: body.title, createdAt: "x", updatedAt: "y" });
    };
    const user = userEvent.setup();
    renderSidebar();
    const dialog = await openRenameFor(user, "Chapter 3 questions");
    const input = within(dialog).getByLabelText("Conversation title");
    await user.clear(input);
    await user.type(input, "Once only");

    const save = within(dialog).getByRole("button", { name: "Save" });
    await user.click(save);
    const saving = await within(dialog).findByRole("button", { name: "Saving…" });
    expect(saving).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.click(saving);
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}"); // cannot abandon an in-flight save either
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patchCalls()).toHaveLength(1);
  });

  it("is fully keyboard operable: Tab to Rename, Enter opens, type, Enter saves; focus starts in the input", async () => {
    const user = userEvent.setup();
    renderSidebar();
    const renameButton = await screen.findByRole("button", { name: "Rename Chapter 3 questions" });

    // Tab order inside the row: conversation -> Rename -> Delete.
    const rowButton = screen.getByRole("button", { name: /^Chapter 3 questions/ });
    rowButton.focus();
    await user.tab();
    expect(renameButton).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Delete Chapter 3 questions" })).toHaveFocus();
    await user.tab({ shift: true });

    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Rename conversation" });
    const input = within(dialog).getByLabelText("Conversation title");
    await waitFor(() => expect(input).toHaveFocus());

    await user.keyboard("{Control>}a{/Control}Keyboard title{Enter}");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("Keyboard title")).toBeInTheDocument();
    expect(patchCalls()).toHaveLength(1);
  });

  it("the Rename action does not select the conversation (no history switch)", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await openRenameFor(user, "Normalization");
    expect(useAppStore.getState().chat.activeConversationId).toBeNull();
  });

  it("row actions are usable without hover (Task 16: always visible, not hidden until hover/focus)", async () => {
    renderSidebar();
    const rename = await screen.findByRole("button", { name: "Rename Chapter 3 questions" });
    const del = screen.getByRole("button", { name: "Delete Chapter 3 questions" });
    for (const button of [rename, del]) {
      expect(button.className).not.toMatch(/(^|\s)opacity-0(\s|$)/);
      expect(button.className).toContain("focus-visible:ring-2");
    }
  });
});
