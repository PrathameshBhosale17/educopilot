/**
 * Task 17 — client-side expired-session detection and recovery.
 *
 * THE CONTRACT (verified against every protected route in app/api): when `auth()` finds no valid
 * session — the JWT expired, or it was revoked by a logout elsewhere (lib/authCallbacks.ts returns null
 * for a revoked `sid`) — the route answers exactly
 *
 *     401  {"error": "Unauthorized."}
 *
 * A session expiry is recognised ONLY by that status + body on a same-origin `/api/…` request that is
 * not an Auth.js endpoint (`/api/auth/…`) or a public one (`/api/health`, `/api/network-check`).
 * Everything else is left alone, in particular:
 *   - `/api/chat` 401 {"error":"Query service authentication failed."} — the BACKEND service token was
 *     rejected (a configuration problem); the user's session is fine;
 *   - 400/403/404/409/429/5xx, aborted requests and network failures (fetch rejects).
 *
 * RECOVERY (once per page, however many requests fail at the same time):
 *   1. listeners run (useChatStream stops an in-flight answer);
 *   2. `useAppStore.logout()` — clears session, workspace, conversation, chat state and, through
 *      Task 15, every composer draft on this browser;
 *   3. the React Query cache is cleared (no previous-user data can be served from it);
 *   4. Auth.js `signOut({redirect: false})`, best effort with a timeout — removes the stale cookie and
 *      runs the existing server-side revocation event (unchanged);
 *   5. a full-page navigation to `/login?reason=session-expired&callbackUrl=<safe current path>`,
 *      which also discards every in-memory structure of the old session.
 * Nothing on the server is deleted (conversations, files, messages are untouched).
 *
 * An intentional logout (components/shared/logout-menu-item.tsx) calls `markIntentionalLogout()`
 * first, so the 401s and the "unauthenticated" session state it causes never start a second flow.
 */

import { signOut } from "next-auth/react";
import type { QueryClient } from "@tanstack/react-query";

import { useAppStore } from "@/store/appStore";
import { loginPath } from "@/lib/callbackUrl";

export const SESSION_UNAUTHORIZED_ERROR = "Unauthorized.";
const PUBLIC_API_PREFIXES = ["/api/auth/", "/api/health", "/api/network-check"];
const SIGN_OUT_TIMEOUT_MS = 3000;

type Listener = () => void;

const listeners = new Set<Listener>();
let recoveryStarted = false;
let intentionalLogout = false;
let registeredQueryClient: QueryClient | null = null;

/** Injectable for tests (jsdom cannot navigate). */
export const sessionExpiryDeps = {
  navigate: (url: string) => window.location.assign(url),
  signOut: () => signOut({ redirect: false }),
  currentPath: () => `${window.location.pathname}${window.location.search}`,
};

function requestUrl(input: RequestInfo | URL): string | null {
  try {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
  } catch {
    return null;
  }
}

/** A same-origin, protected application API path (never an Auth.js or public endpoint). */
export function isProtectedApiRequest(rawUrl: string | null, origin = window.location.origin): boolean {
  if (!rawUrl) return false;
  let url: URL;
  try {
    url = new URL(rawUrl, origin);
  } catch {
    return false;
  }
  if (url.origin !== origin || !url.pathname.startsWith("/api/")) return false;
  return !PUBLIC_API_PREFIXES.some((prefix) => url.pathname === prefix.replace(/\/$/, "") || url.pathname.startsWith(prefix));
}

/** The session-expiry contract: 401 + {"error":"Unauthorized."} from a protected application API. */
export function isSessionExpiryResponse(rawUrl: string | null, status: number, body: unknown): boolean {
  return (
    status === 401 &&
    isProtectedApiRequest(rawUrl) &&
    typeof body === "object" &&
    body !== null &&
    (body as { error?: unknown }).error === SESSION_UNAUTHORIZED_ERROR
  );
}

