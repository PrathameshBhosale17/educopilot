import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

vi.mock("@/store/useToastStore", () => ({ toast: vi.fn() }));

import { ConversationSidebar, flattenConversationPages } from "@/components/shared/ConversationSidebar";
import { useAppStore } from "@/store/appStore";
import {
  __resetComposerDraftStateForTests,
  draftKey,
  flushDraftWrite,
  readDraft,
  scheduleDraftWrite,
} from "@/lib/composerDrafts";

/**
 * Task 16 — sidebar history pagination ("Load older conversations"), accessibility and compatibility.
 * Real React Query; `fetch` is a fake server that pages with the same cursor contract as the real route
 * (page size 30, newest first, `nextCursor` = position after the last item; the route's own ordering,
 * tie-breaking and isolation are proven in tests/unit/conversation-list-pagination.test.ts).
 */

const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const WS = "111111111111111111111111";
const WS_2 = "222222222222222222222222";
const PAGE = 30;

interface Row { id: string; title: string; createdAt: string; updatedAt: string }
const servers: Record<string, Row[]> = {};
let failNextPageRequests = 0;
let pageGate: Promise<void> | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

const idFor = (ws: string, i: number) => `${ws.slice(0, 4)}${String(i).padStart(20, "0")}`;
function makeRows(ws: string, count: number, sameTimestamp = false): Row[] {
  return Array.from({ length: count }, (_, i) => {
    const t = sameTimestamp ? "2026-03-01T12:00:00.000Z" : new Date(Date.UTC(2026, 0, 1, 0, count - i)).toISOString();
    return { id: idFor(ws, i), title: `${ws === WS ? "Chat" : "Other"} ${i + 1}`, createdAt: t, updatedAt: t };
  });
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const listRequests = () =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/conversations") && !(init as RequestInit | undefined)?.method);
const cursorRequests = () => listRequests().filter(([url]) => String(url).includes("cursor="));

function renderSidebar(workspaceId = WS) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(<ConversationSidebar workspaceId={workspaceId} />, { wrapper });
}

const region = (hidden = false) => screen.getByRole("region", { name: "Conversation history", hidden });
const rowButtons = () =>
  within(region()).getAllByRole("button").filter((b) => !/^(Rename|Delete) /.test(b.getAttribute("aria-label") ?? "") && !/older conversations|Try again/.test(b.textContent ?? ""));
const visibleTitles = () => rowButtons().map((b) => b.getAttribute("title"));

