/**
 * Task 15 — per-conversation COMPOSER drafts: the unsent text in the AI Tutor's message input.
 * (Not to be confused with the streaming "draft" answer text in hooks/useChatStream.ts / lib/draftStream.ts.)
 *
 * Browser-local only (localStorage). Never sent to the server, never written to MongoDB.
 *
 * KEY STRUCTURE (one key per conversation, so writes never read-modify-write a shared blob):
 *
 *     educopilot.composerDraft.v1.<userId>.<workspaceId>.<conversationId>
 *
 *   value: {"v":1,"text":"…","updatedAt":<epoch ms>}
 *
 * Every id segment must match ID_SEGMENT (ObjectId hex in practice); anything else is never persisted, so
 * a key can never be forged into another user's/workspace's namespace. Bump `v1` (KEY_VERSION) if the
 * value shape changes: old-version keys are then simply ignored and pruned as foreign.
 *
 * LIFECYCLE
 *   - written (debounced, see scheduleDraftWrite) while typing; an empty text removes the key;
 *   - removed when the message is sent (clearDraft) or the conversation is deleted (deleteConversationDraft,
 *     which also tombstones the key for this page's lifetime so a late write cannot resurrect it);
 *   - all drafts removed on logout (clearAllComposerDrafts);
 *   - when a user's drafts are first accessed, drafts of every OTHER user on this browser are removed
 *     (retainOnlyUser) — covers a session that expired without an explicit logout;
 *   - drafts older than DRAFT_TTL_MS are dropped, at most MAX_DRAFTS_PER_USER are kept (oldest evicted),
 *     a text longer than MAX_DRAFT_CHARS is kept in the in-page memory fallback only.
 *
 * FAILURE BEHAVIOUR: storage unavailable (disabled, private mode, SecurityError), quota exceeded and
 * malformed values never throw out of this module. A draft that cannot be written is kept in an in-page
 * memory fallback instead, so per-conversation drafts still work until the page is reloaded; only
 * persistence across reloads is lost.
 * No authentication or session material is ever stored here — only the ids in the key and the text.
 */

export const KEY_VERSION = "v1";
export const KEY_PREFIX = `educopilot.composerDraft.${KEY_VERSION}.`;
const ANY_VERSION_PREFIX = "educopilot.composerDraft.";
export const DRAFT_WRITE_DEBOUNCE_MS = 400;
export const MAX_DRAFT_CHARS = 20_000;
export const MAX_DRAFTS_PER_USER = 100;
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

export interface DraftScope {
  userId: string;
  workspaceId: string;
}

interface StoredDraft {
  v: 1;
  text: string;
  updatedAt: number;
}

/** Storage key for one conversation's draft, or null when any segment is not a safe id. */
export function draftKey(scope: DraftScope, conversationId: string): string | null {
  if (![scope.userId, scope.workspaceId, conversationId].every((segment) => ID_SEGMENT.test(segment))) {
    return null;
  }
  return `${KEY_PREFIX}${scope.userId}.${scope.workspaceId}.${conversationId}`;
}

function storage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null; // e.g. SecurityError when storage is blocked
  }
}

function allDraftKeys(store: Storage): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key && key.startsWith(ANY_VERSION_PREFIX)) keys.push(key);
    }
  } catch {
    // unreadable storage: nothing to enumerate
  }
  return keys;
}

function safeRemove(store: Storage, key: string): void {
  try {
    store.removeItem(key);
  } catch {
    // ignore
  }
}

function parse(raw: string | null): StoredDraft | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === "object" &&
      (value as StoredDraft).v === 1 &&
      typeof (value as StoredDraft).text === "string" &&
      typeof (value as StoredDraft).updatedAt === "number" &&
      Number.isFinite((value as StoredDraft).updatedAt)
    ) {
      return value as StoredDraft;
    }
  } catch {
    // fall through
  }
  return null;
}

// ---- in-page state: pending (debounced) writes and tombstones ------------------------------------------

const pendingWrites = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
/** Keys of conversations deleted during this page's lifetime. Conversation ids are never reused. */
const tombstones = new Set<string>();
let retainedUserId: string | null = null;
/** Drafts that could not be written to storage (unavailable / quota); used for this page only. */
const memoryFallback = new Map<string, string>();

function isQuotaError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "QuotaExceededError" || error.name === "NS_ERROR_DOM_QUOTA_REACHED" || error.code === 22)
  );
}

function userPrefix(userId: string): string {
  return `${KEY_PREFIX}${userId}.`;
}

/** Drops expired/malformed drafts of this user and evicts the oldest beyond `keep`. */
function pruneUser(store: Storage, userId: string, keep: number, protectKey?: string): void {
  const now = Date.now();
  const live: Array<{ key: string; updatedAt: number }> = [];
  for (const key of allDraftKeys(store)) {
    if (!key.startsWith(userPrefix(userId))) continue;
    let stored: StoredDraft | null = null;
    try {
      stored = parse(store.getItem(key));
    } catch {
      stored = null;
    }
    if (!stored || !stored.text || now - stored.updatedAt > DRAFT_TTL_MS) {
      safeRemove(store, key);
    } else if (key !== protectKey) {
      live.push({ key, updatedAt: stored.updatedAt });
    }
  }
  live.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const { key } of live.slice(Math.max(0, keep))) safeRemove(store, key);
}

