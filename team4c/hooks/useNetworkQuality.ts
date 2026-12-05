"use client";

import { useCallback } from "react";

import { recheckNetwork } from "@/lib/networkMonitor";
import { useNetworkQualityStore, type NetworkQualitySnapshot } from "@/store/networkQualityStore";

export interface UseNetworkQualityResult extends NetworkQualitySnapshot {
  /** Runs an explicit connection check (latency + small bandwidth sample). */
  recheck: () => Promise<void>;
}

/**
 * The single read API for network quality. Every component that needs to
 * react to the connection (status indicator, chat/upload notices) uses this
 * instead of reading `navigator` itself — the actual monitoring runs once,
 * in lib/networkMonitor.ts, started by components/network/NetworkMonitor.tsx.
 *
 * `estimatedDownlink` is the browser's estimate; `measuredDownlink` is only
 * set after this app actually timed a transfer. `downlink` is the best
 * available of the two, with `downlinkSource` saying which.
 */
export function useNetworkQuality(): UseNetworkQualityResult {
  const snapshot = useNetworkQualityStore((state) => state.snapshot);
  const recheck = useCallback(() => recheckNetwork(), []);
  return { ...snapshot, recheck };
}
