// @vitest-environment node
import { describe, expect, it } from "vitest";

import { GET } from "@/app/api/network-check/route";

describe("GET /api/network-check", () => {
  it("returns a tiny, uncached JSON body for latency probes", async () => {
    const response = GET(new Request("http://localhost/api/network-check?_=1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("returns exactly 128 KiB of incompressible bytes for the bandwidth sample", async () => {
    const response = GET(new Request("http://localhost/api/network-check?payload=bandwidth"));
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.byteLength).toBe(128 * 1024);
    // Random bytes: far more than a handful of distinct values (a
    // compressible filler like all-zeros would have exactly one).
    expect(new Set(body.slice(0, 4096)).size).toBeGreaterThan(200);
  });

  it("serves the payload repeatedly (body is not consumed/detached between requests)", async () => {
    const first = await GET(new Request("http://localhost/api/network-check?payload=bandwidth")).arrayBuffer();
    const second = await GET(new Request("http://localhost/api/network-check?payload=bandwidth")).arrayBuffer();
    expect(second.byteLength).toBe(first.byteLength);
  });
});
