"use client";

import { useEffect, useState } from "react";

import {
  clearDraft,
  draftKey,
  flushAllDraftWrites,
  flushDraftWrite,
  readDraft,
  retainOnlyUser,
  scheduleDraftWrite,
} from "@/lib/composerDrafts";

/**
 * Task 15 — the AI Tutor input's text, kept per conversation (see lib/composerDrafts.ts for storage).
 *
 * The draft "slot" is (userId, workspaceId, conversationId). Whenever the slot changes, the input shows
 * that slot's own saved draft — read synchronously during the same render, so no other conversation's
 * text is ever shown, even for a frame. The previous slot's pending write is flushed to ITS OWN key.
 *
 * Text typed before a slot is fully known is carried over only when it provably belongs to the new slot:
 *   - the user id became known for the SAME conversation in the SAME workspace (session still loading);
 *   - a NEW conversation (no id yet, same user and workspace) received its permanent id.
 * It is never carried into a different conversation, workspace or user. If the target already has a
 * saved draft, the text the user just typed wins (it is newer).
 *
 * Note: today the input is disabled until a conversation id exists and its history is seeded
 * (ChatPanel `canSend`), and ids are server-assigned before that, so the carry-over paths are a safety
 * net rather than the common case.
 */

interface Slot {
  userId: string | null;
  workspaceId: string;
  conversationId: string | null;
  key: string | null;
}

function slotFor(userId: string | null, workspaceId: string, conversationId: string | null): Slot {
  const key = userId && conversationId ? draftKey({ userId, workspaceId }, conversationId) : null;
  return { userId, workspaceId, conversationId, key };
}

function sameSlot(a: Slot, b: Slot): boolean {
  return a.userId === b.userId && a.workspaceId === b.workspaceId && a.conversationId === b.conversationId;
}

function textForNewSlot(previous: Slot, previousText: string, next: Slot): string {
  // Signed out (or a different user): nothing from before may remain visible.
  if (previous.userId !== null && previous.userId !== next.userId) {
    return next.key ? readDraft(next.key) : "";
  }

  const carriesOver =
    previousText.length > 0 &&
    previous.workspaceId === next.workspaceId &&
    // the user id just became known for the same conversation…
    ((previous.key === null && previous.conversationId !== null && previous.conversationId === next.conversationId) ||
      // …or a new conversation (no id yet) just received its permanent id.
      (previous.conversationId === null && next.conversationId !== null));

  if (next.key) {
    return carriesOver ? previousText : readDraft(next.key);
  }
  // No storage key (user not known yet / no conversation yet).
  return carriesOver || (previous.conversationId === next.conversationId && previous.workspaceId === next.workspaceId)
    ? previousText
    : "";
}

export interface ComposerDraft {
  text: string;
  setText: (text: string) => void;
  /** Clears this conversation's draft after its message was sent. */
  clearAfterSend: () => void;
}

export function useComposerDraft(
  userId: string | null,
  workspaceId: string,
  conversationId: string | null
): ComposerDraft {
  const current = slotFor(userId, workspaceId, conversationId);
  const [state, setState] = useState(() => ({ slot: current, text: current.key ? readDraft(current.key) : "" }));

  // Slot changed: switch to that slot's text during this render (React's "adjust state on prop change"
  // pattern), so the previous conversation's text is never rendered under the new one.
  let { slot, text } = state;
  if (!sameSlot(slot, current)) {
    text = textForNewSlot(slot, text, current);
    slot = current;
    setState({ slot, text });
  }
  const key = slot.key;

  // Persist carried-over text under its new key (no-op when the text already matches what is stored).
  useEffect(() => {
    if (key && text && readDraft(key) !== text) {
      scheduleDraftWrite(key, text);
    }
    // Only when the slot changes; typing schedules its own writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Leaving a slot (switch or unmount): write its pending text to ITS OWN key now.
  useEffect(() => {
    if (!key) return;
    return () => flushDraftWrite(key);
  }, [key]);

  // Once per signed-in user per page: remove other users' drafts from this browser.
  useEffect(() => {
    if (userId) retainOnlyUser(userId);
  }, [userId]);

  // Never lose the last keystrokes when the tab is hidden or the page is closed/navigated away.
  useEffect(() => {
    const flush = () => flushAllDraftWrites();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  function setText(next: string) {
    setState((previous) => (sameSlot(previous.slot, slot) ? { ...previous, text: next } : previous));
    if (!key) return;
    scheduleDraftWrite(key, next);
    if (!next) flushDraftWrite(key); // manual clear is persisted immediately
  }

  function clearAfterSend() {
    setState((previous) => (sameSlot(previous.slot, slot) ? { ...previous, text: "" } : previous));
    if (key) clearDraft(key);
  }

  return { text, setText, clearAfterSend };
}
