// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { afterLoginPath, hasSessionCookieName, loginPath, safeCallbackPath } from "@/lib/callbackUrl";

/** Task 17 — lib/callbackUrl.ts (safe post-login return path) and proxy.ts's redirect. */

describe("safeCallbackPath", () => {
  it.each([
    ["/dashboard", "/dashboard"],
    ["/dashboard/", "/dashboard/"],
    ["/workspace/6aff16b961c71cb2e4ff3e0a", "/workspace/6aff16b961c71cb2e4ff3e0a"],
    ["/workspace/abc123?tab=chat", "/workspace/abc123?tab=chat"],
    ["/workspace/abc123#frag", "/workspace/abc123"], // fragment dropped
  ])("accepts the in-app path %s", (raw, expected) => {
    expect(safeCallbackPath(raw)).toBe(expected);
  });

  it.each([
    ["absolute URL", "https://evil.example/dashboard"],
    ["protocol-relative", "//evil.example/dashboard"],
    ["backslash trick", "/\\evil.example"],
    ["encoded-less backslash", "/dashboard\\..\\x"],
    ["javascript scheme", "javascript:alert(1)"],
    ["relative path", "dashboard"],
    ["login (loop)", "/login"],
    ["signup", "/signup"],
    ["api route", "/api/workspaces"],
    ["home", "/"],
    ["dashboard look-alike", "/dashboardx"],
    ["workspace without id", "/workspace/"],
    ["path traversal out of workspace", "/workspace/../api/workspaces"],
    ["whitespace", "/dashboard x"],
    ["control character", "/dashboard\u0000"],
    ["too long", `/workspace/${"a".repeat(3000)}`],
    ["non-string", 42],
    ["empty", ""],
  ])("rejects %s", (_label, raw) => {
    expect(safeCallbackPath(raw)).toBeNull();
    expect(afterLoginPath(raw)).toBe("/dashboard");
  });
});

describe("loginPath", () => {
  it("builds /login with the expiry notice and a safe callback", () => {
    expect(loginPath({ sessionExpired: true, callbackPath: "/workspace/abc?x=1" })).toBe(
      "/login?reason=session-expired&callbackUrl=%2Fworkspace%2Fabc%3Fx%3D1"
    );
  });
  it("drops an unsafe callback and keeps plain /login when there is nothing to add", () => {
    expect(loginPath({ callbackPath: "https://evil.example" })).toBe("/login");
    expect(loginPath()).toBe("/login");
  });
});

describe("hasSessionCookieName", () => {
  it("recognises Auth.js session cookies (plain, __Secure-, chunked) by name only", () => {
    expect(hasSessionCookieName(["authjs.session-token"])).toBe(true);
    expect(hasSessionCookieName(["__Secure-authjs.session-token"])).toBe(true);
    expect(hasSessionCookieName(["__Secure-authjs.session-token.0", "__Secure-authjs.session-token.1"])).toBe(true);
    expect(hasSessionCookieName(["authjs.csrf-token", "authjs.callback-url", "other"])).toBe(false);
    expect(hasSessionCookieName([])).toBe(false);
  });
});

// ---- proxy.ts ---------------------------------------------------------------------------------------

vi.mock("@/lib/auth", () => ({ auth: (handler: unknown) => handler }));

import proxy from "@/proxy";

type FakeReq = { auth: unknown; nextUrl: URL; cookies: { getAll: () => Array<{ name: string; value: string }> } };
function request(path: string, opts: { auth?: unknown; cookies?: string[] } = {}): FakeReq {
  return {
    auth: opts.auth ?? null,
    nextUrl: new URL(`http://localhost:3000${path}`),
    cookies: { getAll: () => (opts.cookies ?? []).map((name) => ({ name, value: "secret-value" })) },
  };
}
const run = (req: FakeReq) => (proxy as unknown as (r: FakeReq) => Response)(req);

describe("proxy.ts redirect (Task 17)", () => {
  it("never signed in: redirects to /login with the return path, without the expiry notice", () => {
    const response = run(request("/workspace/abc123"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost:3000/login?callbackUrl=%2Fworkspace%2Fabc123");
  });

  it("stale session cookie (expired or revoked): adds reason=session-expired; the cookie value is never echoed", () => {
    const response = run(request("/dashboard", { cookies: ["__Secure-authjs.session-token"] }));
    const location = response.headers.get("location")!;
    expect(location).toBe("http://localhost:3000/login?reason=session-expired&callbackUrl=%2Fdashboard");
    expect(location).not.toContain("secret-value");
  });

  it("keeps the query string of the page being protected", () => {
    const location = run(request("/workspace/abc123?tab=files")).headers.get("location")!;
    expect(new URL(location).searchParams.get("callbackUrl")).toBe("/workspace/abc123?tab=files");
  });

  // Regression guard (Task 17 final verification, Issue 2): the callback-aware redirect must be the ONLY
  // unauthenticated outcome. An earlier unconditional `NextResponse.redirect(new URL("/login", …))` would
  // make it unreachable and every location below would be a bare /login.
  it.each([
    ["/dashboard", [], "/login?callbackUrl=%2Fdashboard"],
    ["/dashboard/settings?x=1", [], "/login?callbackUrl=%2Fdashboard%2Fsettings%3Fx%3D1"],
    ["/workspace/abc123", ["authjs.session-token"], "/login?reason=session-expired&callbackUrl=%2Fworkspace%2Fabc123"],
    ["/workspace/abc123", ["authjs.session-token.0"], "/login?reason=session-expired&callbackUrl=%2Fworkspace%2Fabc123"],
    ["/workspace/abc123", ["authjs.csrf-token", "authjs.callback-url"], "/login?callbackUrl=%2Fworkspace%2Fabc123"],
  ])("unauthenticated %s (cookies %j) -> %s, never a bare /login", (path, cookies, expected) => {
    const response = run(request(path, { cookies }));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(`${location.pathname}${location.search}`).toBe(expected);
    expect(location.origin).toBe("http://localhost:3000"); // same origin only
    expect(location.search).not.toBe("");
    expect(response.headers.get("location")).not.toContain("secret-value");
  });

  it("a signed-in request passes through unchanged", () => {
    const response = run(request("/dashboard", { auth: { user: { id: "u1" } } }));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });
});

describe("proxy.ts — signed-in users at /login and /signup (Task 20, PCA-17)", () => {
  const signedIn = { auth: { user: { id: "u1" } } };

  it.each([
    ["/login", "/dashboard"],
    ["/signup", "/dashboard"],
    ["/login?callbackUrl=%2Fworkspace%2Fabc123", "/workspace/abc123"],
    ["/login?callbackUrl=https%3A%2F%2Fevil.example", "/dashboard"],
    ["/login?callbackUrl=%2F%2Fevil.example", "/dashboard"],
    ["/login?reason=session-expired", "/dashboard"], // a crafted or stale expiry link while still signed in
  ])("signed in, %s -> redirected to %s (same origin only)", (path, expected) => {
    const response = run(request(path, signedIn));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin).toBe("http://localhost:3000");
    expect(`${location.pathname}${location.search}`).toBe(expected);
  });

  it.each(["/login", "/signup", "/login?reason=session-expired&callbackUrl=%2Fdashboard"])(
    "signed out, %s is served as before (no redirect)",
    (path) => {
      const response = run(request(path));
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
    }
  );

  it("signed out with a stale session cookie: /login is still served (the expiry notice keeps working)", () => {
    const response = run(request("/login?reason=session-expired", { cookies: ["authjs.session-token"] }));
    expect(response.headers.get("location")).toBeNull();
  });
});

