import { describe, expect, it } from "vitest";

import {
  INITIAL_STABILITY,
  MAX_REPORTABLE_MBPS,
  classifyBandwidth,
  classifyEffectiveType,
  classifyLatency,
  computeThroughputMbps,
  describeVeryPoor,
  evaluateNetworkSample,
  getQualityTransitionNotice,
  requiredConfirmations,
  stabilizeQuality,
  trendFromStability,
  type NetworkSample,
  type RatedQuality,
  type StabilityState,
} from "@/lib/networkQuality";

function sample(overrides: Partial<NetworkSample> = {}): NetworkSample {
  return {
    latencyMs: null,
    measuredDownlinkMbps: null,
    estimatedDownlinkMbps: null,
    estimatedRttMs: null,
    effectiveType: null,
    consecutiveFailures: 0,
    ...overrides,
  };
}

function committedAt(quality: StabilityState["committed"]): StabilityState {
  return { ...INITIAL_STABILITY, committed: quality };
}

function feed(state: StabilityState, candidates: RatedQuality[], hasRecentFailure = false): StabilityState[] {
  const history: StabilityState[] = [];
  let current = state;
  for (const candidate of candidates) {
    current = stabilizeQuality(current, candidate, { hasRecentFailure });
    history.push(current);
  }
  return history;
}

describe("per-signal thresholds", () => {
  it("classifies latency at the exact documented boundaries", () => {
    expect(classifyLatency(100)).toBe("excellent");
    expect(classifyLatency(200)).toBe("good");
    expect(classifyLatency(201)).toBe("moderate");
    expect(classifyLatency(500)).toBe("moderate");
    expect(classifyLatency(501)).toBe("poor");
    expect(classifyLatency(800)).toBe("poor");
    expect(classifyLatency(801)).toBe("very-poor");
  });

  it("classifies bandwidth at the exact documented boundaries", () => {
    expect(classifyBandwidth(10)).toBe("excellent");
    expect(classifyBandwidth(5)).toBe("good");
    expect(classifyBandwidth(4.9)).toBe("moderate");
    expect(classifyBandwidth(2)).toBe("moderate");
    expect(classifyBandwidth(1.9)).toBe("poor");
    expect(classifyBandwidth(1)).toBe("poor");
    expect(classifyBandwidth(0.9)).toBe("very-poor");
  });

  it("maps effectiveType and ignores unknown values", () => {
    expect(classifyEffectiveType("4g")).toBe("good");
    expect(classifyEffectiveType("3g")).toBe("moderate");
    expect(classifyEffectiveType("2g")).toBe("poor");
    expect(classifyEffectiveType("slow-2g")).toBe("very-poor");
    expect(classifyEffectiveType("5g")).toBeNull();
  });
});

