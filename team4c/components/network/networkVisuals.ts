import { Wifi, WifiHigh, WifiLow, WifiOff, WifiZero, type LucideIcon } from "lucide-react";

import type { NetworkQuality } from "@/lib/networkQuality";

/**
 * Icon + color per network level. Every level has a distinct ICON shape as
 * well as a color (and always a text label / aria-label), so status is
 * never conveyed by color alone. Text colors use the same 400-weight
 * accents already used on dark cards elsewhere (StatusBadge, toaster).
 */
export interface NetworkVisual {
  icon: LucideIcon;
  /** Icon/text accent on the dark card surface. */
  textClass: string;
  /** Small status dot. */
  dotClass: string;
}

export const NETWORK_VISUALS: Record<NetworkQuality, NetworkVisual> = {
  good: { icon: Wifi, textClass: "text-emerald-400", dotClass: "bg-emerald-400" },
  moderate: { icon: WifiHigh, textClass: "text-yellow-300", dotClass: "bg-yellow-300" },
  poor: { icon: WifiLow, textClass: "text-orange-400", dotClass: "bg-orange-400" },
  "very-poor": { icon: WifiZero, textClass: "text-red-400", dotClass: "bg-red-400" },
  offline: { icon: WifiOff, textClass: "text-red-400", dotClass: "bg-red-400" },
  unknown: { icon: Wifi, textClass: "text-muted-foreground", dotClass: "bg-muted-foreground" },
};

export function formatMbps(mbps: number): string {
  if (mbps >= 100) return "100+ Mbps";
  return `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

export function formatLatency(latencyMs: number, timedOut: boolean): string {
  return timedOut ? `Over ${Math.round(latencyMs / 1000)} s` : `${Math.round(latencyMs)} ms`;
}

export function formatRelativeTime(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 5) return "Just now";
  if (seconds < 60) return `${seconds} seconds ago`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}
