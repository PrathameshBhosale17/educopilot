// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Task 18 — the real Team A client passes the caller's deadline signal to fetch(), so the attempt's hard
 * deadline cancels the HTTP request itself (the fencing invariant in lib/processingRecovery.ts relies on
 * it). The wire body is unchanged (still exactly the canonical three fields — see contract-freeze).
 */
vi.mock("@/lib/serviceJwt", () => ({
  loadServiceJwtSigningConfigFromEnv: vi.fn(() => ({})),
  mintServiceJwt: vi.fn(async () => "eyJ.test.jwt"),
}));

import { realTeamA } from "@/services/teamA/client";

const request = { document_id: "6aa1c4d537e42519bd73e1cc", file_type: "pdf" as const, file_url: "https://x.test/f.pdf" };
const identity = { sub: "u1", workspace_id: "w1" };

beforeEach(() => {
  vi.stubEnv("TEAM_A_API_URL", "https://team-a.example.test");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("realTeamA.submit deadline signal", () => {
  it("forwards the signal to fetch and keeps the body canonical", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ job_id: "j1", state: "ready" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();

    await realTeamA.submit(request, identity, { signal: controller.signal }).catch(() => undefined);

    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
    expect(JSON.parse(String(init.body))).toEqual(request);
  });

  it("an aborted deadline rejects the submit (the request is cancelled, not just ignored)", async () => {
    vi.stubGlobal(
      "fetch",
      // Like fetch(): an already-aborted signal rejects at once, a later abort rejects when it happens.
      vi.fn((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          if (init.signal?.aborted) return reject(init.signal.reason);
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        })
      )
    );
    const controller = new AbortController();
    const pending = realTeamA.submit(request, identity, { signal: controller.signal });
    controller.abort(new DOMException("deadline", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("without options it still works (signal undefined), as before", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ job_id: "j1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    await realTeamA.submit(request, identity).catch(() => undefined);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeUndefined();
  });
});