/** Registers a callback run at the start of recovery (e.g. stop streaming). Returns an unsubscribe. */
export function onSessionExpired(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function registerQueryClient(client: QueryClient): () => void {
  registeredQueryClient = client;
  return () => {
    if (registeredQueryClient === client) registeredQueryClient = null;
  };
}

/** Clears every cached query (used on logout, expiry and a new sign-in). */
export function clearClientQueryCache(): void {
  registeredQueryClient?.clear();
}

/** Called before an explicit logout so its own 401s / unauthenticated state never trigger recovery. */
export function markIntentionalLogout(): void {
  intentionalLogout = true;
}

/** The explicit logout failed and the user stays signed in: expiry handling applies again. */
export function clearIntentionalLogout(): void {
  intentionalLogout = false;
}

export function isSessionRecoveryInProgress(): boolean {
  return recoveryStarted;
}

/**
 * Local cleanup of the signed-out user's client state (no network). Used by recovery and by the login
 * page when it is reached with ?reason=session-expired AND probeSessionEnded() confirms there is no
 * valid session (e.g. after a reload with an expired cookie).
 */
export function clearSignedOutClientState(): void {
  useAppStore.getState().logout(); // includes Task 15 clearAllComposerDrafts()
  clearClientQueryCache();
}

/**
 * Runs the recovery flow once. Returns false (and does nothing) when a flow already started or an
 * intentional logout is in progress.
 */
export async function handleSessionExpired(): Promise<boolean> {
  if (recoveryStarted || intentionalLogout) return false;
  recoveryStarted = true;

  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // one failing listener must not block the recovery
    }
  }

  clearSignedOutClientState();

  try {
    await Promise.race([
      sessionExpiryDeps.signOut(),
      new Promise((resolve) => setTimeout(resolve, SIGN_OUT_TIMEOUT_MS)),
    ]);
  } catch {
    // The session is already invalid server-side; a failed sign-out only leaves a dead cookie behind.
  }

  let callbackPath: string | null = null;
  try {
    callbackPath = sessionExpiryDeps.currentPath();
  } catch {
    callbackPath = null;
  }
  sessionExpiryDeps.navigate(loginPath({ sessionExpired: true, callbackPath }));
  return true;
}

/** A cheap, read-only protected endpoint used to confirm a suspected expiry. */
export const SESSION_PROBE_URL = "/api/workspaces";

/**
 * Confirms a SUSPECTED expiry before acting on it. Auth.js's client reports "unauthenticated" not only
 * when the session ended but also when its own session request failed (next-auth/lib/client.js
 * `fetchData` returns null on any error, including a network failure). So that signal alone never logs
 * anyone out: a protected request must answer the session contract. A network failure, a 5xx or a
 * successful answer all mean "not expired" and nothing is cleared.
 */
export async function confirmSessionExpired(): Promise<boolean> {
  if (recoveryStarted || intentionalLogout) return false;
  if (!(await probeSessionEnded())) return false;
  return handleSessionExpired();
}

/**
 * True only when a protected API answers the session contract right now, i.e. this browser genuinely
 * has no valid session. False for a still-valid session (200), any other status, a non-contract body
 * and a network failure. Used before any destructive LOCAL cleanup that is not driven by an observed
 * 401 (the "unauthenticated" signal above, and the login page's ?reason=session-expired, which is just
 * a URL parameter anyone could link to).
 */
export async function probeSessionEnded(): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(SESSION_PROBE_URL, { cache: "no-store" });
  } catch {
    return false; // offline / network failure: not an expiry
  }
  if (response.status !== 401) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return isSessionExpiryResponse(SESSION_PROBE_URL, response.status, body);
}

let installedOriginal: typeof fetch | null = null;
let installedWrapper: typeof fetch | null = null;

/**
 * Observes every same-origin fetch (component requests, React Query, the AI SDK chat transport, which
 * resolves `globalThis.fetch` per request). The response itself is returned untouched; only a 401 on a
 * protected API is inspected, through a clone. Returns an uninstall function.
 */
export function installSessionExpiryFetchObserver(): () => void {
  if (typeof window === "undefined" || installedWrapper) {
    return () => undefined;
  }
  const original = window.fetch;
  const wrapper: typeof fetch = async (input, init) => {
    const response = await original.call(window, input, init);
    if (response.status === 401 && !recoveryStarted && !intentionalLogout) {
      const url = requestUrl(input);
      if (isProtectedApiRequest(url)) {
        response
          .clone()
          .json()
          .then((body: unknown) => {
            if (isSessionExpiryResponse(url, response.status, body)) void handleSessionExpired();
          })
          .catch(() => undefined); // not JSON: not the session contract
      }
    }
    return response;
  };
  installedOriginal = original;
  installedWrapper = wrapper;
  window.fetch = wrapper;
  return () => {
    if (window.fetch === wrapper && installedOriginal) window.fetch = installedOriginal;
    installedOriginal = null;
    installedWrapper = null;
  };
}

/** Test-only: resets module state. */
export function __resetSessionExpiryForTests(): void {
  listeners.clear();
  recoveryStarted = false;
  intentionalLogout = false;
  registeredQueryClient = null;
  if (installedWrapper && window.fetch === installedWrapper && installedOriginal) window.fetch = installedOriginal;
  installedOriginal = null;
  installedWrapper = null;
}
