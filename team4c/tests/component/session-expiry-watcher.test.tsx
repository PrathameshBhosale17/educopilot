import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Task 17 — SessionExpiryWatcher (protected layout) and the intentional-logout interplay.
 * `useSession` and Auth.js `signOut` are mocked; `fetch` is a stub; navigation is injected.
 */
const useSessionMock = vi.fn();
const signOutMock = vi.fn();
const pushMock = vi.fn();
const refreshMock = vi.fn();
vi.mock("next-auth/react", () => ({
  useSession: () => useSessionMock(),
  signOut: (...args: unknown[]) => signOutMock(...args),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock, refresh: refreshMock }) }));

import { SessionExpiryWatcher } from "@/components/shared/SessionExpiryWatcher";
import { LogoutMenuItem } from "@/components/shared/logout-menu-item";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import { __resetSessionExpiryForTests, registerQueryClient, sessionExpiryDeps } from "@/lib/sessionExpiry";
import { useAppStore } from "@/store/appStore";
import { QueryClient } from "@tanstack/react-query";

const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
let navigate: ReturnType<typeof vi.fn>;
let serverFetch: ReturnType<typeof vi.fn>;
const settle = () => act(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  vi.clearAllMocks();
  __resetSessionExpiryForTests();
  useAppStore.getState().logout();
  useAppStore.getState().setSession({ userId: USER });
  navigate = vi.fn();
  sessionExpiryDeps.navigate = navigate as unknown as (url: string) => void;
  sessionExpiryDeps.signOut = vi.fn(async () => undefined) as unknown as typeof sessionExpiryDeps.signOut;
  sessionExpiryDeps.currentPath = () => "/dashboard";
  serverFetch = vi.fn(async () => json(200, []));
  vi.stubGlobal("fetch", serverFetch);
  useSessionMock.mockReturnValue({ data: { user: { id: USER } }, status: "authenticated" });
});
afterEach(() => {
  __resetSessionExpiryForTests();
  vi.unstubAllGlobals();
});

