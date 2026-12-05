import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

vi.mock("@/store/useToastStore", () => ({ toast: vi.fn() }));

import { ConversationSidebar } from "@/components/shared/ConversationSidebar";
import { useAppStore } from "@/store/appStore";
import {
  __resetComposerDraftStateForTests,
  draftKey,
  flushDraftWrite,
  readDraft,
  scheduleDraftWrite,
} from "@/lib/composerDrafts";

/**
 * Task 15 — deleting a conversation from the sidebar removes ITS draft (only), a failed delete keeps it,
 * and the store's logout() removes every draft. Real React Query + fake fetch; jsdom localStorage.
 */

const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const WS = "111111111111111111111111";
const C1 = "c00000000000000000000001";
const C2 = "c00000000000000000000002";
const scope = { userId: USER, workspaceId: WS };
const save = (conversationId: string, text: string) => {
  const key = draftKey(scope, conversationId)!;
  scheduleDraftWrite(key, text);
  flushDraftWrite(key);
};

let deleteStatus = 200;

function renderSidebar() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(<ConversationSidebar workspaceId={WS} />, { wrapper });
}

beforeEach(() => {
  localStorage.clear();
  __resetComposerDraftStateForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: USER });
  deleteStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        return new Response(JSON.stringify(deleteStatus === 200 ? { success: true } : { error: "x" }), { status: deleteStatus });
      }
      return new Response(
        JSON.stringify({
          conversations: [
            { id: C1, title: "Joins", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" },
            { id: C2, title: "Paging", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
          ],
          nextCursor: null,
        }),
        { status: 200 }
      );
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function deleteConversation(title: string) {
  const user = userEvent.setup();
  renderSidebar();
  await user.click(await screen.findByRole("button", { name: `Delete ${title}` }));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
}

describe("ConversationSidebar — drafts on delete (Task 15)", () => {
  it("deleting a conversation removes its draft and leaves the other conversation's draft", async () => {
    save(C1, "draft in Joins");
    save(C2, "draft in Paging");

    await deleteConversation("Joins");

    expect(localStorage.getItem(draftKey(scope, C1)!)).toBeNull();
    expect(readDraft(draftKey(scope, C2)!)).toBe("draft in Paging");
  });

  it("a deleted conversation's draft cannot reappear through a late write", async () => {
    save(C1, "draft in Joins");
    await deleteConversation("Joins");

    save(C1, "late write from a still-mounted input");

    expect(readDraft(draftKey(scope, C1)!)).toBe("");
    expect(localStorage.getItem(draftKey(scope, C1)!)).toBeNull();
  });

  it("a FAILED delete keeps the conversation's draft", async () => {
    deleteStatus = 500;
    save(C1, "keep me");
    await deleteConversation("Joins");
    expect(readDraft(draftKey(scope, C1)!)).toBe("keep me");
  });
});

describe("appStore.logout() — drafts (Task 15)", () => {
  it("removes every composer draft from this browser, leaving unrelated storage alone", () => {
    save(C1, "one");
    save(C2, "two");
    localStorage.setItem("unrelated-key", "kept");

    useAppStore.getState().logout();

    expect(Object.keys(localStorage).filter((k) => k.startsWith("educopilot.composerDraft."))).toEqual([]);
    expect(localStorage.getItem("unrelated-key")).toBe("kept");
  });
});
