import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetComposerDraftStateForTests,
  clearAllComposerDrafts,
  clearDraft,
  deleteConversationDraft,
  draftKey,
  DRAFT_TTL_MS,
  DRAFT_WRITE_DEBOUNCE_MS,
  flushAllDraftWrites,
  flushDraftWrite,
  KEY_PREFIX,
  MAX_DRAFT_CHARS,
  MAX_DRAFTS_PER_USER,
  readDraft,
  retainOnlyUser,
  scheduleDraftWrite,
} from "@/lib/composerDrafts";

/** Task 15 — lib/composerDrafts.ts against jsdom's localStorage (isolated per test) and mocked failures. */

const U1 = "aaaaaaaaaaaaaaaaaaaaaaaa";
const U2 = "bbbbbbbbbbbbbbbbbbbbbbbb";
const W1 = "111111111111111111111111";
const W2 = "222222222222222222222222";
const C1 = "c00000000000000000000001";
const C2 = "c00000000000000000000002";

const key = (userId = U1, workspaceId = W1, conversationId = C1) => draftKey({ userId, workspaceId }, conversationId)!;
const writeNow = (k: string, text: string) => {
  scheduleDraftWrite(k, text);
  flushDraftWrite(k);
};

beforeEach(() => {
  localStorage.clear();
  __resetComposerDraftStateForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("keys", () => {
  it("are versioned, predictable and scoped by user, workspace and conversation", () => {
    expect(key()).toBe(`educopilot.composerDraft.v1.${U1}.${W1}.${C1}`);
    expect(KEY_PREFIX).toBe("educopilot.composerDraft.v1.");
    expect(new Set([key(), key(U2), key(U1, W2), key(U1, W1, C2)]).size).toBe(4);
  });

  it("refuse unsafe id segments (no key forging across namespaces)", () => {
    expect(draftKey({ userId: `${U1}.${W2}`, workspaceId: W1 }, C1)).toBeNull();
    expect(draftKey({ userId: U1, workspaceId: "" }, C1)).toBeNull();
    expect(draftKey({ userId: U1, workspaceId: W1 }, "../x")).toBeNull();
    expect(draftKey({ userId: U1, workspaceId: W1 }, "a".repeat(65))).toBeNull();
  });
});

describe("read / write", () => {
  it("round-trips text and stores only {v, text, updatedAt} — no auth or session material", () => {
    writeNow(key(), "half-written question");
    expect(readDraft(key())).toBe("half-written question");
    const stored = JSON.parse(localStorage.getItem(key())!);
    expect(Object.keys(stored).sort()).toEqual(["text", "updatedAt", "v"]);
    expect(stored).toMatchObject({ v: 1, text: "half-written question" });
  });

  it("debounces writes: nothing is stored until the delay passes; the last text wins", () => {
    vi.useFakeTimers();
    scheduleDraftWrite(key(), "a");
    scheduleDraftWrite(key(), "ab");
    scheduleDraftWrite(key(), "abc");
    expect(localStorage.getItem(key())).toBeNull();
    expect(readDraft(key())).toBe("abc"); // a pending value is still the newest known draft
    vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS);
    expect(JSON.parse(localStorage.getItem(key())!).text).toBe("abc");
  });

  it("writes one setItem per debounce window, not one per keystroke", () => {
    vi.useFakeTimers();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    for (const ch of "a fairly long question typed quickly") scheduleDraftWrite(key(), ch);
    vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("flushAllDraftWrites writes every pending draft to its own key", () => {
    vi.useFakeTimers();
    scheduleDraftWrite(key(U1, W1, C1), "one");
    scheduleDraftWrite(key(U1, W1, C2), "two");
    flushAllDraftWrites();
    expect(readDraft(key(U1, W1, C1))).toBe("one");
    expect(readDraft(key(U1, W1, C2))).toBe("two");
  });

  it("an empty text removes the key", () => {
    writeNow(key(), "something");
    writeNow(key(), "");
    expect(localStorage.getItem(key())).toBeNull();
  });

  it("clearDraft removes the stored and the pending draft of ONE conversation only", () => {
    writeNow(key(U1, W1, C2), "keep me");
    scheduleDraftWrite(key(), "pending");
    clearDraft(key());
    flushAllDraftWrites();
    expect(readDraft(key())).toBe("");
    expect(readDraft(key(U1, W1, C2))).toBe("keep me");
  });

  it("a text longer than MAX_DRAFT_CHARS is not persisted (and never truncated); at the limit it is", () => {
    writeNow(key(), "x".repeat(MAX_DRAFT_CHARS));
    expect(readDraft(key())).toHaveLength(MAX_DRAFT_CHARS);
    writeNow(key(), "x".repeat(MAX_DRAFT_CHARS + 1));
    expect(localStorage.getItem(key())).toBeNull();
    expect(readDraft(key())).toHaveLength(MAX_DRAFT_CHARS + 1); // still available in this page
  });
});

describe("malformed and expired data", () => {
  it.each([
    ["not JSON", "{oops"],
    ["JSON null", "null"],
    ["a bare string", JSON.stringify("text")],
    ["wrong version", JSON.stringify({ v: 2, text: "x", updatedAt: Date.now() })],
    ["text not a string", JSON.stringify({ v: 1, text: 42, updatedAt: Date.now() })],
    ["missing updatedAt", JSON.stringify({ v: 1, text: "x" })],
    ["array", JSON.stringify([1, 2])],
  ])("%s: reads as no draft and the bad value is removed (never throws)", (_label, raw) => {
    localStorage.setItem(key(), raw);
    expect(() => readDraft(key())).not.toThrow();
    expect(readDraft(key())).toBe("");
    expect(localStorage.getItem(key())).toBeNull();
  });

  it("an expired draft is not restored", () => {
    localStorage.setItem(key(), JSON.stringify({ v: 1, text: "old", updatedAt: Date.now() - DRAFT_TTL_MS - 1 }));
    expect(readDraft(key())).toBe("");
  });
});

describe("storage unavailable or full", () => {
  it("localStorage access throwing (blocked storage) never throws out of the module", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => writeNow(key(), "x")).not.toThrow();
    expect(readDraft(key())).toBe("x"); // kept in the in-page memory fallback
    expect(() => clearDraft(key())).not.toThrow();
    expect(readDraft(key())).toBe("");
    expect(() => retainOnlyUser(U1)).not.toThrow();
    expect(() => clearAllComposerDrafts()).not.toThrow();
  });

  it("getItem/setItem/removeItem throwing never throws out of the module", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("boom"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("boom"); });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("boom"); });
    expect(() => writeNow(key(), "x")).not.toThrow();
    expect(readDraft(key())).toBe("x"); // kept in the in-page memory fallback
    expect(() => deleteConversationDraft({ userId: U1, workspaceId: W1 }, C1)).not.toThrow();
    expect(readDraft(key())).toBe("");
  });

  it("quota exceeded: evicts this user's oldest drafts and retries once", () => {
    for (let i = 0; i < 10; i++) {
      const k = key(U1, W1, `c${String(i).padStart(23, "0")}`);
      localStorage.setItem(k, JSON.stringify({ v: 1, text: `old ${i}`, updatedAt: Date.now() - (100 - i) * 1000 }));
    }
    const realSetItem = Storage.prototype.setItem;
    let failures = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === key() && failures++ === 0) throw new DOMException("full", "QuotaExceededError");
      return realSetItem.call(this, k, v);
    });

    writeNow(key(), "newest");

    expect(readDraft(key())).toBe("newest");
    expect(failures).toBe(2); // failed once, succeeded on the single retry
  });

  it("quota still exceeded after eviction: nothing throws and the draft is kept in memory for this page", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(() => writeNow(key(), "x")).not.toThrow();
    expect(readDraft(key())).toBe("x");
    expect(localStorage.getItem(key())).toBeNull();
    clearAllComposerDrafts(); // logout also clears the in-memory fallback
    expect(readDraft(key())).toBe("");
  });
});