beforeEach(() => {
  localStorage.clear();
  __resetComposerDraftStateForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: USER });
  servers[WS] = makeRows(WS, 75);
  servers[WS_2] = makeRows(WS_2, 3);
  failNextPageRequests = 0;
  pageGate = null;
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(String(url), "http://localhost");
    const ws = u.pathname.split("/")[3];
    if (init?.method === "DELETE") {
      const id = u.pathname.split("/").pop()!;
      servers[u.searchParams.get("workspaceId")!] = servers[u.searchParams.get("workspaceId")!].filter((r) => r.id !== id);
      return json(200, { success: true });
    }
    if (init?.method === "PATCH") {
      const id = u.pathname.split("/").pop()!;
      const { title } = JSON.parse(String(init.body));
      const row = servers[u.searchParams.get("workspaceId")!].find((r) => r.id === id)!;
      row.title = title;
      return json(200, { id, title, createdAt: row.createdAt, updatedAt: row.updatedAt });
    }
    const cursor = u.searchParams.get("cursor");
    if (cursor) {
      if (pageGate) await pageGate;
      if (failNextPageRequests > 0) {
        failNextPageRequests--;
        return json(500, { error: "boom" });
      }
    }
    const rows = servers[ws] ?? [];
    const start = cursor ? rows.findIndex((r) => r.id === cursor) + 1 : 0;
    const slice = rows.slice(start, start + PAGE);
    const more = start + PAGE < rows.length;
    return json(200, { conversations: slice, nextCursor: more ? slice[slice.length - 1].id : null });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pagination", () => {
  it("shows the first page (the existing default of 30) and a Load older conversations button", async () => {
    renderSidebar();
    expect(await screen.findByTitle("Chat 1")).toBeInTheDocument();
    expect(rowButtons()).toHaveLength(30);
    expect(screen.getByRole("button", { name: "Load older conversations" })).toBeEnabled();
    expect(listRequests()).toHaveLength(1);
    expect(String(listRequests()[0][0])).toBe(`/api/workspaces/${WS}/conversations`); // first request unchanged
  });

  it("loads the next page with the server's cursor, appending without losing the current list, in stable order", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");

    await user.click(screen.getByRole("button", { name: "Load older conversations" }));

    await waitFor(() => expect(rowButtons()).toHaveLength(60));
    expect(String(cursorRequests()[0][0])).toBe(`/api/workspaces/${WS}/conversations?cursor=${idFor(WS, 29)}`);
    expect(visibleTitles()).toEqual(Array.from({ length: 60 }, (_, i) => `Chat ${i + 1}`));
  });

  it("more than 30 conversations: all 75 reachable, no duplicates; the button disappears at the end of history", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(75));

    expect(new Set(visibleTitles()).size).toBe(75);
    expect(screen.queryByRole("button", { name: /older conversations/ })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("75 conversations shown.");
  });

  it("identical timestamps: every conversation shown once, in server order", async () => {
    servers[WS] = makeRows(WS, 45, true);
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(45));
    expect(visibleTitles()).toEqual(servers[WS].map((r) => r.title));
  });

  it("no duplicates even if a later page repeats a conversation (it moved between requests)", () => {
    const a = { id: "a", title: "A", createdAt: "", updatedAt: "" };
    const b = { id: "b", title: "B", createdAt: "", updatedAt: "" };
    const c = { id: "c", title: "C", createdAt: "", updatedAt: "" };
    expect(flattenConversationPages([{ conversations: [a, b], nextCursor: "b" }, { conversations: [b, c], nextCursor: null }]).map((x) => x.id))
      .toEqual(["a", "b", "c"]);
    expect(flattenConversationPages(undefined)).toEqual([]);
  });

  it("shows a loading indicator (disabled, busy) while loading, and rapid repeated clicks send ONE request", async () => {
    let release!: () => void;
    pageGate = new Promise<void>((resolve) => (release = resolve));
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");

    const button = screen.getByRole("button", { name: "Load older conversations" });
    await user.click(button);
    const loading = await screen.findByRole("button", { name: /Loading older conversations/ });
    expect(loading).toBeDisabled();
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(region()).toHaveAttribute("aria-busy", "true");
    await user.click(loading);
    await user.click(loading);
    await user.keyboard("{Enter}");

    await act(async () => release());
    await waitFor(() => expect(rowButtons()).toHaveLength(60));
    expect(cursorRequests()).toHaveLength(1);
  });

  it("a failed page load keeps the list, shows a clear error and Try again, which then succeeds", async () => {
    failNextPageRequests = 1;
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");

    await user.click(screen.getByRole("button", { name: "Load older conversations" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load older conversations.");
    expect(rowButtons()).toHaveLength(30); // still there; the whole-panel error state is NOT shown
    expect(screen.queryByText("Couldn't load history")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("the active conversation stays selected and its draft untouched while older pages load", async () => {
    useAppStore.getState().setActiveConversation(idFor(WS, 2), WS);
    const key = draftKey({ userId: USER, workspaceId: WS }, idFor(WS, 2))!;
    scheduleDraftWrite(key, "half-typed question");
    flushDraftWrite(key);
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");

    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));

    expect(useAppStore.getState().chat.activeConversationId).toBe(idFor(WS, 2));
    expect(screen.getByTitle("Chat 3")).toHaveAttribute("aria-current", "true");
    expect(rowButtons().filter((b) => b.getAttribute("aria-current") === "true")).toHaveLength(1);
    expect(readDraft(key)).toBe("half-typed question");
  });

  it("selecting a conversation from an older page works and keeps all loaded pages", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));

    await user.click(screen.getByTitle("Chat 45"));

    expect(useAppStore.getState().chat.activeConversationId).toBe(idFor(WS, 44));
    await waitFor(() => expect(screen.getByTitle("Chat 45")).toHaveAttribute("aria-current", "true"));
    expect(rowButtons()).toHaveLength(60);
  });

  it("moves keyboard focus to the first newly loaded conversation", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    screen.getByRole("button", { name: "Load older conversations" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTitle("Chat 31")).toHaveFocus());
  });
});