describe("evaluateNetworkSample — manual test scenarios", () => {
  it("1. good connection: >= 5 Mbps and <= 200 ms", () => {
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: 8.2, latencyMs: 82 })).quality).toBe("good");
  });

  it("good via effectiveType 4g + low latency when no bandwidth figure exists", () => {
    expect(evaluateNetworkSample(sample({ effectiveType: "4g", latencyMs: 150 })).quality).toBe("good");
  });

  it("2. moderate connection: 2–5 Mbps, or 201–500 ms, or 3g", () => {
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: 3, latencyMs: 80 })).quality).toBe("moderate");
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: 20, latencyMs: 350 })).quality).toBe("moderate");
    expect(evaluateNetworkSample(sample({ effectiveType: "3g", latencyMs: 90 })).quality).toBe("moderate");
  });

  it("3. poor connection: 1–2 Mbps, or 501–800 ms, or 2g", () => {
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: 1.4, latencyMs: 90 })).quality).toBe("poor");
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: 20, latencyMs: 620 })).quality).toBe("poor");
    expect(evaluateNetworkSample(sample({ effectiveType: "2g" })).quality).toBe("poor");
  });

  it("4. below 1 Mbps is very poor, and the reason records whether it was measured or estimated", () => {
    const measured = evaluateNetworkSample(sample({ measuredDownlinkMbps: 0.7, latencyMs: 90 }));
    expect(measured.quality).toBe("very-poor");
    expect(measured.veryPoorReason).toBe("measured-bandwidth");
    expect(measured.bandwidthSource).toBe("measured");

    const estimated = evaluateNetworkSample(sample({ estimatedDownlinkMbps: 0.7, latencyMs: 90 }));
    expect(estimated.quality).toBe("very-poor");
    expect(estimated.veryPoorReason).toBe("estimated-bandwidth");
    expect(estimated.bandwidthSource).toBe("estimated");
  });

  it("5. high latency dominates high bandwidth: 10 Mbps + 1000 ms is very poor", () => {
    const evaluation = evaluateNetworkSample(sample({ estimatedDownlinkMbps: 10, latencyMs: 1000 }));
    expect(evaluation.quality).toBe("very-poor");
    expect(evaluation.veryPoorReason).toBe("latency");
  });

  it("prefers measured bandwidth over the browser estimate", () => {
    const evaluation = evaluateNetworkSample(
      sample({ estimatedDownlinkMbps: 10, measuredDownlinkMbps: 1.5, latencyMs: 50 })
    );
    expect(evaluation.quality).toBe("poor");
    expect(evaluation.bandwidthMbps).toBe(1.5);
  });

  it("falls back to the browser rtt estimate when no latency was measured", () => {
    const evaluation = evaluateNetworkSample(sample({ estimatedRttMs: 700 }));
    expect(evaluation.quality).toBe("poor");
    expect(evaluation.latencySource).toBe("estimated");
  });

  it("13. no Network Information API: latency alone still produces a rating", () => {
    expect(evaluateNetworkSample(sample({ latencyMs: 120 })).quality).toBe("good");
  });

  it("no usable signal at all → unknown (never a made-up speed)", () => {
    const evaluation = evaluateNetworkSample(sample());
    expect(evaluation.quality).toBe("unknown");
    expect(evaluation.score).toBeNull();
    expect(evaluation.bandwidthMbps).toBeNull();
  });

  it("treats 0 / non-finite browser values as unknown rather than 'very slow'", () => {
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: 0, latencyMs: 90 })).quality).toBe("good");
    expect(evaluateNetworkSample(sample({ estimatedDownlinkMbps: Number.NaN })).quality).toBe("unknown");
  });

  it("one recent failure lowers confidence but never changes the level on its own", () => {
    const healthy = evaluateNetworkSample(sample({ estimatedDownlinkMbps: 8, latencyMs: 150 }));
    const oneFailure = evaluateNetworkSample(sample({ estimatedDownlinkMbps: 8, latencyMs: 150, consecutiveFailures: 1 }));
    expect(oneFailure.quality).toBe(healthy.quality);
    expect(oneFailure.score ?? 0).toBeLessThan(healthy.score ?? 0);
  });

  it("2+ consecutive failures force very poor, even with no other signal", () => {
    expect(evaluateNetworkSample(sample({ latencyMs: 50, consecutiveFailures: 2 })).quality).toBe("very-poor");
    const noSignal = evaluateNetworkSample(sample({ consecutiveFailures: 3 }));
    expect(noSignal.quality).toBe("very-poor");
    expect(noSignal.veryPoorReason).toBe("failures");
  });

  it("a single failure with no other signal stays unknown (not offline, not poor)", () => {
    expect(evaluateNetworkSample(sample({ consecutiveFailures: 1 })).quality).toBe("unknown");
  });
});

describe("computeThroughputMbps", () => {
  it("applies (bytes * 8) / seconds / 1e6 after removing one round trip", () => {
    // 131072 bytes over 200 ms total with 100 ms latency → 100 ms transfer
    expect(computeThroughputMbps(131072, 200, 100)).toBe(10.5);
  });

  it("uses the full duration when latency is unknown", () => {
    expect(computeThroughputMbps(131072, 1000, null)).toBe(1);
  });

  it("never subtracts more than half the total (inflated latency sample)", () => {
    expect(computeThroughputMbps(131072, 400, 5000)).toBe(5.2);
  });

  it("caps implausible figures and rejects invalid input", () => {
    expect(computeThroughputMbps(10_000_000, 1, 0)).toBe(MAX_REPORTABLE_MBPS);
    expect(computeThroughputMbps(0, 100, 10)).toBeNull();
    expect(computeThroughputMbps(1000, 0, 10)).toBeNull();
  });
});

