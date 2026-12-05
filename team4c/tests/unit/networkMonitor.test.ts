import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  NETWORK_CHECK_ENDPOINT,
  __resetNetworkMonitorForTests,
  readConnectionInfo,
  recheckNetwork,
  reportNetworkFailure,
  reportNetworkSuccess,
  startNetworkMonitor,
  subscribeNetworkEvents,
  type NetworkMonitorEvent,
} from "@/lib/networkMonitor";
import { useAppStore } from "@/store/appStore";
import { useNetworkQualityStore } from "@/store/networkQualityStore";

/**
 * Drives the real monitor against a mocked fetch + a controllable clock
 * (performance.now), so latency/bandwidth figures are deterministic.
 */

let clock = 0;
let online = true;
let pingLatencyMs = 80;
let bandwidthTransferMs = 100;
let pingMode: "ok" | "network-error" | "http-500" = "ok";
let fetchMock: ReturnType<typeof vi.fn>;

function fakeResponse(status: number, bytes: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => new ArrayBuffer(bytes),
  } as unknown as Response;
}

function setConnection(value: Record<string, unknown> | undefined) {
  if (value === undefined) {
    Reflect.deleteProperty(navigator, "connection");
    return;
  }
  const target = Object.assign(new EventTarget(), value);
  Object.defineProperty(navigator, "connection", { configurable: true, value: target });
}

function snapshot() {
  return useNetworkQualityStore.getState().snapshot;
}

beforeEach(() => {
  __resetNetworkMonitorForTests();
  useAppStore.getState().clearUploads();
  useAppStore.getState().setStreaming(false);
  clock = 0;
  online = true;
  pingLatencyMs = 80;
  bandwidthTransferMs = 100;
  pingMode = "ok";
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  setConnection(undefined);

  fetchMock = vi.fn(async (url: string) => {
    if (url.includes("payload=bandwidth")) {
      clock += pingLatencyMs + bandwidthTransferMs;
      return fakeResponse(200, 128 * 1024);
    }
    if (pingMode === "network-error") {
      throw new TypeError("Failed to fetch");
    }
    clock += pingLatencyMs;
    return fakeResponse(pingMode === "http-500" ? 500 : 200, 11);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  __resetNetworkMonitorForTests();
  setConnection(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function startAndSettle() {
  const stop = startNetworkMonitor();
  await vi.waitFor(() => expect(snapshot().lastChecked).not.toBeNull());
  return stop;
}

describe("network monitor — initial assessment", () => {
  it("1. rates a fast connection as good, with measured latency and a measured speed", async () => {
    const stop = await startAndSettle();
    expect(snapshot().quality).toBe("good");
    expect(snapshot().latency).toBe(80);
    // Initial assessment includes ONE small bandwidth sample: 128 KiB in
    // 100 ms (latency subtracted) ≈ 10.5 Mbps.
    expect(snapshot().measuredDownlink).toBe(10.5);
    expect(snapshot().downlinkSource).toBe("measured");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("payload=bandwidth"))).toHaveLength(1);
    // Every probe goes to the app's own endpoint, without credentials.
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url).startsWith(NETWORK_CHECK_ENDPOINT)).toBe(true);
      expect((init as RequestInit).credentials).toBe("omit");
      expect((init as RequestInit).cache).toBe("no-store");
    }
    stop();
  });

  it("5. high latency with high bandwidth is very poor", async () => {
    pingLatencyMs = 1000;
    bandwidthTransferMs = 10;
    const stop = await startAndSettle();
    expect(snapshot().quality).toBe("very-poor");
    expect(snapshot().veryPoorReason).toBe("latency");
    stop();
  });

  it("uses the browser's estimate (labelled estimated) and skips the speed test under Data Saver", async () => {
    setConnection({ effectiveType: "3g", downlink: 3.2, rtt: 300, saveData: true });
    const stop = await startAndSettle();
    expect(snapshot().connectionApiSupported).toBe(true);
    expect(snapshot().estimatedDownlink).toBe(3.2);
    expect(snapshot().measuredDownlink).toBeNull();
    expect(snapshot().downlinkSource).toBe("estimated");
    expect(snapshot().quality).toBe("moderate");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("payload=bandwidth"))).toBe(false);
    stop();
  });

  it("13. works without the Network Information API", async () => {
    expect(readConnectionInfo().supported).toBe(false);
    const stop = await startAndSettle();
    expect(snapshot().connectionApiSupported).toBe(false);
    expect(snapshot().quality).toBe("good");
    stop();
  });

  it("does not run the bandwidth test while an AI response is streaming", async () => {
    useAppStore.getState().setStreaming(true);
    const stop = await startAndSettle();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("payload=bandwidth"))).toBe(false);
    stop();
  });
});

