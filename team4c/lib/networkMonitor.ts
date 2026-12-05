import {
  INITIAL_STABILITY,
  classifyLatency,
  computeThroughputMbps,
  evaluateNetworkSample,
  stabilizeQuality,
  trendFromStability,
  type NetworkQuality,
  type StabilityState,
  type VeryPoorReason,
} from "@/lib/networkQuality";
import { useAppStore } from "@/store/appStore";
import { useNetworkQualityStore, type NetworkQualitySnapshot } from "@/store/networkQualityStore";

/**
 * Network Intelligence — the browser-side monitoring engine (client-only).
 *
 * ONE module-level monitor per tab, started by components/network/
 * NetworkMonitor.tsx (reference-counted, so React Strict Mode's double
 * mount and multiple mounts are safe). It gathers signals, runs the pure
 * evaluation + hysteresis from lib/networkQuality.ts, and writes the result
 * to store/networkQualityStore.ts. Nothing else in the app measures the
 * network; other code only *reports* outcomes via reportNetworkFailure()/
 * reportNetworkSuccess().
 *
 * It does NOT replace the existing offline handling: the OfflineQueue
 * (components/chat/OfflineQueue.ts) and its `online`-event flush in
 * hooks/useChatStream.ts are untouched and keep working independently.
 * Callers classify their own failures with the existing `isNetworkError`
 * (see lib/networkErrors.ts) before reporting them here.
 *
 * Bandwidth cost: a latency check is two tiny (~20-byte) requests. A
 * bandwidth check downloads one 128 KiB payload, and only runs on first
 * load, reconnect, a connection-type change, an explicit "Check
 * connection", recovery from a slow state, or when the browser offers no
 * estimate at all — never more than once per BANDWIDTH_MIN_INTERVAL_MS
 * automatically, never while Data Saver is on, and never while an AI
 * response is streaming or a file is uploading.
 */

export const NETWORK_CHECK_ENDPOINT = "/api/network-check";

export const NETWORK_MONITOR_CONFIG = {
  /** Periodic check cadence while the tab is visible and the user active. */
  checkIntervalMs: 45_000,
  /** Automatic checks never run closer together than this. */
  minAutoCheckGapMs: 5_000,
  /** Delay before re-checking after a reported request failure. */
  failureRecheckDelayMs: 1_500,
  latencyTimeoutMs: 5_000,
  /** Take the fastest of N pings — the first may include connection setup
   * (or, in development, on-demand route compilation). */
  latencySamples: 2,
  bandwidthTimeoutMs: 8_000,
  bandwidthMinIntervalMs: 3 * 60_000,
  /** A measured figure older than this is no longer used for rating. */
  measuredDownlinkMaxAgeMs: 10 * 60_000,
  failureWindowMs: 60_000,
  inactivityThresholdMs: 5 * 60_000,
  /** When the tab becomes visible, re-check if the last check is older. */
  staleOnVisibleMs: 30_000,
  /** Payloads smaller than this are not trusted for a throughput figure. */
  minBandwidthPayloadBytes: 16 * 1024,
} as const;

type CheckReason =
  | "initial"
  | "interval"
  | "online"
  | "visible"
  | "activity"
  | "connection-change"
  | "failure"
  | "manual";

export type NetworkMonitorEvent =
  | { type: "online" }
  | {
      type: "quality-change";
      from: NetworkQuality;
      to: NetworkQuality;
      afterReconnect: boolean;
      veryPoorReason: VeryPoorReason | null;
    };

// ---------------------------------------------------------------------------
// Network Information API (feature-detected — never assumed to exist)
// ---------------------------------------------------------------------------

interface NetworkInformationLike extends EventTarget {
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
  saveData?: boolean;
}

export interface ConnectionInfo {
  supported: boolean;
  effectiveType: string | null;
  /** Browser-estimated downlink in Mbps — NOT a measured speed. */
  downlink: number | null;
  rtt: number | null;
  saveData: boolean | null;
}

export function getNetworkInformation(): NetworkInformationLike | null {
  if (typeof navigator === "undefined") {
    return null;
  }
  const nav = navigator as Navigator & {
    connection?: NetworkInformationLike;
    mozConnection?: NetworkInformationLike;
    webkitConnection?: NetworkInformationLike;
  };
  return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null;
}

