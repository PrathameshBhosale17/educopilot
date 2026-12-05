import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Suspense } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";

/**
 * Task 17 — the login page after an expired session: the notice, the safe callback URL, clean local
 * state for the next sign-in, and unchanged behaviour for ordinary login failures.
 */
const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn(), signOut: vi.fn() }));

import { signIn } from "next-auth/react";
import LoginPage from "@/app/(auth)/login/page";
import { useAppStore } from "@/store/appStore";
import { __resetSessionExpiryForTests, registerQueryClient } from "@/lib/sessionExpiry";
import { __resetComposerDraftStateForTests, draftKey, flushDraftWrite, readDraft, scheduleDraftWrite } from "@/lib/composerDrafts";

const mockedSignIn = vi.mocked(signIn) as unknown as ReturnType<typeof vi.fn>;
const OK = { error: undefined, code: undefined, ok: true, status: 200, url: "http://localhost/dashboard" };
const BAD = { error: "CredentialsSignin", code: "credentials", ok: false, status: 200, url: null };
const OLD_USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
const WS = "111111111111111111111111";
const CONV = "c00000000000000000000001";

async function renderLogin(params?: Record<string, string>) {
  const searchParams = params ? Promise.resolve(params) : undefined;
  // `use(searchParams)` suspends once; rendering inside an async act() lets React process the resolved
  // promise (as Next.js does for a client page's searchParams).
  await act(async () => {
    render(
      <Suspense fallback={<p>loading</p>}>
        <LoginPage searchParams={searchParams} />
      </Suspense>
    );
  });
  await screen.findByRole("button", { name: "Log in" });
}

async function signInAs() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), "student@example.com");
  await user.type(screen.getByLabelText("Password"), "some-password");
  await user.click(screen.getByRole("button", { name: "Log in" }));
}

function seedOldUserState() {
  useAppStore.getState().setSession({ userId: OLD_USER });
  useAppStore.getState().setWorkspace({ id: WS, name: "Old user's workspace" });
  useAppStore.getState().setActiveConversation(CONV, WS);
  const key = draftKey({ userId: OLD_USER, workspaceId: WS }, CONV)!;
  scheduleDraftWrite(key, "old user's draft");
  flushDraftWrite(key);
  return key;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
let probe: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  // Default: the protected probe cannot be reached (offline). Tests that need a confirmed expiry say so.
  probe = vi.fn(async () => {
    throw new TypeError("Failed to fetch");
  });
  vi.stubGlobal("fetch", probe);
  __resetSessionExpiryForTests();
  __resetComposerDraftStateForTests();
  localStorage.clear();
  useAppStore.getState().logout();
});
afterEach(() => vi.unstubAllGlobals());

describe("Login after session expiry (Task 17)", () => {
  it("shows a simple 'session expired' notice (no error details) when reason=session-expired", async () => {
    await renderLogin({ reason: "session-expired" });
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("Your session has expired. Please sign in again.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows no notice for an ordinary visit (unchanged page)", async () => {
    await renderLogin();
    expect(screen.queryByText(/session has expired/)).not.toBeInTheDocument();
  });

  it("clears the signed-out user's local state on arrival once a protected API confirms the session ended", async () => {
    probe.mockResolvedValue(json(401, { error: "Unauthorized." }));
    const key = seedOldUserState();
    const queryClient = new QueryClient();
    queryClient.setQueryData(["conversations", WS], { pages: [] });
    registerQueryClient(queryClient);

    await renderLogin({ reason: "session-expired" });

    await waitFor(() => expect(useAppStore.getState().session).toBeNull());
    expect(useAppStore.getState().workspace).toBeNull();
    expect(useAppStore.getState().chat.activeConversationId).toBeNull();
    expect(readDraft(key)).toBe("");
    expect(queryClient.getQueryData(["conversations", WS])).toBeUndefined();
    expect(probe).toHaveBeenCalledWith("/api/workspaces", { cache: "no-store" });
  });

  it.each([
    ["the user is in fact still signed in (probe 200) — e.g. a crafted or stale link", () => json(200, [])],
    ["the probe fails on the network (offline)", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the probe returns 500", () => json(500, { error: "x" })],
    ["the probe returns 403", () => json(403, { error: "x" })],
    ["the probe returns a non-contract 401 (backend token)", () => json(401, { error: "Query service authentication failed." })],
  ])("reason=session-expired alone never clears local state or drafts when %s", async (_label, respond) => {
    probe.mockImplementation(async () => respond());
    const key = seedOldUserState();
    const queryClient = new QueryClient();
    queryClient.setQueryData(["conversations", WS], { pages: [] });
    registerQueryClient(queryClient);

    await renderLogin({ reason: "session-expired" });
    await act(async () => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(probe).toHaveBeenCalledTimes(1);
    expect(readDraft(key)).toBe("old user's draft");
    expect(useAppStore.getState().session).toEqual({ userId: OLD_USER });
    expect(useAppStore.getState().workspace).toEqual({ id: WS, name: "Old user's workspace" });
    expect(queryClient.getQueryData(["conversations", WS])).toEqual({ pages: [] });
    expect(screen.getByRole("status")).toHaveTextContent("Your session has expired."); // the notice still shows
  });

  it("a normal login visit (no expiry) does not clear anything and makes no probe", async () => {
    const key = seedOldUserState();
    await renderLogin();
    expect(readDraft(key)).toBe("old user's draft");
    expect(useAppStore.getState().session).toEqual({ userId: OLD_USER });
    expect(probe).not.toHaveBeenCalled();
  });

  it("returns to the safe callback URL after signing in, and starts with an empty query cache", async () => {
    mockedSignIn.mockResolvedValueOnce(OK);
    const queryClient = new QueryClient();
    queryClient.setQueryData(["workspace", WS], { id: WS, name: "stale" });
    registerQueryClient(queryClient);
    await renderLogin({ reason: "session-expired", callbackUrl: `/workspace/${WS}` });

    await signInAs();

    await waitFor(() => expect(push).toHaveBeenCalledWith(`/workspace/${WS}`));
    expect(refresh).toHaveBeenCalled();
    expect(queryClient.getQueryData(["workspace", WS])).toBeUndefined();
    expect(mockedSignIn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an external URL", "https://evil.example/steal"],
    ["a protocol-relative URL", "//evil.example"],
    ["the login page itself (loop)", "/login?reason=session-expired"],
    ["an API route", "/api/workspaces"],
  ])("ignores %s as callback and goes to /dashboard", async (_label, callbackUrl) => {
    mockedSignIn.mockResolvedValueOnce(OK);
    await renderLogin({ callbackUrl });
    await signInAs();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
  });

  it("without a callback, still goes to /dashboard (unchanged)", async () => {
    mockedSignIn.mockResolvedValueOnce(OK);
    await renderLogin();
    await signInAs();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
  });

  it("a login validation failure shows the existing error, does not navigate and does not clear state", async () => {
    const key = seedOldUserState();
    mockedSignIn.mockResolvedValueOnce(BAD);
    await renderLogin({ callbackUrl: "/dashboard" });
    await signInAs();
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password.");
    expect(push).not.toHaveBeenCalled();
    expect(readDraft(key)).toBe("old user's draft");
  });

  it("an error replaces the expiry notice (one message at a time)", async () => {
    mockedSignIn.mockResolvedValueOnce(BAD);
    await renderLogin({ reason: "session-expired" });
    await signInAs();
    await screen.findByRole("alert");
    expect(screen.queryByText(/session has expired/)).not.toBeInTheDocument();
  });
});
