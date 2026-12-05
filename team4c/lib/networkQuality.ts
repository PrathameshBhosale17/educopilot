/**
 * Network Intelligence — pure evaluation logic (no browser APIs, no timers,
 * no React). Everything here is deterministic so thresholds, scoring, and
 * the hysteresis rules can be unit tested in isolation; the browser-facing
 * monitoring loop lives in lib/networkMonitor.ts and only ever *calls*
 * these functions.
 *
 * IMPORTANT distinction carried through every type below:
 *   - `estimatedDownlink` comes from `navigator.connection.downlink` — a
 *     browser-provided ESTIMATE (Chrome rounds it and caps it at 10 Mbps),
 *     never a guaranteed measurement of the user's real internet speed.
 *   - `measuredDownlink` is only ever set by an actual (small) transfer
 *     timed by this app (see measureBandwidth in lib/networkMonitor.ts).
 */

export type NetworkQuality = "good" | "moderate" | "poor" | "very-poor" | "offline" | "unknown";

/** The four levels a measurement can actually produce. `offline` comes only
 * from `navigator.onLine === false`; `unknown` means "no usable signal". */
export type RatedQuality = "good" | "moderate" | "poor" | "very-poor";

export type SignalTier = "excellent" | "good" | "moderate" | "poor" | "very-poor";

export type SignalSource = "measured" | "estimated";

export type NetworkTrend = "stable" | "degrading" | "recovering";

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

/** Upper bounds (inclusive), in milliseconds. Above `poor` is very poor. */
export const LATENCY_THRESHOLDS_MS = {
  excellent: 100,
  good: 200,
  moderate: 500,
  poor: 800,
} as const;

/** Lower bounds (inclusive), in Mbps. Below `poor` is very poor. */
export const BANDWIDTH_THRESHOLDS_MBPS = {
  excellent: 10,
  good: 5,
  moderate: 2,
  poor: 1,
} as const;

/** Consecutive network-level failures that force a very-poor rating. */
export const FAILURE_STREAK_FOR_VERY_POOR = 2;

const TIER_PENALTY: Record<SignalTier, number> = {
  excellent: 0,
  good: 5,
  moderate: 25,
  poor: 45,
  "very-poor": 70,
};

/** A single recent failure lowers confidence (score) but never, on its own,
 * changes the level — one blip must not destroy the user's network state. */
const SINGLE_FAILURE_PENALTY = 10;

/** Score floors for each level (score is 0–100, internal only). */
const SCORE_FLOOR = { good: 85, moderate: 65, poor: 45 } as const;

export const QUALITY_RANK: Record<RatedQuality, number> = {
  good: 0,
  moderate: 1,
  poor: 2,
  "very-poor": 3,
};

// ---------------------------------------------------------------------------
// Per-signal classification
// ---------------------------------------------------------------------------

export function classifyLatency(latencyMs: number): SignalTier {
  if (latencyMs <= LATENCY_THRESHOLDS_MS.excellent) return "excellent";
  if (latencyMs <= LATENCY_THRESHOLDS_MS.good) return "good";
  if (latencyMs <= LATENCY_THRESHOLDS_MS.moderate) return "moderate";
  if (latencyMs <= LATENCY_THRESHOLDS_MS.poor) return "poor";
  return "very-poor";
}

export function classifyBandwidth(mbps: number): SignalTier {
  if (mbps >= BANDWIDTH_THRESHOLDS_MBPS.excellent) return "excellent";
  if (mbps >= BANDWIDTH_THRESHOLDS_MBPS.good) return "good";
  if (mbps >= BANDWIDTH_THRESHOLDS_MBPS.moderate) return "moderate";
  if (mbps >= BANDWIDTH_THRESHOLDS_MBPS.poor) return "poor";
  return "very-poor";
}

/** Network Information API `effectiveType`. Unrecognised values → null. */
export function classifyEffectiveType(effectiveType: string): SignalTier | null {
  switch (effectiveType) {
    case "4g":
      return "good";
    case "3g":
      return "moderate";
    case "2g":
      return "poor";
    case "slow-2g":
      return "very-poor";
    default:
      return null;
  }
}

export function scoreToQuality(score: number): RatedQuality {
  if (score >= SCORE_FLOOR.good) return "good";
  if (score >= SCORE_FLOOR.moderate) return "moderate";
  if (score >= SCORE_FLOOR.poor) return "poor";
  return "very-poor";
}