function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function readConnectionInfo(): ConnectionInfo {
  const connection = getNetworkInformation();
  if (!connection) {
    return { supported: false, effectiveType: null, downlink: null, rtt: null, saveData: null };
  }
  return {
    supported: true,
    effectiveType: typeof connection.effectiveType === "string" ? connection.effectiveType : null,
    // Chrome reports 0 when it has no estimate — treated as "unknown".
    downlink: finitePositive(connection.downlink),
    rtt: finitePositive(connection.rtt),
    saveData: typeof connection.saveData === "boolean" ? connection.saveData : null,
  };
}

// ---------------------------------------------------------------------------
// Module state (one monitor per tab)
// ---------------------------------------------------------------------------

let refCount = 0;
let intervalId: ReturnType<typeof setInterval> | null = null;
let failureRecheckTimer: ReturnType<typeof setTimeout> | null = null;
let inflight: Promise<void> | null = null;
let activeController: AbortController | null = null;
let lastCheckStartedAt = 0;
let lastActivityAt = 0;
let lastBandwidthAttemptAt = 0;
let failureTimestamps: number[] = [];
let afterReconnect = false;
let removeListeners: (() => void) | null = null;
const eventListeners = new Set<(event: NetworkMonitorEvent) => void>();

const cfg = NETWORK_MONITOR_CONFIG;

function store() {
  return useNetworkQualityStore.getState();
}

function emit(event: NetworkMonitorEvent) {
  for (const listener of eventListeners) {
    try {
      listener(event);
    } catch {
      // A misbehaving listener must never break monitoring.
    }
  }
}

export function subscribeNetworkEvents(listener: (event: NetworkMonitorEvent) => void): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

function isBrowserOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function isUserActive(): boolean {
  return Date.now() - lastActivityAt < cfg.inactivityThresholdMs;
}

/** An AI response is streaming or a file is uploading — measuring now
 * would both compete with it and produce a misleading figure. */
function isTransferBusy(): boolean {
  const app = useAppStore.getState();
  return app.chat.isStreaming || Object.values(app.uploads).some((upload) => upload.status === "uploading");
}

function pruneFailures(at: number) {
  failureTimestamps = failureTimestamps.filter((timestamp) => at - timestamp < cfg.failureWindowMs);
}

function recordFailure() {
  const at = Date.now();
  failureTimestamps.push(at);
  pruneFailures(at);
  store().update({
    consecutiveFailures: store().snapshot.consecutiveFailures + 1,
    recentFailureCount: failureTimestamps.length,
  });
}

