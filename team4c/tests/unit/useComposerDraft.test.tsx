import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { useComposerDraft } from "@/hooks/useComposerDraft";
import {
  __resetComposerDraftStateForTests,
  clearAllComposerDrafts,
  deleteConversationDraft,
  draftKey,
  DRAFT_WRITE_DEBOUNCE_MS,
  readDraft,
} from "@/lib/composerDrafts";

/** Task 15 — hooks/useComposerDraft.ts: per-slot text, switching, carry-over, isolation, races. */

const U1 = "aaaaaaaaaaaaaaaaaaaaaaaa";
const U2 = "bbbbbbbbbbbbbbbbbbbbbbbb";
const W1 = "111111111111111111111111";
const W2 = "222222222222222222222222";
const A = "c0000000000000000000000a";
const B = "c0000000000000000000000b";
const NEW = "c00000000000000000000new";

type Props = { userId: string | null; workspaceId: string; conversationId: string | null };
const stored = (userId: string, workspaceId: string, conversationId: string) =>
  readDraft(draftKey({ userId, workspaceId }, conversationId)!);
const raw = (userId: string, workspaceId: string, conversationId: string) =>
  localStorage.getItem(draftKey({ userId, workspaceId }, conversationId)!);

function setup(initial: Props) {
  return renderHook((props: Props) => useComposerDraft(props.userId, props.workspaceId, props.conversationId), {
    initialProps: initial,
  });
}
const type = (hook: ReturnType<typeof setup>, text: string) => act(() => hook.result.current.setText(text));

beforeEach(() => {
  localStorage.clear();
  __resetComposerDraftStateForTests();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("separate drafts per conversation", () => {
  it("keeps a draft when switching away and restores it on return; never shows it in another conversation", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "draft for A");

    hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });
    expect(hook.result.current.text).toBe("");
    type(hook, "draft for B");

    hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe("draft for A");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });
    expect(hook.result.current.text).toBe("draft for B");
  });

  it("the previous conversation's text is never rendered under the new one, not even for one render", () => {
    const seen: Array<[string | null, string]> = [];
    const hook = renderHook((props: Props) => {
      const draft = useComposerDraft(props.userId, props.workspaceId, props.conversationId);
      seen.push([props.conversationId, draft.text]);
      return draft;
    }, { initialProps: { userId: U1, workspaceId: W1, conversationId: A } as Props });
    act(() => hook.result.current.setText("only A"));
    seen.length = 0;

    hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });

    // The render that first sees B may run before React applies the slot switch, but its committed
    // output (the final render for B) must not contain A's text — and no render for B returns it.
    expect(seen.filter(([conversation]) => conversation === B).map(([, text]) => text)).not.toContain("only A");
  });

  it("switching flushes the pending (debounced) draft to the previous conversation's own key immediately", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "typed just before switching");
    expect(raw(U1, W1, A)).toBeNull(); // still debounced

    hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });

    expect(JSON.parse(raw(U1, W1, A)!).text).toBe("typed just before switching");
    expect(raw(U1, W1, B)).toBeNull();
  });

  it("drafts survive a remount (page reload / ChatPanel remount)", () => {
    const first = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(first, "survives reload");
    first.unmount(); // unmount flushes

    const second = setup({ userId: U1, workspaceId: W1, conversationId: A });
    expect(second.result.current.text).toBe("survives reload");
  });
});

describe("new conversations", () => {
  it("New chat (no id yet) starts empty and does not inherit the previous conversation's draft", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "A's draft");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: null });
    expect(hook.result.current.text).toBe("");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: NEW });
    expect(hook.result.current.text).toBe("");
    expect(stored(U1, W1, A)).toBe("A's draft");
  });

  it("text typed for a new conversation before its id exists is kept and saved under the permanent id", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: null });
    type(hook, "typed while the conversation is being created");
    expect(localStorage.length).toBe(0); // nothing to key it by yet

    hook.rerender({ userId: U1, workspaceId: W1, conversationId: NEW });

    expect(hook.result.current.text).toBe("typed while the conversation is being created");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    expect(stored(U1, W1, NEW)).toBe("typed while the conversation is being created");
  });

  it("text typed before the user id is known is kept and saved once it is (same conversation)", () => {
    const hook = setup({ userId: null, workspaceId: W1, conversationId: A });
    type(hook, "early");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe("early");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    expect(stored(U1, W1, A)).toBe("early");
  });

  it("…but pending text never carries into a conversation in another workspace", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: null });
    type(hook, "workspace 1 text");
    hook.rerender({ userId: U1, workspaceId: W2, conversationId: B });
    expect(hook.result.current.text).toBe("");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    expect(raw(U1, W2, B)).toBeNull();
  });
});