// ---------------------------------------------------------------------------
// Combined evaluation
// ---------------------------------------------------------------------------

export interface NetworkSample {
  /** Round-trip time this app actually measured against its own server. */
  latencyMs: number | null;
  /** Throughput this app actually measured with a small transfer. */
  measuredDownlinkMbps: number | null;
  /** `navigator.connection.downlink` — browser estimate. */
  estimatedDownlinkMbps: number | null;
  /** `navigator.connection.rtt` — browser estimate. */
  estimatedRttMs: number | null;
  /** `navigator.connection.effectiveType`. */
  effectiveType: string | null;
  /** Consecutive network-level request failures (not HTTP errors). */
  consecutiveFailures: number;
}

/** Why a sample was rated very poor — lets the UI say something *true*
 * (never "your speed is below 1 Mbps" when that was only an estimate). */
export type VeryPoorReason =
  | "measured-bandwidth"
  | "estimated-bandwidth"
  | "latency"
  | "failures"
  | "effective-type";

export interface NetworkEvaluation {
  quality: RatedQuality | "unknown";
  /** Internal 0–100 confidence score; null when there is no signal. */
  score: number | null;
  bandwidthMbps: number | null;
  bandwidthSource: SignalSource | null;
  latencyMs: number | null;
  latencySource: SignalSource | null;
  veryPoorReason: VeryPoorReason | null;
}

function positiveOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Combines every available signal into one rating. The *worst* signal
 * dominates (a 10 Mbps link with 1000 ms latency is still very poor for an
 * interactive AI tutor), recent failures lower confidence, and
 * `FAILURE_STREAK_FOR_VERY_POOR` consecutive failures force very poor.
 *
 * Signal precedence:
 *   bandwidth: measured > browser-estimated; effectiveType only when
 *              neither figure is available.
 *   latency:   measured > browser-estimated rtt.
 */
export function evaluateNetworkSample(sample: NetworkSample): NetworkEvaluation {
  const measuredBandwidth = positiveOrNull(sample.measuredDownlinkMbps);
  const estimatedBandwidth = positiveOrNull(sample.estimatedDownlinkMbps);
  const bandwidthMbps = measuredBandwidth ?? estimatedBandwidth;
  const bandwidthSource: SignalSource | null =
    measuredBandwidth !== null ? "measured" : estimatedBandwidth !== null ? "estimated" : null;

  const measuredLatency = positiveOrNull(sample.latencyMs);
  const estimatedLatency = positiveOrNull(sample.estimatedRttMs);
  const latencyMs = measuredLatency ?? estimatedLatency;
  const latencySource: SignalSource | null =
    measuredLatency !== null ? "measured" : estimatedLatency !== null ? "estimated" : null;

  const bandwidthTier = bandwidthMbps !== null ? classifyBandwidth(bandwidthMbps) : null;
  const latencyTier = latencyMs !== null ? classifyLatency(latencyMs) : null;
  const effectiveTypeTier =
    bandwidthTier === null && sample.effectiveType ? classifyEffectiveType(sample.effectiveType) : null;

  const failureStreak = sample.consecutiveFailures >= FAILURE_STREAK_FOR_VERY_POOR;
  const tiers = [bandwidthTier, latencyTier, effectiveTypeTier].filter(
    (tier): tier is SignalTier => tier !== null
  );

  const base = { bandwidthMbps, bandwidthSource, latencyMs, latencySource };

  if (tiers.length === 0) {
    if (failureStreak) {
      return { ...base, quality: "very-poor", score: 0, veryPoorReason: "failures" };
    }
    return { ...base, quality: "unknown", score: null, veryPoorReason: null };
  }

  const worstPenalty = Math.max(...tiers.map((tier) => TIER_PENALTY[tier]));
  const failurePenalty = sample.consecutiveFailures === 1 ? SINGLE_FAILURE_PENALTY : 0;
  let score = Math.max(0, Math.min(100, 100 - worstPenalty - failurePenalty));
  if (failureStreak) {
    score = Math.min(score, SCORE_FLOOR.poor - 15);
  }

  const quality = scoreToQuality(score);
  let veryPoorReason: VeryPoorReason | null = null;
  if (quality === "very-poor") {
    if (bandwidthTier === "very-poor") {
      veryPoorReason = bandwidthSource === "measured" ? "measured-bandwidth" : "estimated-bandwidth";
    } else if (latencyTier === "very-poor") {
      veryPoorReason = "latency";
    } else if (failureStreak) {
      veryPoorReason = "failures";
    } else {
      veryPoorReason = "effective-type";
    }
  }

  return { ...base, quality, score, veryPoorReason };
}

