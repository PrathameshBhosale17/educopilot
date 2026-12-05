import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Login and sign-up pages — how they show Task 2's rate-limit responses.
 * `signIn` (next-auth/react) and the router are mocked; the sign-up API is
 * a stubbed `fetch`.
 */

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

vi.mock("next-auth/react", () => ({
  signIn: vi.fn(),
}));

import { signIn } from "next-auth/react";

import LoginPage from "@/app/(auth)/login/page";
import SignupPage from "@/app/(auth)/signup/page";

const mockedSignIn = vi.mocked(signIn) as unknown as ReturnType<typeof vi.fn>;

const RATE_LIMITED_SIGN_IN = "Too many sign-in attempts. Please wait a few minutes and try again.";
const INVALID_CREDENTIALS = "Invalid email or password.";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function submitLogin() {
  const user = userEvent.setup();
  render(<LoginPage />);
  await user.type(screen.getByLabelText("Email"), "student@example.com");
  await user.type(screen.getByLabelText("Password"), "some-password");
  await user.click(screen.getByRole("button", { name: "Log in" }));
}

describe("Login page", () => {
  it("shows the rate-limit message when Auth.js reports code 'rate_limited'", async () => {
    // What signIn() returns for RateLimitedSignin (lib/credentialsAuthorize.ts).
    mockedSignIn.mockResolvedValue({ error: "CredentialsSignin", code: "rate_limited", ok: false, status: 200, url: null });

    await submitLogin();

    expect(await screen.findByRole("alert")).toHaveTextContent(RATE_LIMITED_SIGN_IN);
    expect(screen.queryByText(INVALID_CREDENTIALS)).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it("keeps the existing invalid-credentials message for an ordinary failure", async () => {
    mockedSignIn.mockResolvedValue({ error: "CredentialsSignin", code: "credentials", ok: false, status: 200, url: null });

    await submitLogin();

    expect(await screen.findByRole("alert")).toHaveTextContent(INVALID_CREDENTIALS);
    expect(push).not.toHaveBeenCalled();
  });

  it("still signs in and goes to the dashboard on success", async () => {
    mockedSignIn.mockResolvedValue({ error: undefined, code: undefined, ok: true, status: 200, url: "http://localhost/dashboard" });

    await submitLogin();

    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
    expect(mockedSignIn).toHaveBeenCalledWith("credentials", {
      email: "student@example.com",
      password: "some-password",
      redirect: false,
    });
  });
});

describe("Sign-up page", () => {
  it("shows the API's 429 message as a form error, without signing in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "Too many sign-up attempts. Please try again later." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "3600" },
        })
      )
    );
    const user = userEvent.setup();
    render(<SignupPage />);

    await user.type(screen.getByLabelText("Name"), "New Student");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Password"), "a-good-password");
    await user.type(screen.getByLabelText("Confirm password"), "a-good-password");
    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Too many sign-up attempts. Please try again later.");
    expect(mockedSignIn).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("still shows field errors from a 400 response, including the new length limits", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ errors: { name: "Name must be 100 characters or fewer." } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
    const user = userEvent.setup();
    render(<SignupPage />);

    await user.type(screen.getByLabelText("Name"), "N");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Password"), "a-good-password");
    await user.type(screen.getByLabelText("Confirm password"), "a-good-password");
    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText("Name must be 100 characters or fewer.")).toBeInTheDocument();
    expect(mockedSignIn).not.toHaveBeenCalled();
  });
});

/**
 * Task 7 (browser E2E): invalid sign-up forms used to be POSTed, and the API takes a rate-limit token
 * before validating, so correcting typos could lock a student out of signing up for an hour. The page
 * now validates with the same pure validateSignupInput first and sends nothing when the form is invalid.
 */
describe("Sign-up page — client-side validation before any request", () => {
  it("shows every required-field error for an empty form and sends no request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<SignupPage />);

    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText("Name is required.")).toBeInTheDocument();
    expect(screen.getByText("Email is required.")).toBeInTheDocument();
    expect(screen.getByText("Password is required.")).toBeInTheDocument();
    expect(screen.getByText("Please confirm your password.")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedSignIn).not.toHaveBeenCalled();
  });

  it("shows short-password and mismatch errors and sends no request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<SignupPage />);

    await user.type(screen.getByLabelText("Name"), "New Student");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Password"), "short");
    await user.type(screen.getByLabelText("Confirm password"), "different");
    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText("Password must be at least 8 characters.")).toBeInTheDocument();
    expect(screen.getByText("Passwords do not match.")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still sends a valid form to the API (unchanged)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ errors: { email: "An account with this email already exists." } }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<SignupPage />);

    await user.type(screen.getByLabelText("Name"), "New Student");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Password"), "a-good-password");
    await user.type(screen.getByLabelText("Confirm password"), "a-good-password");
    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText("An account with this email already exists.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
