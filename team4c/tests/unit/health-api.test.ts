// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Task 10 — /api/health reveals only ok/unavailable. */
const ping = vi.fn();
const connect = vi.fn();

vi.mock("@/lib/mongodb", () => ({ connectToDatabase: () => connect() }));
vi.mock("mongoose", () => ({
  default: { connection: { get db() { return { admin: () => ({ ping: () => ping() }) }; } } },
}));

async function freshRoute() {
  vi.resetModules();
  return import("@/app/api/health/route");
}

describe("GET /api/health", () => {
  beforeEach(() => {
    ping.mockReset();
    connect.mockReset();
  });

  it("liveness answers ok without touching the database", async () => {
    const { GET } = await freshRoute();
    const response = await GET(new Request("http://localhost/api/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(connect).not.toHaveBeenCalled();
  });

  it("readiness is ok when MongoDB answers a ping", async () => {
    connect.mockResolvedValue(undefined);
    ping.mockResolvedValue({ ok: 1 });
    const { GET } = await freshRoute();
    const response = await GET(new Request("http://localhost/api/health?ready=1"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("readiness is 503 with no error detail when MongoDB is unreachable", async () => {
    connect.mockRejectedValue(new Error("Failed to connect to MongoDB: mongodb://secret-host:27017 refused"));
    const { GET } = await freshRoute();
    const response = await GET(new Request("http://localhost/api/health?ready=1"));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ status: "unavailable" });
    expect(text).not.toMatch(/secret-host|mongodb/);
  });

  it("caches the readiness result briefly so the endpoint cannot load the database", async () => {
    connect.mockResolvedValue(undefined);
    ping.mockResolvedValue({ ok: 1 });
    const { GET } = await freshRoute();
    await Promise.all([1, 2, 3, 4, 5].map(() => GET(new Request("http://localhost/api/health?ready=1"))));
    await GET(new Request("http://localhost/api/health?ready=1"));
    expect(ping).toHaveBeenCalledTimes(1);
  });
});