describe("hysteresis / state stability", () => {
  it("first reading after load commits immediately", () => {
    expect(stabilizeQuality(INITIAL_STABILITY, "moderate", { hasRecentFailure: false }).committed).toBe("moderate");
  });

  it("GOOD → POOR requires 2 consecutive poor readings", () => {
    const [first, second] = feed(committedAt("good"), ["poor", "poor"]);
    expect(first.committed).toBe("good");
    expect(trendFromStability(first)).toBe("degrading");
    expect(second.committed).toBe("poor");
    expect(trendFromStability(second)).toBe("stable");
  });

  it("GOOD → VERY_POOR commits after 1 reading when a request also failed", () => {
    expect(stabilizeQuality(committedAt("good"), "very-poor", { hasRecentFailure: true }).committed).toBe("very-poor");
    expect(stabilizeQuality(committedAt("good"), "very-poor", { hasRecentFailure: false }).committed).toBe("good");
  });

  it("POOR → GOOD requires 2 consecutive good readings", () => {
    const [first, second] = feed(committedAt("poor"), ["good", "good"]);
    expect(first.committed).toBe("poor");
    expect(trendFromStability(first)).toBe("recovering");
    expect(second.committed).toBe("good");
  });

  it("VERY_POOR → GOOD requires 3 consecutive healthy readings", () => {
    const history = feed(committedAt("very-poor"), ["good", "good", "good"]);
    expect(history.map((state) => state.committed)).toEqual(["very-poor", "very-poor", "good"]);
    expect(requiredConfirmations("very-poor", "good", { hasRecentFailure: false })).toBe(3);
  });

  it("9. a fluctuating GOOD/POOR/GOOD/POOR connection never flickers", () => {
    const history = feed(committedAt("good"), ["poor", "good", "poor", "good", "poor", "good"]);
    expect(history.every((state) => state.committed === "good")).toBe(true);
  });

  it("an 'unknown' reading keeps the current level and clears any streak", () => {
    const pending = stabilizeQuality(committedAt("good"), "poor", { hasRecentFailure: false });
    const next = stabilizeQuality(pending, "unknown", { hasRecentFailure: false });
    expect(next.committed).toBe("good");
    expect(next.streak).toBe(0);
  });

  it("force (explicit Check connection) commits immediately", () => {
    expect(stabilizeQuality(committedAt("good"), "poor", { hasRecentFailure: false, force: true }).committed).toBe("poor");
  });

  it("OFFLINE → first real reading commits immediately (does not assume good)", () => {
    expect(stabilizeQuality(committedAt("offline"), "poor", { hasRecentFailure: false }).committed).toBe("poor");
  });
});

describe("transition notices (toast rules)", () => {
  const ctx = { afterReconnect: false, veryPoorReason: null };

  it("never toasts for good or moderate", () => {
    expect(getQualityTransitionNotice("unknown", "good", ctx)).toBeNull();
    expect(getQualityTransitionNotice("good", "moderate", ctx)).toBeNull();
  });

  it("3. poor → 'Slow connection detected'", () => {
    expect(getQualityTransitionNotice("good", "poor", ctx)?.title).toBe("Slow connection detected");
  });

  it("does not toast again when improving from very poor to poor", () => {
    expect(getQualityTransitionNotice("very-poor", "poor", ctx)).toBeNull();
  });

  it("very poor copy only claims 'below 1 Mbps' when measured", () => {
    const measured = getQualityTransitionNotice("good", "very-poor", { afterReconnect: false, veryPoorReason: "measured-bandwidth" });
    expect(measured?.title).toBe("Very slow connection");
    expect(measured?.description).toContain("below 1 Mbps");

    const estimated = getQualityTransitionNotice("good", "very-poor", { afterReconnect: false, veryPoorReason: "estimated-bandwidth" });
    expect(estimated?.title).toBe("Very slow connection detected");
    expect(estimated?.description).not.toContain("below 1 Mbps");
    expect(estimated?.description).toContain("browser estimates");

    expect(describeVeryPoor("latency")).not.toContain("1 Mbps");
  });

  it("6. offline → 'You're offline' with the queue message", () => {
    const notice = getQualityTransitionNotice("good", "offline", ctx);
    expect(notice?.title).toBe("You're offline");
    expect(notice?.description).toContain("queued");
  });

  it("8. poor → good → 'Connection restored'", () => {
    expect(getQualityTransitionNotice("poor", "good", ctx)?.title).toBe("Connection restored");
    expect(getQualityTransitionNotice("moderate", "good", ctx)).toBeNull();
  });

  it("7. after reconnect: only speaks up if still slow", () => {
    const reconnect = { afterReconnect: true, veryPoorReason: null };
    expect(getQualityTransitionNotice("unknown", "good", reconnect)).toBeNull();
    expect(getQualityTransitionNotice("unknown", "poor", reconnect)?.title).toBe(
      "You're back online, but your connection is still slow."
    );
  });
});