// ---------------------------------------------------------------------------
// Measured throughput
// ---------------------------------------------------------------------------

/** Floor for the transfer window, so a sub-millisecond body arrival on a
 * fast link can't produce an absurd figure. */
export const MIN_TRANSFER_MS = 15;
/** A ~128 KB sample can't meaningfully distinguish speeds above this. */
export const MAX_REPORTABLE_MBPS = 100;

/**
 * Throughput from one timed transfer of a known-size payload:
 *
 *   durationSeconds = transferMs / 1000
 *   measuredMbps    = (payloadBytes * 8) / durationSeconds / 1,000,000
 *
 * `transferMs` is the total request time minus one round trip (the
 * already-measured latency, capped at half the total). Without that
 * correction, a small payload's timing is dominated by latency rather than
 * bandwidth: 128 KB over a fast link with 300 ms RTT would otherwise read
 * as ~3 Mbps and wrongly penalise the user twice for the same latency.
 */
export function computeThroughputMbps(
  payloadBytes: number,
  totalMs: number,
  latencyMs: number | null
): number | null {
  if (!(payloadBytes > 0) || !(totalMs > 0)) {
    return null;
  }
  const roundTripMs = latencyMs !== null && latencyMs > 0 ? Math.min(latencyMs, totalMs / 2) : 0;
  const transferMs = Math.max(totalMs - roundTripMs, MIN_TRANSFER_MS);
  const mbps = (payloadBytes * 8) / (transferMs / 1000) / 1_000_000;
  return Math.min(Math.round(mbps * 10) / 10, MAX_REPORTABLE_MBPS);
}

// ---------------------------------------------------------------------------
// Hysteresis / state stability
// ---------------------------------------------------------------------------

export interface StabilityState {
  /** What the UI shows. Only changes when a transition rule is satisfied. */
  committed: NetworkQuality;
  /** Candidate currently being confirmed, if any. */
  pending: RatedQuality | null;
  pendingDirection: "worse" | "better" | null;
  /** Consecutive observations pointing in `pendingDirection`. */
  streak: number;
}

export const INITIAL_STABILITY: StabilityState = {
  committed: "unknown",
  pending: null,
  pendingDirection: null,
  streak: 0,
};

export interface StabilizeOptions {
  /** A network-level request failure happened in this check/window. */
  hasRecentFailure: boolean;
  /** Commit the candidate immediately (explicit "Check connection"). */
  force?: boolean;
}

/**
 * How many consecutive observations are needed to move from `from` to `to`:
 *   unknown/offline → anything    1 (first real reading after load/reconnect)
 *   worse (e.g. GOOD → POOR)      2, or 1 if very poor AND a request failed
 *   VERY_POOR → GOOD              3
 *   any other improvement         2
 */
export function requiredConfirmations(
  from: NetworkQuality,
  to: RatedQuality,
  options: StabilizeOptions
): number {
  if (from === "unknown" || from === "offline") {
    return 1;
  }
  const isWorse = QUALITY_RANK[to] > QUALITY_RANK[from];
  if (isWorse) {
    return to === "very-poor" && options.hasRecentFailure ? 1 : 2;
  }
  if (from === "very-poor" && to === "good") {
    return 3;
  }
  return 2;
}

/**
 * Feeds one new evaluation into the stability state machine. Prevents
 * GOOD → POOR → GOOD → POOR flicker: a single divergent reading only
 * starts a streak; the committed level changes once the streak reaches
 * `requiredConfirmations`. A reading that matches the committed level,
 * or points the other way, resets the streak.
 */
export function stabilizeQuality(
  state: StabilityState,
  candidate: RatedQuality | "unknown",
  options: StabilizeOptions
): StabilityState {
  if (candidate === "unknown") {
    // No usable signal this round — keep what we have, don't build a streak.
    return { ...state, pending: null, pendingDirection: null, streak: 0 };
  }

  if (options.force) {
    return { committed: candidate, pending: null, pendingDirection: null, streak: 0 };
  }

  if (candidate === state.committed) {
    return { ...state, pending: null, pendingDirection: null, streak: 0 };
  }

  const committed = state.committed;
  const direction: "worse" | "better" =
    committed === "unknown" || committed === "offline"
      ? "better"
      : QUALITY_RANK[candidate] > QUALITY_RANK[committed]
        ? "worse"
        : "better";

  const streak = state.pendingDirection === direction ? state.streak + 1 : 1;
  const required = requiredConfirmations(committed, candidate, options);

  if (streak >= required) {
    return { committed: candidate, pending: null, pendingDirection: null, streak: 0 };
  }
  return { committed, pending: candidate, pendingDirection: direction, streak };
}