describe("sending and clearing", () => {
  it("sending clears only the current conversation's draft; other drafts stay; the sent text never returns", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: B });
    type(hook, "B stays");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "send me");

    act(() => hook.result.current.clearAfterSend());
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2)); // a stale pending write must not land

    expect(hook.result.current.text).toBe("");
    expect(raw(U1, W1, A)).toBeNull();
    expect(stored(U1, W1, B)).toBe("B stays");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe("");
  });

  it("manually clearing the input removes the saved draft immediately (no debounce)", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "something");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    expect(raw(U1, W1, A)).not.toBeNull();

    type(hook, "");

    expect(raw(U1, W1, A)).toBeNull();
  });
});

describe("deletion", () => {
  it("a conversation deleted while its draft is still pending does not get the draft back, even after switching", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "will be deleted");
    deleteConversationDraft({ userId: U1, workspaceId: W1 }, A); // sidebar delete
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: null }); // active conversation cleared
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2));
    hook.unmount();

    expect(raw(U1, W1, A)).toBeNull();
  });
});

describe("workspace and user isolation", () => {
  it("switching workspace never shows another workspace's drafts", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "workspace 1, conversation A");
    hook.rerender({ userId: U1, workspaceId: W2, conversationId: null });
    expect(hook.result.current.text).toBe("");
    // even for the same conversation id string, the workspace segment differs
    hook.rerender({ userId: U1, workspaceId: W2, conversationId: A });
    expect(hook.result.current.text).toBe("");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe("workspace 1, conversation A");
  });

  it("signing out hides the text immediately and a different user never sees the previous user's drafts", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "private to user 1");

    hook.rerender({ userId: null, workspaceId: W1, conversationId: A }); // session cleared
    expect(hook.result.current.text).toBe("");

    hook.rerender({ userId: U2, workspaceId: W1, conversationId: A }); // another user, same browser
    expect(hook.result.current.text).toBe("");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    // User 2's first use removed user 1's drafts from this browser.
    expect(raw(U1, W1, A)).toBeNull();
  });

  it("a direct user switch (no sign-out render in between) does not carry the text over either", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "user 1 text");
    hook.rerender({ userId: U2, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe("");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    expect(raw(U2, W1, A)).toBeNull();
  });

  it("after logout cleared everything, an unmount flush cannot re-save the previous user's draft", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "pending at logout");
    clearAllComposerDrafts(); // appStore.logout()
    hook.rerender({ userId: null, workspaceId: W1, conversationId: null });
    hook.unmount();
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2));
    expect(Object.keys(localStorage)).toEqual([]);
  });
});

describe("races and robustness", () => {
  it("rapid typing while rapidly switching never restores stale text into any conversation", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    for (let round = 1; round <= 5; round++) {
      hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
      for (const ch of `A${round}`) type(hook, `${hook.result.current.text}${ch}`);
      hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });
      for (const ch of `B${round}`) type(hook, `${hook.result.current.text}${ch}`);
      act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS / 4)); // never long enough to debounce
    }
    const expectedA = "A1A2A3A4A5";
    const expectedB = "B1B2B3B4B5";
    expect(hook.result.current.text).toBe(expectedB);
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe(expectedA);

    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2));
    expect(stored(U1, W1, A)).toBe(expectedA);
    expect(stored(U1, W1, B)).toBe(expectedB);
  });

  it("a debounced write scheduled for A lands on A even if the user has already moved to B", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "for A");
    hook.rerender({ userId: U1, workspaceId: W1, conversationId: B });
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS * 2));
    expect(stored(U1, W1, A)).toBe("for A");
    expect(raw(U1, W1, B)).toBeNull();
  });

  it("malformed stored data for a conversation restores as empty and does not crash", () => {
    localStorage.setItem(draftKey({ userId: U1, workspaceId: W1 }, A)!, "{not json");
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    expect(hook.result.current.text).toBe("");
    type(hook, "works anyway");
    expect(hook.result.current.text).toBe("works anyway");
  });

  it("with storage unavailable, the input still works in memory", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "typing without storage");
    expect(hook.result.current.text).toBe("typing without storage");
    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS));
    act(() => hook.result.current.clearAfterSend());
    expect(hook.result.current.text).toBe("");
    vi.restoreAllMocks();
  });

  it("a hidden tab / pagehide flushes pending drafts", () => {
    const hook = setup({ userId: U1, workspaceId: W1, conversationId: A });
    type(hook, "closing the tab");
    window.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(raw(U1, W1, A)!).text).toBe("closing the tab");
  });
});