describe("SessionExpiryWatcher", () => {
  it("installs the fetch observer while mounted and removes it on unmount", () => {
    const original = window.fetch;
    const view = render(<SessionExpiryWatcher />);
    expect(window.fetch).not.toBe(original);
    view.unmount();
    expect(window.fetch).toBe(original);
  });

  it("a protected 401 from any component's request leads to the login page (once)", async () => {
    render(<SessionExpiryWatcher />);
    serverFetch.mockImplementation(async () => json(401, { error: "Unauthorized." }));
    await act(async () => {
      await Promise.all([fetch("/api/workspaces/ws/files"), fetch("/api/workspaces/ws/conversations")]);
    });
    await settle();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/login?reason=session-expired&callbackUrl=%2Fdashboard");
    expect(useAppStore.getState().session).toBeNull();
  });

  it("Auth.js 'unauthenticated' + protected probe 401: recovers", async () => {
    useSessionMock.mockReturnValue({ data: null, status: "unauthenticated" });
    serverFetch.mockResolvedValueOnce(json(401, { error: "Unauthorized." }));
    render(<SessionExpiryWatcher />);
    await settle();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("Auth.js 'unauthenticated' because its own request failed (offline): probe fails -> stays signed in, nothing cleared", async () => {
    useSessionMock.mockReturnValue({ data: null, status: "unauthenticated" });
    serverFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<SessionExpiryWatcher />);
    await settle();
    expect(navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().session).toEqual({ userId: USER });
  });

  // Regression guard (Task 17 final verification, Issue 1): "unauthenticated" is only a SUSPICION. If the
  // watcher ever called handleSessionExpired() directly instead of confirmSessionExpired(), the 200 / 403 /
  // 500 / backend-401 cases below would redirect and clear state, and these tests would fail.
  it.each([
    ["200 (session still valid)", () => json(200, [])],
    ["403", () => json(403, { error: "x" })],
    ["500", () => json(500, { error: "x" })],
    ["backend-service 401", () => json(401, { error: "Query service authentication failed." })],
    ["non-JSON 401", () => new Response("nope", { status: 401 })],
  ])("Auth.js 'unauthenticated' + probe %s: no logout, no redirect, state intact", async (_label, respond) => {
    useSessionMock.mockReturnValue({ data: null, status: "unauthenticated" });
    serverFetch.mockImplementation(async () => respond());
    render(<SessionExpiryWatcher />);
    await settle();
    expect(serverFetch).toHaveBeenCalledTimes(1); // exactly one confirmation probe
    expect(serverFetch).toHaveBeenCalledWith("/api/workspaces", { cache: "no-store" });
    expect(navigate).not.toHaveBeenCalled();
    expect(sessionExpiryDeps.signOut).not.toHaveBeenCalled();
    expect(useAppStore.getState().session).toEqual({ userId: USER });
  });

  it("probe confirms the contract: recovery starts exactly once, even if 'unauthenticated' is reported again", async () => {
    useSessionMock.mockReturnValue({ data: null, status: "unauthenticated" });
    serverFetch.mockImplementation(async () => json(401, { error: "Unauthorized." }));
    const view = render(<SessionExpiryWatcher />);
    await settle();
    useSessionMock.mockReturnValue({ data: null, status: "loading" });
    view.rerender(<SessionExpiryWatcher />);
    useSessionMock.mockReturnValue({ data: null, status: "unauthenticated" });
    view.rerender(<SessionExpiryWatcher />);
    await settle();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(sessionExpiryDeps.signOut).toHaveBeenCalledTimes(1);
  });

  it("'loading' and 'authenticated' never probe or redirect", async () => {
    useSessionMock.mockReturnValue({ data: null, status: "loading" });
    const view = render(<SessionExpiryWatcher />);
    useSessionMock.mockReturnValue({ data: { user: { id: USER } }, status: "authenticated" });
    view.rerender(<SessionExpiryWatcher />);
    await settle();
    expect(serverFetch).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a background request that fails with 500 or 403 does not redirect (the app is not logged out)", async () => {
    render(<SessionExpiryWatcher />);
    serverFetch.mockResolvedValueOnce(json(500, { error: "x" })).mockResolvedValueOnce(json(403, { error: "x" }));
    await act(async () => {
      await fetch("/api/workspaces/ws/files");
      await fetch("/api/chat", { method: "POST" });
    });
    await settle();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("intentional logout (Task 17 interplay)", () => {
  function renderWithLogout() {
    return render(
      <>
        <SessionExpiryWatcher />
        <DropdownMenu open>
          <DropdownMenuContent>
            <LogoutMenuItem />
          </DropdownMenuContent>
        </DropdownMenu>
      </>
    );
  }

  it("logging out never triggers the expiry flow, even when requests 401 and the session turns unauthenticated", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["conversations", "ws"], { pages: [] });
    registerQueryClient(queryClient);
    signOutMock.mockImplementation(async () => {
      // what really happens around a logout: in-flight requests now 401, and the session goes away
      serverFetch.mockImplementation(async () => json(401, { error: "Unauthorized." }));
      await fetch("/api/workspaces/ws/files");
      return { url: "http://localhost/" };
    });
    const user = userEvent.setup();
    const view = renderWithLogout();

    await user.click(screen.getByText("Log out"));
    useSessionMock.mockReturnValue({ data: null, status: "unauthenticated" });
    view.rerender(
      <>
        <SessionExpiryWatcher />
        <DropdownMenu open>
          <DropdownMenuContent>
            <LogoutMenuItem />
          </DropdownMenuContent>
        </DropdownMenu>
      </>
    );
    await settle();

    expect(signOutMock).toHaveBeenCalledTimes(1); // the logout's own, nothing more
    expect(navigate).not.toHaveBeenCalled(); // no expiry redirect
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("http://localhost/"));
    expect(useAppStore.getState().session).toBeNull();
    expect(queryClient.getQueryData(["conversations", "ws"])).toBeUndefined(); // cache cleared by logout
  });

  it("if the logout itself fails, a later genuine expiry is still handled", async () => {
    signOutMock.mockRejectedValueOnce(new Error("network"));
    const user = userEvent.setup();
    renderWithLogout();
    await user.click(screen.getByText("Log out"));
    await waitFor(() => expect(screen.getByText("Log out")).toBeInTheDocument());

    serverFetch.mockResolvedValueOnce(json(401, { error: "Unauthorized." }));
    await act(async () => {
      await fetch("/api/workspaces");
    });
    await settle();
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