describe("deletion, users and logout", () => {
  it("a deleted conversation's draft is removed and a late (pending or new) write cannot bring it back", () => {
    vi.useFakeTimers();
    writeNow(key(), "draft");
    scheduleDraftWrite(key(), "still typing"); // pending when the conversation is deleted
    deleteConversationDraft({ userId: U1, workspaceId: W1 }, C1);

    vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2);
    flushDraftWrite(key());
    writeNow(key(), "late write");

    expect(localStorage.getItem(key())).toBeNull();
    expect(readDraft(key())).toBe("");
  });

  it("deleting one conversation leaves the other drafts untouched", () => {
    writeNow(key(U1, W1, C1), "one");
    writeNow(key(U1, W1, C2), "two");
    writeNow(key(U1, W2, C1), "other workspace");
    deleteConversationDraft({ userId: U1, workspaceId: W1 }, C1);
    expect(readDraft(key(U1, W1, C2))).toBe("two");
    expect(readDraft(key(U1, W2, C1))).toBe("other workspace");
  });

  it("retainOnlyUser also drops another user's in-memory fallback drafts", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    writeNow(key(U2), "theirs, memory only");
    setItem.mockRestore();
    retainOnlyUser(U1);
    expect(readDraft(key(U2))).toBe("");
  });

  it("retainOnlyUser removes every other user's drafts (e.g. after an expired session) and keeps this user's", () => {
    writeNow(key(U1), "mine");
    writeNow(key(U2), "theirs");
    localStorage.setItem("educopilot.composerDraft.v0.legacy", "x"); // an older key version
    localStorage.setItem("app-store", "{}"); // unrelated keys are never touched

    retainOnlyUser(U1);

    expect(readDraft(key(U1))).toBe("mine");
    expect(localStorage.getItem(key(U2))).toBeNull();
    expect(localStorage.getItem("educopilot.composerDraft.v0.legacy")).toBeNull();
    expect(localStorage.getItem("app-store")).toBe("{}");
  });

  it("retainOnlyUser keeps at most MAX_DRAFTS_PER_USER (newest)", () => {
    for (let i = 0; i < MAX_DRAFTS_PER_USER + 5; i++) {
      localStorage.setItem(
        key(U1, W1, `c${String(i).padStart(23, "0")}`),
        JSON.stringify({ v: 1, text: `d${i}`, updatedAt: Date.now() - (1000 - i) * 1000 })
      );
    }
    retainOnlyUser(U1);
    const remaining = Object.keys(localStorage).filter((k) => k.startsWith(KEY_PREFIX));
    expect(remaining).toHaveLength(MAX_DRAFTS_PER_USER);
    expect(remaining).not.toContain(key(U1, W1, `c${"0".repeat(23)}`)); // the oldest went first
  });

  it("clearAllComposerDrafts (logout) removes every draft and cancels pending writes; unrelated keys stay", () => {
    vi.useFakeTimers();
    writeNow(key(U1), "a");
    writeNow(key(U2, W2, C2), "b");
    scheduleDraftWrite(key(U1, W1, C2), "pending at logout");
    localStorage.setItem("app-store", "{}");

    clearAllComposerDrafts();
    vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2);

    expect(Object.keys(localStorage).filter((k) => k.startsWith("educopilot.composerDraft."))).toEqual([]);
    expect(localStorage.getItem("app-store")).toBe("{}");
  });
});
