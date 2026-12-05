import { create } from "zustand";

import {
  INITIAL_STABILITY,
  type NetworkQuality,
  type NetworkTrend,
  type SignalSource,
  type StabilityState,
  type VeryPoorReason,
} from "@/lib/networkQuality";

/**
 * Centralized, client-only network state — the single place every surface
 * (status indicator, chat notice, upload notice) reads from. Written ONLY by
 * lib/networkMonitor.ts; components read it through hooks/useNetworkQuality.ts.
 *
 * Deliberately a separate store from App_Store (store/appStore.ts): network
 * quality is not session/workspace data, must never be persisted to
 * localStorage, and must not trigger re-renders of App_Store subscribers
 * (ChatPanel's virtualized list, VideoPlayer) every time a check completes.
 * Nothing here is ever sent to the server or MongoDB.
 */
export interface NetworkQualitySnapshot {
  quality: NetworkQuality;
  isOnline: boolean;
  /** Last latency this app measured against its own server (ms). */
  latency: number | null;
  /** The last latency probe hit its timeout, so `latency` is a lower bound. */
  latencyTimedOut: boolean;
  /** `navigator.connection.downlink` — a browser ESTIMATE, not a measurement. */
  estimatedDownlink: number | null;
  /** Throughput actually measured by a small same-origin transfer (Mbps). */
  measuredDownlink: number | null;
  measuredDownlinkAt: number | null;
  /** Best available bandwidth figure: fresh measured, else estimated. */
  downlink: number | null;
  downlinkSource: SignalSource | null;
  effectiveType: string | null;
  /** `navigator.connection.rtt` — browser estimate (ms). */
  rtt: number | null;
  saveData: boolean | null;
  /** Whether the Network Information API exists in this browser. */
  connectionApiSupported: boolean;
  lastChecked: number | null;
  lastSuccessAt: number | null;
  isChecking: boolean;
  trend: NetworkTrend;
  consecutiveFailures: number;
  recentFailureCount: number;
  /** Internal 0–100 confidence score — never shown to the user. */
  score: number | null;
  veryPoorReason: VeryPoorReason | null;
}

export const INITIAL_NETWORK_SNAPSHOT: NetworkQualitySnapshot = {
  quality: "unknown",
  isOnline: true,
  latency: null,
  latencyTimedOut: false,
  estimatedDownlink: null,
  measuredDownlink: null,
  measuredDownlinkAt: null,
  downlink: null,
  downlinkSource: null,
  effectiveType: null,
  rtt: null,
  saveData: null,
  connectionApiSupported: false,
  lastChecked: null,
  lastSuccessAt: null,
  isChecking: false,
  trend: "stable",
  consecutiveFailures: 0,
  recentFailureCount: 0,
  score: null,
  veryPoorReason: null,
};

interface NetworkQualityStore {
  snapshot: NetworkQualitySnapshot;
  stability: StabilityState;
  update: (patch: Partial<NetworkQualitySnapshot>, stability?: StabilityState) => void;
  reset: () => void;
}

export const useNetworkQualityStore = create<NetworkQualityStore>((set) => ({
  snapshot: INITIAL_NETWORK_SNAPSHOT,
  stability: INITIAL_STABILITY,
  update: (patch, stability) =>
    set((state) => ({
      snapshot: { ...state.snapshot, ...patch },
      stability: stability ?? state.stability,
    })),
  reset: () => set({ snapshot: INITIAL_NETWORK_SNAPSHOT, stability: INITIAL_STABILITY }),
}));