export function trendFromStability(state: StabilityState): NetworkTrend {
  if (state.pendingDirection === "worse") return "degrading";
  if (state.pendingDirection === "better") return "recovering";
  return "stable";
}

// ---------------------------------------------------------------------------
// User-facing copy (single source of truth for every surface)
// ---------------------------------------------------------------------------

export const QUALITY_LABEL: Record<NetworkQuality, string> = {
  good: "Good connection",
  moderate: "Moderate connection",
  poor: "Slow connection",
  "very-poor": "Very slow connection",
  offline: "Offline",
  unknown: "Connection quality unavailable",
};

export const QUALITY_TOOLTIP: Record<NetworkQuality, string> = {
  good: "Your connection is good.",
  moderate: "Your connection is slower than usual. Some AI responses or uploads may take longer.",
  poor: "Your connection is slow. AI responses and uploads may take longer.",
  "very-poor": "Your connection is very slow. AI responses and uploads may take significantly longer.",
  offline: "You're offline. Messages will be queued and sent when your connection is restored.",
  unknown: "Connection quality unavailable. The app will keep working normally.",
};

/** Honest explanation for a very-poor rating — only claims "below 1 Mbps"
 * when that was actually measured. */
export function describeVeryPoor(reason: VeryPoorReason | null): string {
  switch (reason) {
    case "measured-bandwidth":
      return "Your connection is below 1 Mbps. AI responses and uploads may take longer.";
    case "estimated-bandwidth":
      return "Your browser estimates a very low connection speed. AI responses and uploads may take significantly longer.";
    case "latency":
      return "Your connection is experiencing high latency. AI responses and uploads may take significantly longer.";
    case "failures":
      return "Several recent requests couldn't reach the server. AI responses and uploads may take significantly longer.";
    default:
      return "Your connection is very slow. AI responses and uploads may take significantly longer.";
  }
}

export interface NetworkNotice {
  title: string;
  description: string;
  variant: "default" | "destructive" | "success";
}

/**
 * Toast rules. Returns null when a transition should be silent:
 *   GOOD / MODERATE                    never toast
 *   → POOR (from better or first read) "Slow connection detected"
 *   → VERY_POOR                        "Very slow connection"
 *   → OFFLINE                          "You're offline"
 *   POOR/VERY_POOR → GOOD              "Connection restored"
 *   first reading after reconnect      only if still slow
 * ("You're back online" itself is emitted on the browser `online` event.)
 */
export function getQualityTransitionNotice(
  from: NetworkQuality,
  to: NetworkQuality,
  context: { afterReconnect: boolean; veryPoorReason: VeryPoorReason | null }
): NetworkNotice | null {
  if (from === to) return null;

  if (to === "offline") {
    return {
      title: "You're offline",
      description: "Your messages will be queued and sent when your connection is restored.",
      variant: "destructive",
    };
  }

  if (context.afterReconnect) {
    if (to === "poor" || to === "very-poor") {
      return {
        title: "You're back online, but your connection is still slow.",
        description: "AI responses and uploads may take longer.",
        variant: "default",
      };
    }
    return null;
  }

  if (to === "very-poor") {
    return {
      title: context.veryPoorReason === "estimated-bandwidth" ? "Very slow connection detected" : "Very slow connection",
      description: describeVeryPoor(context.veryPoorReason),
      variant: "destructive",
    };
  }

  if (to === "poor" && (from === "good" || from === "moderate" || from === "unknown")) {
    return {
      title: "Slow connection detected",
      description: "AI responses and file uploads may take longer.",
      variant: "default",
    };
  }

  if (to === "good" && (from === "poor" || from === "very-poor")) {
    return {
      title: "Connection restored",
      description: "Your connection is back to normal.",
      variant: "success",
    };
  }

  return null;
}

export const BACK_ONLINE_NOTICE: NetworkNotice = {
  title: "You're back online",
  description: "Your connection has been restored.",
  variant: "success",
};