function recordSuccess() {
  store().update({ consecutiveFailures: 0, lastSuccessAt: Date.now() });
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

type ProbeOutcome =
  | { kind: "ok"; response: Response; startedAt: number }
  | { kind: "timeout" | "aborted" | "network-error" };

/** fetch() with its own timeout, also cancelled if `parentSignal` aborts.
 * (Implemented by hand rather than AbortSignal.any/timeout for older
 * Safari/Firefox compatibility.) */
async function probe(url: string, parentSignal: AbortSignal, timeoutMs: number): Promise<ProbeOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener("abort", onParentAbort);

  try {
    const startedAt = performance.now();
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      // No cookies/credentials: the probe carries no user information.
      credentials: "omit",
      signal: controller.signal,
    });
    return { kind: "ok", response, startedAt };
  } catch {
    if (timedOut) return { kind: "timeout" };
    if (parentSignal.aborted) return { kind: "aborted" };
    // Apart from aborts, fetch() only rejects when the request never
    // reached the server (TypeError) — i.e. a network-level failure.
    return { kind: "network-error" };
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

export interface LatencyResult {
  latencyMs: number | null;
  /** A network-level failure (unreachable / timed out) — NOT an HTTP error. */
  failed: boolean;
  timedOut: boolean;
  aborted: boolean;
}

/**
 * start = performance.now() → tiny GET → body read → end; latency = end - start.
 * An HTTP error status still means the server was reached, so it counts
 * as a valid round trip, never as a user network failure.
 */
export async function measureLatency(signal: AbortSignal): Promise<LatencyResult> {
  const samples: number[] = [];
  for (let i = 0; i < cfg.latencySamples; i += 1) {
    const outcome = await probe(`${NETWORK_CHECK_ENDPOINT}?_=${Date.now()}`, signal, cfg.latencyTimeoutMs);
    if (outcome.kind === "ok") {
      try {
        await outcome.response.arrayBuffer();
      } catch {
        // Body interrupted — the round trip still happened.
      }
      samples.push(performance.now() - outcome.startedAt);
      continue;
    }
    if (samples.length > 0) {
      break;
    }
    if (outcome.kind === "aborted") {
      return { latencyMs: null, failed: false, timedOut: false, aborted: true };
    }
    if (outcome.kind === "timeout") {
      // At least `latencyTimeoutMs` — a real (lower-bound) observation.
      return { latencyMs: cfg.latencyTimeoutMs, failed: true, timedOut: true, aborted: false };
    }
    return { latencyMs: null, failed: true, timedOut: false, aborted: false };
  }
  return { latencyMs: Math.round(Math.min(...samples)), failed: false, timedOut: false, aborted: false };
}

/**
 * Downloads the endpoint's fixed 128 KiB payload once and computes Mbps
 * (see computeThroughputMbps). Returns null on any failure — callers fall
 * back to the browser estimate, latency, and request outcomes.
 */
export async function measureBandwidth(latencyMs: number | null, signal: AbortSignal): Promise<number | null> {
  const outcome = await probe(
    `${NETWORK_CHECK_ENDPOINT}?payload=bandwidth&_=${Date.now()}`,
    signal,
    cfg.bandwidthTimeoutMs
  );
  if (outcome.kind !== "ok" || !outcome.response.ok) {
    return null;
  }
  try {
    const body = await outcome.response.arrayBuffer();
    const totalMs = performance.now() - outcome.startedAt;
    if (body.byteLength < cfg.minBandwidthPayloadBytes) {
      return null;
    }
    return computeThroughputMbps(body.byteLength, totalMs, latencyMs);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function freshMeasurement(snapshot: NetworkQualitySnapshot, at: number): number | null {
  return snapshot.measuredDownlink !== null &&
    snapshot.measuredDownlinkAt !== null &&
    at - snapshot.measuredDownlinkAt < cfg.measuredDownlinkMaxAgeMs
    ? snapshot.measuredDownlink
    : null;
}

function shouldMeasureBandwidth(reason: CheckReason, connection: ConnectionInfo, latency: LatencyResult): boolean {
  if (latency.failed) return false;
  const manual = reason === "manual";
  if (manual) return true;
  if (connection.saveData) return false;
  if (isTransferBusy()) return false;
  const at = Date.now();
  if (at - lastBandwidthAttemptAt < cfg.bandwidthMinIntervalMs) return false;

  if (reason === "initial" || reason === "online" || reason === "connection-change") {
    return true;
  }
  const committed = store().stability.committed;
  const latencyLooksHealthy =
    latency.latencyMs !== null && ["excellent", "good"].includes(classifyLatency(latency.latencyMs));
  const recoveringFromSlow = (committed === "poor" || committed === "very-poor") && latencyLooksHealthy;
  const uncertain = connection.downlink === null && freshMeasurement(store().snapshot, at) === null;
  return recoveringFromSlow || uncertain;
}

function commit(next: StabilityState, patch: Partial<NetworkQualitySnapshot>) {
  const previous = store().stability.committed;
  store().update({ ...patch, quality: next.committed, trend: trendFromStability(next) }, next);
  if (previous !== next.committed) {
    emit({
      type: "quality-change",
      from: previous,
      to: next.committed,
      afterReconnect,
      veryPoorReason: patch.veryPoorReason ?? null,
    });
  }
}

async function performCheck(reason: CheckReason, signal: AbortSignal): Promise<void> {
  const connection = readConnectionInfo();
  const latency = await measureLatency(signal);
  if (latency.aborted || signal.aborted || !isBrowserOnline()) {
    return;
  }
  if (latency.failed) {
    recordFailure();
  } else {
    recordSuccess();
  }

  const before = store().snapshot;
  let measuredDownlink = before.measuredDownlink;
  let measuredDownlinkAt = before.measuredDownlinkAt;

  if (shouldMeasureBandwidth(reason, connection, latency)) {
    lastBandwidthAttemptAt = Date.now();
    const mbps = await measureBandwidth(latency.latencyMs, signal);
    if (signal.aborted || !isBrowserOnline()) {
      return;
    }
    if (mbps !== null) {
      measuredDownlink = mbps;
      measuredDownlinkAt = Date.now();
    }
  }

  const at = Date.now();
  const measuredFresh = freshMeasurement({ ...before, measuredDownlink, measuredDownlinkAt }, at);
  const evaluation = evaluateNetworkSample({
    latencyMs: latency.latencyMs,
    measuredDownlinkMbps: measuredFresh,
    estimatedDownlinkMbps: connection.downlink,
    estimatedRttMs: connection.rtt,
    effectiveType: connection.effectiveType,
    consecutiveFailures: store().snapshot.consecutiveFailures,
  });

  pruneFailures(at);
  const next = stabilizeQuality(store().stability, evaluation.quality, {
    hasRecentFailure: latency.failed || failureTimestamps.length > 0,
    // An explicit "Check connection" is a deliberate fresh assessment —
    // the user sees its result immediately.
    force: reason === "manual",
  });

  const veryPoorReason =
    next.committed !== "very-poor"
      ? null
      : evaluation.quality === "very-poor"
        ? evaluation.veryPoorReason
        : store().snapshot.veryPoorReason;

  commit(next, {
    isOnline: true,
    latency: latency.latencyMs,
    latencyTimedOut: latency.timedOut,
    estimatedDownlink: connection.downlink,
    measuredDownlink: measuredFresh,
    measuredDownlinkAt: measuredFresh !== null ? measuredDownlinkAt : null,
    downlink: evaluation.bandwidthMbps,
    downlinkSource: evaluation.bandwidthSource,
    effectiveType: connection.effectiveType,
    rtt: connection.rtt,
    saveData: connection.saveData,
    connectionApiSupported: connection.supported,
    lastChecked: at,
    recentFailureCount: failureTimestamps.length,
    score: evaluation.score,
    veryPoorReason,
  });
  afterReconnect = false;
}

function runCheck(reason: CheckReason): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }
  if (inflight) {
    return inflight;
  }
  if (!isBrowserOnline()) {
    goOffline();
    return Promise.resolve();
  }
  const at = Date.now();
  const bypassGap = reason === "manual" || reason === "online" || reason === "initial";
  if (!bypassGap && at - lastCheckStartedAt < cfg.minAutoCheckGapMs) {
    return Promise.resolve();
  }
  lastCheckStartedAt = at;

  const controller = new AbortController();
  activeController = controller;
  store().update({ isChecking: true });

  const run: Promise<void> = performCheck(reason, controller.signal)
    .catch(() => {
      // Monitoring must never surface an unhandled rejection to the app.
    })
    .finally(() => {
      if (activeController === controller) activeController = null;
      if (inflight === run) inflight = null;
      if (!inflight && store().snapshot.isChecking) store().update({ isChecking: false });
    });
  inflight = run;
  return run;
}

// ---------------------------------------------------------------------------
// Scheduling & browser events
// ---------------------------------------------------------------------------

function startInterval() {
  if (intervalId !== null || refCount === 0) return;
  intervalId = setInterval(() => {
    if (!isDocumentVisible() || !isBrowserOnline() || !isUserActive() || isTransferBusy()) {
      return;
    }
    void runCheck("interval");
  }, cfg.checkIntervalMs);
}

function stopInterval() {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
}

function goOffline() {
  activeController?.abort();
  if (failureRecheckTimer !== null) {
    clearTimeout(failureRecheckTimer);
    failureRecheckTimer = null;
  }
  stopInterval();
  const offline: StabilityState = { ...INITIAL_STABILITY, committed: "offline" };
  commit(offline, { isOnline: false, isChecking: false, veryPoorReason: null });
}

function handleOffline() {
  goOffline();
}

function handleOnline() {
  // Online ≠ good: drop back to "unknown" until a fresh check says otherwise.
  failureTimestamps = [];
  afterReconnect = true;
  store().update(
    { isOnline: true, quality: "unknown", trend: "stable", consecutiveFailures: 0, recentFailureCount: 0 },
    INITIAL_STABILITY
  );
  emit({ type: "online" });
  if (isDocumentVisible()) startInterval();
  void runCheck("online");
}

function handleVisibilityChange() {
  if (!isDocumentVisible()) {
    stopInterval();
    return;
  }
  if (!isBrowserOnline()) return;
  startInterval();
  const lastChecked = store().snapshot.lastChecked;
  if (lastChecked === null || Date.now() - lastChecked > cfg.staleOnVisibleMs) {
    void runCheck("visible");
  }
}

function handleActivity() {
  const at = Date.now();
  const wasInactive = at - lastActivityAt >= cfg.inactivityThresholdMs;
  lastActivityAt = at;
  if (!wasInactive) return;
  const lastChecked = store().snapshot.lastChecked;
  if (lastChecked === null || at - lastChecked > cfg.checkIntervalMs) {
    void runCheck("activity");
  }
}

function handleConnectionChange() {
  void runCheck("connection-change");
}

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

function setup() {
  lastActivityAt = Date.now();
  window.addEventListener("online", handleOnline);
  window.addEventListener("offline", handleOffline);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  for (const eventName of ACTIVITY_EVENTS) {
    window.addEventListener(eventName, handleActivity, { passive: true });
  }
  const connection = getNetworkInformation();
  connection?.addEventListener?.("change", handleConnectionChange);

  removeListeners = () => {
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("offline", handleOffline);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    for (const eventName of ACTIVITY_EVENTS) {
      window.removeEventListener(eventName, handleActivity);
    }
    connection?.removeEventListener?.("change", handleConnectionChange);
  };

  const info = readConnectionInfo();
  store().update({
    connectionApiSupported: info.supported,
    effectiveType: info.effectiveType,
    estimatedDownlink: info.downlink,
    rtt: info.rtt,
    saveData: info.saveData,
    isOnline: isBrowserOnline(),
  });

  if (!isBrowserOnline()) {
    goOffline();
    return;
  }
  if (isDocumentVisible()) startInterval();
  void runCheck("initial");
}

function teardown() {
  removeListeners?.();
  removeListeners = null;
  stopInterval();
  if (failureRecheckTimer !== null) {
    clearTimeout(failureRecheckTimer);
    failureRecheckTimer = null;
  }
  activeController?.abort();
  activeController = null;
  inflight = null;
  afterReconnect = false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Starts monitoring (idempotent, reference-counted). Returns a stop function. */
export function startNetworkMonitor(): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  refCount += 1;
  if (refCount === 1) {
    setup();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    refCount -= 1;
    if (refCount === 0) {
      teardown();
    }
  };
}

/** Explicit "Check connection": latency + connection info + a small
 * bandwidth measurement, committed immediately. */
export function recheckNetwork(): Promise<void> {
  return runCheck("manual");
}

/**
 * Called by network-dependent features (chat, uploads) when a request fails
 * at the NETWORK level (fetch/XHR never reached the server). Never call this
 * for an HTTP error status — a 500 means the network worked. Triggers a
 * prompt re-check if the monitor is running.
 */
export function reportNetworkFailure(): void {
  if (typeof window === "undefined") return;
  recordFailure();
  if (refCount === 0 || failureRecheckTimer !== null || !isBrowserOnline()) return;
  const delay = Math.max(
    cfg.failureRecheckDelayMs,
    lastCheckStartedAt + cfg.minAutoCheckGapMs - Date.now()
  );
  failureRecheckTimer = setTimeout(() => {
    failureRecheckTimer = null;
    void runCheck("failure");
  }, delay);
}

/** Called when a network-dependent request reached the server (any HTTP
 * status) — evidence that connectivity is working. */
export function reportNetworkSuccess(): void {
  if (typeof window === "undefined") return;
  recordSuccess();
}

/** TEST-ONLY: resets module state between tests. */
export function __resetNetworkMonitorForTests(): void {
  teardown();
  refCount = 0;
  lastCheckStartedAt = 0;
  lastActivityAt = 0;
  lastBandwidthAttemptAt = 0;
  failureTimestamps = [];
  eventListeners.clear();
  useNetworkQualityStore.getState().reset();
}
