import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Task 8 — the cold-start CSRF race (lib/credentialsSignIn.ts). Reproduced live before the fix: the first
 * login after a dev-server restart got `error=MissingCSRF` and the page said "Invalid email or password."
 * for a correct password; a new sign-up's automatic login failed the same way and bounced to /login.
 */
const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));

import { signIn } from "next-auth/react";
import LoginPage from "@/app/(auth)/login/page";
import SignupPage from "@/app/(auth)/signup/page";

const mockedSignIn = vi.mocked(signIn) as unknown as ReturnType<typeof vi.fn>;
const CSRF = { error: "MissingCSRF", code: undefined, ok: false, status: 200, url: null };
const OK = { error: undefined, code: undefined, ok: true, status: 200, url: "http://localhost/dashboard" };
const BAD = { error: "CredentialsSignin", code: "credentials", ok: false, status: 200, url: null };

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

async function submitLogin() {
  const user = userEvent.setup();
  render(<LoginPage />);
  await user.type(screen.getByLabelText("Email"), "student@example.com");
  await user.type(screen.getByLabelText("Password"), "some-password");
  await user.click(screen.getByRole("button", { name: "Log in" }));
}

describe("Login — CSRF race", () => {
  it("retries once after MissingCSRF and reaches the dashboard", async () => {
    mockedSignIn.mockResolvedValueOnce(CSRF).mockResolvedValueOnce(OK);
    await submitLogin();
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
    expect(mockedSignIn).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Invalid email or password.")).not.toBeInTheDocument();
  });

  it("does not loop: a second CSRF failure shows a neutral message, never 'Invalid email or password.'", async () => {
    mockedSignIn.mockResolvedValue(CSRF);
    await submitLogin();
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong. Please try again.");
    expect(mockedSignIn).toHaveBeenCalledTimes(2);
    expect(push).not.toHaveBeenCalled();
  });

  it("wrong credentials: exactly one attempt and the existing message", async () => {
    mockedSignIn.mockResolvedValue(BAD);
    await submitLogin();
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid email or password.");
    expect(mockedSignIn).toHaveBeenCalledTimes(1);
  });
});

describe("Sign-up — automatic login after the account is created", () => {
  it("retries once after MissingCSRF instead of sending the student to /login", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "u1" }), { status: 201 })));
    mockedSignIn.mockResolvedValueOnce(CSRF).mockResolvedValueOnce(OK);
    const user = userEvent.setup();
    render(<SignupPage />);
    await user.type(screen.getByLabelText("Name"), "New Student");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Password"), "a-good-password");
    await user.type(screen.getByLabelText("Confirm password"), "a-good-password");
    await user.click(screen.getByRole("button", { name: "Sign up" }));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
    expect(push).not.toHaveBeenCalledWith("/login");
    expect(mockedSignIn).toHaveBeenCalledTimes(2);
  });
});

describe("Login — user store unavailable (Task 8)", () => {
  it("shows a temporary-unavailability message instead of 'Invalid email or password.'", async () => {
    mockedSignIn.mockResolvedValue({ error: "CredentialsSignin", code: "service_unavailable", ok: false, status: 200, url: null });
    await submitLogin();
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in is temporarily unavailable. Please try again in a moment.");
    expect(mockedSignIn).toHaveBeenCalledTimes(1);
  });
});