function writeNow(key: string, text: string): void {
  if (tombstones.has(key)) return;
  memoryFallback.delete(key);
  const store = storage();
  if (!text) {
    if (store) safeRemove(store, key); // empty: the draft is gone
    return;
  }
  if (!store || text.length > MAX_DRAFT_CHARS) {
    // No storage, or too long to persist (never a truncated copy): keep it for this page only.
    if (store) safeRemove(store, key);
    memoryFallback.set(key, text);
    return;
  }
  const value = JSON.stringify({ v: 1, text, updatedAt: Date.now() } satisfies StoredDraft);
  try {
    store.setItem(key, value);
    return;
  } catch (error) {
    if (isQuotaError(error)) {
      // Make room among this user's own drafts, then try exactly once more.
      const userId = key.slice(KEY_PREFIX.length).split(".")[0];
      pruneUser(store, userId, Math.floor(MAX_DRAFTS_PER_USER / 2), key);
      try {
        store.setItem(key, value);
        return;
      } catch {
        // still full: fall through
      }
    }
  }
  // Could not persist: never lose the text while this page is open.
  safeRemove(store, key);
  memoryFallback.set(key, text);
}

/** Debounced write. The key is captured now, so a later conversation switch can never redirect it. */
export function scheduleDraftWrite(key: string, text: string, delayMs = DRAFT_WRITE_DEBOUNCE_MS): void {
  const existing = pendingWrites.get(key);
  if (existing) clearTimeout(existing.timer);
  if (tombstones.has(key)) {
    pendingWrites.delete(key);
    return;
  }
  const timer = setTimeout(() => {
    pendingWrites.delete(key);
    writeNow(key, text);
  }, delayMs);
  pendingWrites.set(key, { text, timer });
}

/** Writes a pending draft immediately (conversation switch, unmount, page hide). */
export function flushDraftWrite(key: string): void {
  const pending = pendingWrites.get(key);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingWrites.delete(key);
  writeNow(key, pending.text);
}

export function flushAllDraftWrites(): void {
  for (const key of [...pendingWrites.keys()]) flushDraftWrite(key);
}

function cancelPending(key: string): void {
  const pending = pendingWrites.get(key);
  if (pending) clearTimeout(pending.timer);
  pendingWrites.delete(key);
}

/** The newest known draft for `key`: a not-yet-written pending value wins over storage. */
export function readDraft(key: string): string {
  if (tombstones.has(key)) return "";
  const pending = pendingWrites.get(key);
  if (pending) return pending.text;
  const inMemory = memoryFallback.get(key);
  if (inMemory !== undefined) return inMemory;
  const store = storage();
  if (!store) return "";
  let raw: string | null = null;
  try {
    raw = store.getItem(key);
  } catch {
    return "";
  }
  if (raw === null) return "";
  const stored = parse(raw);
  if (!stored || Date.now() - stored.updatedAt > DRAFT_TTL_MS || stored.text.length > MAX_DRAFT_CHARS) {
    safeRemove(store, key); // malformed, expired or oversized: discard instead of crashing or restoring junk
    return "";
  }
  return stored.text;
}

/** Removes a draft now (after a successful send). Not tombstoned: the user may type a new draft later. */
export function clearDraft(key: string): void {
  cancelPending(key);
  memoryFallback.delete(key);
  const store = storage();
  if (store) safeRemove(store, key);
}

/** Removes a deleted conversation's draft and blocks any late write to it for this page's lifetime. */
export function deleteConversationDraft(scope: DraftScope, conversationId: string): void {
  const key = draftKey(scope, conversationId);
  if (!key) return;
  tombstones.add(key);
  clearDraft(key);
}

/**
 * Called when a signed-in user's drafts are first used on this page: removes every other user's drafts
 * (and any older key version) from this browser, then prunes this user's expired/excess drafts.
 */
export function retainOnlyUser(userId: string): void {
  if (retainedUserId === userId) return;
  const store = storage();
  if (!store) return;
  retainedUserId = userId;
  for (const key of [...memoryFallback.keys()]) {
    if (!key.startsWith(userPrefix(userId))) memoryFallback.delete(key);
  }
  for (const key of allDraftKeys(store)) {
    if (!key.startsWith(userPrefix(userId))) safeRemove(store, key);
  }
  pruneUser(store, userId, MAX_DRAFTS_PER_USER);
}

/** Logout: cancel every pending write and remove every composer draft on this browser. */
export function clearAllComposerDrafts(): void {
  for (const key of [...pendingWrites.keys()]) cancelPending(key);
  memoryFallback.clear();
  retainedUserId = null;
  const store = storage();
  if (!store) return;
  for (const key of allDraftKeys(store)) safeRemove(store, key);
}

/** Test-only: resets this module's in-page state. */
export function __resetComposerDraftStateForTests(): void {
  for (const key of [...pendingWrites.keys()]) cancelPending(key);
  tombstones.clear();
  memoryFallback.clear();
  retainedUserId = null;
}