describe("network monitor — failures vs server errors", () => {
  it("14. an HTTP 500 from the probe still counts as reachable (not a network failure)", async () => {
    pingMode = "http-500";
    const stop = await startAndSettle();
    expect(snapshot().consecutiveFailures).toBe(0);
    expect(snapshot().quality).toBe("good");
    stop();
  });

  it("an unreachable probe is not treated as offline after one failure", async () => {
    pingMode = "network-error";
    const stop = await startAndSettle();
    expect(snapshot().consecutiveFailures).toBe(1);
    expect(snapshot().isOnline).toBe(true);
    expect(snapshot().quality).not.toBe("offline");
    stop();
  });

  it("reportNetworkFailure/Success maintain the failure streak", () => {
    reportNetworkFailure();
    reportNetworkFailure();
    expect(snapshot().consecutiveFailures).toBe(2);
    expect(snapshot().recentFailureCount).toBe(2);
    reportNetworkSuccess();
    expect(snapshot().consecutiveFailures).toBe(0);
    expect(snapshot().lastSuccessAt).not.toBeNull();
  });
});

describe("network monitor — offline / online", () => {
  it("6/7. goes offline immediately, then on reconnect announces and re-checks instead of assuming good", async () => {
    const events: NetworkMonitorEvent[] = [];
    subscribeNetworkEvents((event) => events.push(event));
    const stop = await startAndSettle();

    online = false;
    window.dispatchEvent(new Event("offline"));
    expect(snapshot().quality).toBe("offline");
    expect(snapshot().isOnline).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "quality-change", to: "offline" }));

    const checkedBefore = snapshot().lastChecked;
    clock += 10_000;
    pingLatencyMs = 650;
    online = true;
    window.dispatchEvent(new Event("online"));
    expect(events).toContainEqual({ type: "online" });
    // Online ≠ good: unknown until the fresh check completes.
    expect(snapshot().quality).toBe("unknown");

    await vi.waitFor(() => expect(snapshot().lastChecked).not.toBe(checkedBefore));
    await vi.waitFor(() => expect(snapshot().quality).toBe("poor"));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "quality-change", from: "unknown", to: "poor", afterReconnect: true })
    );
    stop();
  });

  it("starts in the offline state when the page loads offline", () => {
    online = false;
    const stop = startNetworkMonitor();
    expect(snapshot().quality).toBe("offline");
    expect(fetchMock).not.toHaveBeenCalled();
    stop();
  });
});

describe("network monitor — hysteresis in the live loop and manual checks", () => {
  it("9. one slow automatic reading does not flip a good connection; a manual check commits immediately", async () => {
    const stop = await startAndSettle();
    expect(snapshot().quality).toBe("good");

    pingLatencyMs = 650;
    await recheckNetwork();
    // Manual "Check connection" shows its fresh result right away.
    expect(snapshot().quality).toBe("poor");
    stop();
  });

  it("recheck() while a check is in flight reuses it instead of stacking requests", async () => {
    const stop = await startAndSettle();
    const callsBefore = fetchMock.mock.calls.length;
    await Promise.all([recheckNetwork(), recheckNetwork(), recheckNetwork()]);
    const manualCalls = fetchMock.mock.calls.length - callsBefore;
    // One manual check = 2 latency pings + 1 bandwidth sample.
    expect(manualCalls).toBe(3);
    stop();
  });
});

describe("network monitor — lifecycle", () => {
  it("removes every listener and timer on stop (no leaks, no checks after unmount)", async () => {
    const removeWindow = vi.spyOn(window, "removeEventListener");
    const removeDocument = vi.spyOn(document, "removeEventListener");
    const stop = await startAndSettle();
    stop();

    const removedWindowEvents = removeWindow.mock.calls.map(([name]) => name);
    expect(removedWindowEvents).toEqual(expect.arrayContaining(["online", "offline", "pointerdown", "keydown"]));
    expect(removeDocument.mock.calls.map(([name]) => name)).toContain("visibilitychange");

    const calls = fetchMock.mock.calls.length;
    window.dispatchEvent(new Event("online"));
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("is reference-counted: a second start/stop pair (React Strict Mode) keeps monitoring alive", async () => {
    const stopA = startNetworkMonitor();
    const stopB = startNetworkMonitor();
    stopA();
    await vi.waitFor(() => expect(snapshot().lastChecked).not.toBeNull());

    online = false;
    window.dispatchEvent(new Event("offline"));
    expect(snapshot().quality).toBe("offline");
    stopB();
  });
});