describe("accessibility", () => {
  it("Rename and Delete are visible without hover and have accessible names; the row is a separate selection button", async () => {
    renderSidebar();
    await screen.findByTitle("Chat 1");
    const item = screen.getByTitle("Chat 1").closest("li")!;
    const rename = within(item).getByRole("button", { name: "Rename Chat 1" });
    const del = within(item).getByRole("button", { name: "Delete Chat 1" });
    for (const button of [rename, del]) {
      expect(button.className).not.toMatch(/(^|\s)opacity-0(\s|$)/);
      expect(button.className).not.toMatch(/group-hover:opacity/);
      expect(button.className).toContain("focus-visible:ring-2");
      expect(screen.getByTitle("Chat 1").contains(button)).toBe(false); // not nested inside the row button
    }
    expect(screen.getByTitle("Chat 1").className).toContain("focus-visible:ring-2");
  });

  it("Tab / Shift+Tab move row -> Rename -> Delete -> next row, and finally to Load older conversations", async () => {
    servers[WS] = makeRows(WS, 31);
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    screen.getByTitle("Chat 30").focus();

    await user.tab();
    expect(screen.getByRole("button", { name: "Rename Chat 30" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Delete Chat 30" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Load older conversations" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Delete Chat 30" })).toHaveFocus();
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(screen.getByTitle("Chat 30")).toHaveFocus();
  });

  it("Enter and Space on a row select it; neither on an action button selects the row", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");

    screen.getByTitle("Chat 2").focus();
    await user.keyboard("{Enter}");
    expect(useAppStore.getState().chat.activeConversationId).toBe(idFor(WS, 1));
    screen.getByTitle("Chat 3").focus();
    await user.keyboard(" ");
    expect(useAppStore.getState().chat.activeConversationId).toBe(idFor(WS, 2));

    screen.getByRole("button", { name: "Rename Chat 5" }).focus();
    await user.keyboard(" ");
    expect(await screen.findByRole("dialog", { name: "Rename conversation" })).toBeInTheDocument();
    expect(useAppStore.getState().chat.activeConversationId).toBe(idFor(WS, 2));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    screen.getByRole("button", { name: "Delete Chat 6" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(useAppStore.getState().chat.activeConversationId).toBe(idFor(WS, 2));
  });

  it("Escape closes the delete dialog without deleting", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Delete Chat 1" }));
    await screen.findByRole("alertdialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toBe(false);
  });

  it("mobile width: after opening the sidebar, row actions are present and work by tap (no hover needed)", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
    try {
      const user = userEvent.setup();
      renderSidebar();
      await user.click(await screen.findByRole("button", { name: "Show conversation history" }));
      await screen.findByTitle("Chat 1");
      await user.pointer({ keys: "[TouchA]", target: screen.getByRole("button", { name: "Rename Chat 1" }) });
      expect(await screen.findByRole("dialog", { name: "Rename conversation" })).toBeInTheDocument();
      expect(useAppStore.getState().chat.activeConversationId).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });
});

describe("compatibility", () => {
  it("renaming a conversation on an older page updates its title immediately", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));

    await user.click(screen.getByRole("button", { name: "Rename Chat 50" }));
    const input = within(screen.getByRole("dialog")).getByLabelText("Conversation title");
    await user.clear(input);
    await user.type(input, "Renamed fifty{Enter}");

    await waitFor(() => expect(screen.getByTitle("Renamed fifty")).toBeInTheDocument());
    expect(screen.queryByTitle("Chat 50")).not.toBeInTheDocument();
    expect(rowButtons()).toHaveLength(60);
  });

  it("deleting a conversation on an older page removes it, keeps the other pages, and clears its draft only", async () => {
    const scope = { userId: USER, workspaceId: WS };
    for (const [i, text] of [[39, "draft 40"], [40, "draft 41"]] as const) {
      const key = draftKey(scope, idFor(WS, i))!;
      scheduleDraftWrite(key, text);
      flushDraftWrite(key);
    }
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));

    await user.click(screen.getByRole("button", { name: "Delete Chat 40" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.queryByTitle("Chat 40")).not.toBeInTheDocument());
    await waitFor(() => expect(rowButtons()).toHaveLength(60)); // re-synced: the next one moved up into page 2
    expect(screen.getByTitle("Chat 41")).toBeInTheDocument();
    expect(new Set(visibleTitles()).size).toBe(60);
    expect(readDraft(draftKey(scope, idFor(WS, 39))!)).toBe("");
    expect(readDraft(draftKey(scope, idFor(WS, 40))!)).toBe("draft 41");
  });

  it("switching workspace shows only that workspace's history (no leak of loaded pages)", async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const view = render(<ConversationSidebar workspaceId={WS} />, { wrapper });
    await screen.findByTitle("Chat 1");
    await user.click(screen.getByRole("button", { name: "Load older conversations" }));
    await waitFor(() => expect(rowButtons()).toHaveLength(60));

    view.rerender(<ConversationSidebar workspaceId={WS_2} />);

    await waitFor(() => expect(visibleTitles()).toEqual(["Other 1", "Other 2", "Other 3"]));
    expect(screen.queryByTitle("Chat 1")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /older conversations/ })).not.toBeInTheDocument();
  });
});
