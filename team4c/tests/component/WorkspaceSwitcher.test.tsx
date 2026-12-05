import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

/**
 * Task 7 (browser E2E): on a not-found (or another user's) workspace URL the switcher showed "Loading…"
 * forever, because that id never appears in the user's own workspace list.
 */
const params: { id?: string } = {};
vi.mock("next/navigation", () => ({ useParams: () => params }));

import { WorkspaceSwitcher } from "@/components/shared/WorkspaceSwitcher";

function renderSwitcher() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return render(<WorkspaceSwitcher />, { wrapper });
}
const list = [{ id: "ws-1", name: "Operating Systems", createdAt: "2026-11-19T00:00:00.000Z" }];

afterEach(() => { vi.unstubAllGlobals(); delete params.id; });

describe("WorkspaceSwitcher label", () => {
  it("shows the active workspace's name", async () => {
    params.id = "ws-1";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(list), { status: 200 })));
    renderSwitcher();
    expect(await screen.findByText("Operating Systems")).toBeInTheDocument();
  });

  it("shows Loading… only while the list is loading", () => {
    params.id = "ws-1";
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => undefined)));
    renderSwitcher();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  it("falls back to 'Workspaces' when the URL's workspace is not in the user's list (not found / not theirs)", async () => {
    params.id = "000000000000000000000000";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(list), { status: 200 })));
    renderSwitcher();
    expect(await screen.findByText("Workspaces")).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("falls back to 'Workspaces' when the list cannot be loaded", async () => {
    params.id = "ws-1";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 500 })));
    renderSwitcher();
    expect(await screen.findByText("Workspaces")).toBeInTheDocument();
  });
});
