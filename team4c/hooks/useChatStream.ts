"use client";

import { useEffect, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { useQueryClient } from "@tanstack/react-query";
import { DefaultChatTransport, type UIMessage } from "ai";

import { useAppStore, type SourceAttribution, type QueuedChatMessage } from "@/store/appStore";
import { isOffline, isNetworkError, flushOfflineQueue } from "@/components/chat/OfflineQueue";
import { reportNetworkFailure, reportNetworkSuccess } from "@/lib/networkMonitor";
import { readDraftPart } from "@/lib/draftStream";
import { onSessionExpired } from "@/lib/sessionExpiry";
import { messagesForChatRequest } from "@/lib/chatRequest";

/** One chat request in flight, owned by the chat instance (`chatId`) that sent it. */
type ChatRequestRecord = {
  chatId: string;
  conversationId: string;
  workspaceId: string;
  text: string;
  videoTimestamp: number | null;
  /** The offline-queue item this request replays, if any. */
  replayItem: QueuedChatMessage | null;
  /** Settles the offline-queue flush loop's promise for a replay. */
  flushResolve: ((succeeded: boolean) => void) | null;
  /** The route's per-request id on this request's draft parts, once seen. */
  draftStreamId: string | null;
};

/** Separates the chat-instance key from the random part of a message id. */
const CHAT_KEY_SEPARATOR = "::";

/** The chat-instance key embedded by `generateId` in a message id, if any. */
function chatKeyFromMessageId(id: string | undefined): string | null {
  if (!id) {
    return null;
  }
  const at = id.lastIndexOf(CHAT_KEY_SEPARATOR);
  return at > 0 ? id.slice(0, at) : null;
}

/** The id of the last user message in `messages` (a request's own user message). */
function lastUserMessageId(messages: Array<{ id?: string; role?: string }> | undefined): string | undefined {
  return [...(messages ?? [])].reverse().find((message) => message.role === "user")?.id;
}

/** Records a request starting in chat instance `forChatId`. A chat instance
 * runs one request at a time, so a leftover record for the same instance
 * (e.g. an error that never got its onFinish) is superseded and settled. */
function beginRequestIn(
  requests: Map<string, ChatRequestRecord>,
  forChatId: string,
  record: Omit<ChatRequestRecord, "chatId" | "draftStreamId">
) {
  requests.get(forChatId)?.flushResolve?.(false);
  requests.set(forChatId, { ...record, chatId: forChatId, draftStreamId: null });
}

/**
 * Chat streaming hook — Accion Labs Task 2.1, adapted from the design
 * document's `useChatStream` sample (which shows `ai/react`'s v3/v4-era
 * `handleSubmit`/`input`/flat `content` API). The actually installed
 * versions here (ai@7, @ai-sdk/react@4 — confirmed by reading
 * node_modules/ai/dist/index.d.ts directly, not assumed) use a
 * transport-based API with structured message `parts` instead. This is
 * the "use the correct API for the installed version" adaptation Phase F
 * explicitly calls for — the *behavior* matches the spec exactly; only the
 * API shape differs from the sample.
 *
 * Property 1 (payload completeness) — the request body always includes
 * `workspaceId` and `videoTimestamp`, read fresh via the `body` transport
 * option's function form on every send, not captured once at hook-mount
 * time.
 *
 * The conflict noted in this task's Phase A report is resolved here:
 * `videoTimestamp` is `null` when `video.activeMediaId` is null (no video
 * active) rather than sending the store's numeric default of 0 — matching
 * Property 1's exact wording without changing appStore.ts's types.
 *
 * Requirement 8.1/8.2 (Offline Queue): handled here rather than in
 * ChatPanel, since only this hook has access to `sendMessage`/`status`/
 * `error`. Two integration points:
 *   1. Before sending, `isOffline()` short-circuits straight to the queue
 *      without even attempting a request.
 *   2. `onError` classifies the failure — a real network failure
 *      (`isNetworkError`) queues the message that was just attempted; an
 *      application error (401/404/500/etc.) falls through to the
 *      existing, unchanged `setMessageError` inline-error path.
 *
 * Persistent chat history (Step 6): passing `id: conversationId` to
 * `useChat()` is the AI SDK's own documented mechanism for this exact
 * scenario — verified directly in node_modules/@ai-sdk/react/dist/index.js
 * before relying on it: `useChat()` recreates its internal `Chat` instance
 * whenever the `id` option changes (`shouldRecreateChat`), and every
 * update from the previous instance is identity-checked and ignored by
 * the subscription that drives `messages` (`messagesSnapshotRef.current
 * .chat !== chat`). This is what makes "switch to a different
 * conversation" and "New Chat" (a new conversationId) correctly show a
 * clean message list — no manual `key`-remount of ChatPanel is needed —
 * and what prevents a still-in-flight stream from the PREVIOUS
 * conversation from ever rendering into the NEWLY selected one. Message
 * PERSISTENCE is unaffected either way: app/api/chat/route.ts already
 * writes both turns to Mongo using the conversationId captured in the
 * request body at send time, before the streaming loop even starts, not
 * something read from client state after the fact — switching
 * conversations mid-stream cannot save a message under the wrong one.
 *
 * `initialMessages` (from `hooks/useConversationMessages.ts`) seeds a
 * resumed conversation's saved history. It is `undefined` while that
 * fetch is still loading — distinct from `[]` (loaded, genuinely empty) —
 * and is applied via `setMessages()` exactly once per conversationId
 * (`seededForRef` below), so it never clobbers messages the user has
 * already sent in the current conversation after the initial seed. Because
 * that seed REPLACES the message list, sending (and offline-queue replay)
 * waits until it has happened (`historyReady`); before this, a message
 * sent while history was still loading vanished from the list when the
 * history arrived.
 *
 * STUCK-STREAM WATCHDOG (MVP polish pass): confirmed via live
 * investigation that a Next.js dev-server Hot Module Reload / Fast
 * Refresh remount occurring while a response is streaming leaves
 * `useChat()`'s internal `Chat` instance permanently in `status ===
 * "streaming"` — Team4B's own server logs show the request completing
 * successfully and the answer being generated, but the UI never receives
 * it and stays on "Thinking…" forever, with no error and no way to send
 * another message (`submitMessage` refuses while `isStreaming`). This is
 * a dev-mode-only trigger (Fast Refresh does not exist in a production
 * build) but leaves the app completely stuck when it happens, so this
 * adds a client-only recovery: if streaming is still ongoing after
 * `STUCK_STREAM_TIMEOUT_MS` (set well above the worst real generation
 * time this project has measured, including a cold Ollama model load),
 * the current `Chat` instance is abandoned by changing `useChat()`'s
 * `id` (the SDK's own documented mechanism for creating a fresh
 * instance — see the `id` option below) and the conversation's last
 * known-good saved history is re-seeded into it, so the UI returns to a
 * normal, usable state instead of staying stuck. The orphaned request
 * was never persisted (confirmed: Team4B never received a save call for
 * it), so nothing is lost beyond the one attempt the user can simply
 * retry.
 */
/** Optional history-request state from `useConversationMessages`. */
export type ChatHistoryStatus = {
  /** The history request failed (after its retries). The conversation is
   * then seeded with whatever history is known (none, usually), so the user
   * is never blocked from sending permanently. */
  historyFailed?: boolean;
  /** When the current `initialMessages` were fetched (React Query's
   * `dataUpdatedAt`). Used to wait for a fresh fetch after the stuck-stream
   * watchdog invalidates the history, instead of re-seeding older data. */
  historyUpdatedAt?: number;
};

export function useChatStream(
  workspaceId: string,
  conversationId: string | null,
  initialMessages: UIMessage[] | undefined,
  { historyFailed = false, historyUpdatedAt }: ChatHistoryStatus = {}
) {
  // MVP M5 correction: `conversationId` is `null` only while
  // `useActiveConversation` (hooks/useActiveConversation.ts) is still
  // establishing/creating the active Conversation for `workspaceId` --
  // `submitMessage` below refuses to send until it is non-null, so the
  // real Chat UI never operates without an authorized Conversation.
  // Tracks the text of the most recent submitAttempt so onError (which
  // only receives the Error, not the original request) can queue the
  // right message if it turns out to be a network failure.
  // Stage 6 — invalidates the SAME sidebar list query key
  // (`["conversations", workspaceId]`) that `ConversationSidebar.tsx`'s
  // own delete flow already invalidates, reusing that established
  // pattern rather than introducing a second one. This is what makes a
  // freshly auto-generated title (app/api/chat/route.ts) — and this
  // conversation's reordering to the top via its bumped `updatedAt` —
  // show up in the sidebar without a manual reload.
  const queryClient = useQueryClient();
  const lastAttemptedTextRef = useRef<string | null>(null);
  // Request attribution (stale-callback fix). Verified in the installed
  // @ai-sdk/react@4.0.73 (dist/index.js, useChat): when `id` changes,
  // useChat constructs a NEW Chat but never stops the old one, and EVERY
  // Chat instance — old or new — invokes the LATEST render's
  // onData/onFinish/onError. Without attribution, a request still running
  // in a conversation the user has left could update the current
  // conversation's draft, App_Store mirror or error state, or enqueue its
  // text under the wrong conversation. One record per chat instance with a
  // request in flight (a chat can only run one request at a time); see
  // `originChatId`/`errorOriginChatId` for how callbacks are attributed.
  const requestsRef = useRef(new Map<string, ChatRequestRecord>());
  // An error arriving while requests from more than one chat instance are
  // in flight cannot be attributed from onError alone (it receives only the
  // Error). The AI SDK calls onFinish synchronously right after onError
  // (Chat.makeRequest: catch → onError, finally → onFinish), and onFinish
  // CAN be attributed, so the error is handled there instead.
  const pendingErrorRef = useRef<Error | null>(null);
  // The current chat instance's key, for event handlers registered in
  // effects (window "online", watchdog timer). Kept in sync by an effect.
  const chatIdRef = useRef<string>("");
  // Ids (each request's own user message id — see `generateId`) of
  // requests that have finished in any way. A draft tagged with one of
  // these is late and is never shown (see onData). `retry()` removes the
  // id it resends, because regenerate() reuses the same user message.
  const finishedRequestIdsRef = useRef(new Set<string>());
  // Persistent chat history (Step 6) — which conversationId's
  // `initialMessages` have already been applied via setMessages(), so the
  // seeding effect below runs at most once per conversation. See that
  // effect for the full reasoning.
  const seededForRef = useRef<string | null>(null);
  // History readiness (restoration-race fix). Seeding REPLACES the chat's
  // message list (AI SDK `setMessages` assigns `state.messages`), so a
  // message sent before the active conversation's history has been seeded
  // would be erased from the list when the history arrives (it stays saved
  // server-side; the answer is then appended after the restored history).
  // Sending is therefore refused until the CURRENT conversationId has been
  // seeded. `seededForRef` is the synchronous authority (read by
  // submitMessage and the online handler); `seededFor` mirrors it as state
  // so the UI re-renders when readiness changes.
  const [seededFor, setSeededFor] = useState<string | null>(null);
  // The active conversationId, for event handlers registered in effects
  // (window "online"). Kept in sync by an effect.
  const conversationIdRef = useRef<string | null>(conversationId);
  // An "online" event that arrived while history was not ready: the queue
  // replay is deferred until it is (see the readiness effect below).
  const replayPendingRef = useRef(false);
  // Set by the stuck-stream watchdog: re-seeding that conversation waits
  // for history fetched at or after `at` (the watchdog also invalidates the
  // history query), so turns sent since the last fetch are not dropped.
  const seedNotBeforeRef = useRef<{ conversationId: string; at: number } | null>(null);
  // The offline-queue flush loop's per-item promise resolver and the
  // exact QueuedChatMessage being replayed (MVP M5 micro-correction) now
  // live on that request's own `ChatRequestRecord` (`flushResolve`,
  // `replayItem`) instead of hook-wide refs, so they stay attached to the
  // request that owns them: a network failure during a replay still
  // requeues using THAT item's original workspaceId/conversationId/
  // videoTimestamp (never the conversation active now), and the flush
  // loop's promise is resolved by that request's own outcome even if the
  // user has switched conversations in the meantime.
  // Stuck-stream watchdog: bumped to force useChat() to construct a
  // fresh Chat instance, abandoning one whose stream got orphaned by a
  // dev-server Fast Refresh remount (see module docstring). Included in
  // `id` below rather than replacing it, so a genuine conversation
  // switch is unaffected.
  const [streamGeneration, setStreamGeneration] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  const chatId = `${conversationId ?? "pending-new-conversation"}#${streamGeneration}`;

  // Step 3 — provisional (draft) answer text, received ONLY through
  // useChat's `onData` as transient `data-draft` parts (lib/draftStream.ts).
  // Deliberately plain component state: never written into `messages`,
  // the App_Store (persisted), the offline queue or any request body, so
  // a draft cannot be saved anywhere. Tagged with the chat instance it
  // belongs to; `draft` below is derived so it is only ever visible while
  // THIS chat instance is streaming — a conversation switch, the
  // stuck-stream watchdog, completion, an error or an abort all hide it
  // immediately (and the callbacks below also reset it).
  const [draftState, setDraftState] = useState<{ chatId: string; text: string }>({ chatId: "", text: "" });
  const clearDraft = () => setDraftState({ chatId: "", text: "" });

  // Task 12 — Stop generation. `useChat().stop()` (installed AI SDK:
  // node_modules/ai/dist/index.js, AbstractChat.stop) aborts the active
  // request's AbortController. That controller's signal is the one
  // DefaultChatTransport passes to fetch(), so the abort reaches
  // app/api/chat/route.ts as `request.signal`, which already cancels the
  // upstream Team B stream (and through it the model stream) and persists
  // nothing. No second cancellation mechanism exists here: this only
  // decides WHEN to call stop() and how the UI reports it.
  //
  // `stopRequestedFor` is the chat instance (`chatId`) a Stop was
  // requested for. It makes Stop idempotent (one stop() per request, so a
  // double click cannot fire twice) and lets onFinish tell a student's
  // Stop apart from any other abort. The ref is read by callbacks; the
  // state drives the button's disabled state.
  const stopRequestedForRef = useRef<string | null>(null);
  const [stopRequestedFor, setStopRequestedFor] = useState<string | null>(null);
  // The chat instance whose request the student stopped. "Response
  // stopped" is shown only for that instance, so it disappears on a
  // conversation switch and is cleared by the next send or retry.
  const [stoppedFor, setStoppedFor] = useState<string | null>(null);
  const clearStopState = () => {
    stopRequestedForRef.current = null;
    setStopRequestedFor(null);
    setStoppedFor(null);
  };

  // ---------------------------------------------------------------- attribution
  /** Removes and returns the record of `forChatId`'s request, if any. */
  function endRequest(forChatId: string): ChatRequestRecord | undefined {
    const record = requestsRef.current.get(forChatId);
    requestsRef.current.delete(forChatId);
    return record;
  }

  /** The chat instance a finished request belongs to. Its own user message
   * id carries the originating chat key (`generateId` below); falls back to
   * the only in-flight request, then to the current chat. */
  function originChatId(finished: { message?: { id?: string }; messages?: Array<{ id?: string; role?: string }> }): string {
    const fromIds = chatKeyFromMessageId(lastUserMessageId(finished.messages)) ?? chatKeyFromMessageId(finished.message?.id);
    if (fromIds) {
      return fromIds;
    }
    const inFlight = [...requestsRef.current.keys()];
    return inFlight.length === 1 ? inFlight[0] : chatId;
  }

  /** The chat instance an error belongs to, or null when it is ambiguous
   * (requests from several chat instances in flight). */
  function errorOriginChatId(): string | null {
    const inFlight = [...requestsRef.current.keys()];
    if (inFlight.length === 0) {
      return chatId;
    }
    return inFlight.length === 1 ? inFlight[0] : null;
  }

  // ---------------------------------------------------------------- outcomes
  /** An error attributed to `originId`'s request. Only the CURRENT chat's
   * error touches the visible state (draft, inline error, streaming flag);
   * an old request's error still requeues a network failure under its OWN
   * original conversation and settles its own flush-loop promise. */
  function handleRequestError(err: Error, originId: string) {
    const isCurrent = originId === chatId;
    const record = endRequest(originId);

    if (isCurrent) {
      clearDraft();
      useAppStore.getState().setStreaming(false);
      setTimedOut(false);
    }

    if (isNetworkError(err)) {
      // Network Intelligence: only a NETWORK-level failure is reported
      // (triggers a prompt re-check). HTTP errors (401/404/429/500/502…)
      // take the else-branch below and never count against the user's
      // connection.
      reportNetworkFailure();
      if (record?.replayItem) {
        // The item being replayed is STILL present in the offline
        // queue -- flushOfflineQueue (components/chat/OfflineQueue.ts)
        // only ever dequeues an item on SUCCESS; on failure it simply
        // breaks out of its loop, leaving the item exactly as it was.
        // Its own original workspaceId/conversationId/videoTimestamp/
        // queuedAt are therefore already correct and untouched --
        // re-enqueueing here would create a DUPLICATE entry, and
        // rebuilding it from the hook's CURRENT workspaceId/
        // conversationId would silently rewrite it to whichever
        // conversation/workspace happens to be active NOW. So: neither
        // action is taken; the existing queued entry is left alone.
      } else {
        // A fresh send: queued under the conversation it was SENT from
        // (its record), never whichever one happens to be active now.
        const text = record?.text ?? (isCurrent ? lastAttemptedTextRef.current : null);
        const targetConversationId = record?.conversationId ?? (isCurrent ? conversationId : null);
        if (text && targetConversationId) {
          useAppStore.getState().enqueueOfflineMessage({
            id: crypto.randomUUID(),
            text,
            workspaceId: record?.workspaceId ?? workspaceId,
            conversationId: targetConversationId,
            videoTimestamp: record
              ? record.videoTimestamp
              : useAppStore.getState().video.activeMediaId
                ? useAppStore.getState().video.currentTimestamp
                : null,
            queuedAt: new Date(),
          });
        }
      }
      // Requirement 8.1 — a network failure is handled entirely by the
      // queue notification (rendered in ChatPanel from the queue state
      // itself); it must NOT also populate the existing inline
      // application-error UI, which is reserved for real API/HTTP
      // errors per the error-classification rule.
    } else if (isCurrent) {
      // Recorded as its OWN failed entry. (Previously setMessageError()
      // rewrote the store's LAST message — at this point the PREVIOUS,
      // already-completed answer, since a reply is only added on finish —
      // into an error.) The inline error UI itself comes from useChat's
      // `error`, unchanged.
      useAppStore.getState().addMessage({
        id: `error-${crypto.randomUUID()}`,
        role: "assistant",
        content: err.message,
        timestamp: new Date(),
        status: "error",
      });
    }

    record?.flushResolve?.(false);
  }

  type FinishInfo = {
    message: { id?: string; role?: string; parts: Array<{ type: string; text?: string; data?: unknown }> };
    messages?: Array<{ id?: string; role?: string }>;
    isAbort?: boolean;
    isDisconnect?: boolean;
    isError?: boolean;
  };

  /** onFinish runs for EVERY outcome (node_modules/ai/dist/index.js,
   * Chat.makeRequest's finally block: `isAbort`/`isError`/`isDisconnect`).
   * Only a successful completion of the CURRENT chat's request is stored as
   * `complete`; an aborted or failed request is never marked complete. */
  function handleFinish(finished: FinishInfo) {
    const originId = originChatId(finished);
    const isCurrent = originId === chatId;
    const finishedUserMessageId = lastUserMessageId(finished.messages);
    if (finishedUserMessageId) {
      finishedRequestIdsRef.current.add(finishedUserMessageId);
    }

    const pending = pendingErrorRef.current;
    if (pending) {
      pendingErrorRef.current = null;
      handleRequestError(pending, originId);
    }

    const failed = finished.isError === true || finished.isDisconnect === true;
    const aborted = finished.isAbort === true;
    const record = endRequest(originId);
    // Task 12: whether this request ended because the student pressed Stop.
    const stoppedByStudent = aborted && stopRequestedForRef.current === originId;
    if (stopRequestedForRef.current === originId) {
      stopRequestedForRef.current = null;
      setStopRequestedFor(null);
    }

    if (isCurrent) {
      // Step 3: no draft survives any outcome of the current request.
      clearDraft();
      setTimedOut(false);
      if (stoppedByStudent) {
        setStoppedFor(originId);
      }
    }

    if (stoppedByStudent && record?.replayItem) {
      // A queued question the student explicitly stopped must not be sent
      // again automatically on the next "online" event. Other aborts keep
      // the existing behaviour below (the item stays queued).
      useAppStore.getState().dequeueOfflineMessage(record.replayItem.id);
    }

    if (failed || aborted) {
      // Error: already handled by onError (or just above). Abort: the user
      // or the app cancelled — nothing to store, not evidence the network
      // works, and a cancelled replay stays queued (never dequeued as if it
      // had succeeded, never retried automatically here).
      if (isCurrent) {
        useAppStore.getState().setStreaming(false);
      }
      record?.flushResolve?.(false);
      return;
    }

    if (isCurrent) {
      const { message } = finished;
      const citationsPart = message.parts.find(
        (part): part is { type: "data-citations"; data: SourceAttribution[] } => part.type === "data-citations"
      );
      useAppStore.getState().addMessage({
        id: message.id ?? crypto.randomUUID(),
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.parts
          .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text)
          .join(""),
        attributions: citationsPart?.data,
        timestamp: new Date(),
        status: "complete",
      });
      useAppStore.getState().setStreaming(false);
    }
    // Stage 6 — refreshes the sidebar list so a first-message title
    // update (or this conversation's reordering to the top) appears
    // without a manual reload. Also after an OLD conversation's request
    // completes (its title/order may have changed); a cheap invalidation.
    void queryClient.invalidateQueries({ queryKey: ["conversations", workspaceId] });
    // Network Intelligence: a completed response is evidence the
    // connection works (clears the monitor's failure streak).
    reportNetworkSuccess();
    record?.flushResolve?.(true);
  }

  const { messages, sendMessage, status, error, regenerate, clearError, setMessages, stop } = useChat({
    // A fixed sentinel, never a real conversationId (those are Mongo
    // ObjectId hex strings) — the AI SDK's `shouldRecreateChat` check
    // specifically requires `options.id != null` to trigger recreation,
    // so passing `undefined` while a brand-new conversation is still
    // being created (conversationId briefly null — New Chat, or the very
    // first workspace visit) would NOT reset the chat instance, leaving
    // the previous conversation's messages visible until the new
    // conversationId arrives. The sentinel makes every transition INTO
    // and OUT OF the "creating" state its own distinct id, so New Chat
    // clears the visible list immediately on click, not only once
    // creation finishes. `streamGeneration` is appended so the stuck-
    // stream watchdog can force recreation without changing conversation.
    id: chatId,
    // Request attribution: the Chat instance keeps the generateId it was
    // CONSTRUCTED with (node_modules/ai/dist/index.js, AbstractChat), so
    // every message it creates — including each request's own user
    // message — carries this chat instance's key, which onFinish reads
    // back (`originChatId`). Message ids are opaque to the rest of the app.
    generateId: () => `${chatId}${CHAT_KEY_SEPARATOR}${crypto.randomUUID()}`,
    transport: new DefaultChatTransport({
      api: "/api/chat",
      body: () => {
        const { activeMediaId, currentTimestamp } = useAppStore.getState().video;
        return {
          workspaceId,
          // MVP M5 correction: the ACTIVE conversation for a normal
          // (non-replay) send. Offline-queue replay overrides this with
          // the queued item's own ORIGINAL conversationId via
          // sendMessage's per-call `body` option (see `handleOnline`
          // below) -- this default is never used for a replay.
          conversationId,
          videoTimestamp: activeMediaId ? currentTimestamp : null,
        };
      },
      // Task 20 (PCA-19): send only the last user message (all the route reads) instead of the whole
      // conversation. `body` already merges the defaults above with a per-call override (offline replay).
      prepareSendMessagesRequest: ({ id, messages: requestMessages, body: requestBody, trigger, messageId }) => ({
        body: { ...requestBody, id, messages: messagesForChatRequest(requestMessages), trigger, messageId },
      }),
    }),
    onData: (part) => {
      // Step 3 — only well-formed draft parts are used; anything else is
      // ignored here (citations still arrive as a normal message part).
      const update = readDraftPart(part);
      if (!update) {
        return;
      }
      // Request attribution. The AI SDK gives a transient part no request
      // or chat reference, so the route tags each draft part with the id
      // of the request's OWN last user message (lib/draftStream.ts), which
      // this hook generated as `<chatId>::<uuid>`. A draft is accepted only
      // if that id:
      //  1. names the CURRENT chat instance — drafts from a conversation
      //     the user has left (or a chat abandoned by the watchdog) are
      //     refused whenever they arrive, before or after the new
      //     request's first draft; an untagged/unknown id is refused too;
      //  2. is not a request of this chat that has already finished
      //     (completed, aborted or failed) — a late draft never reaches a
      //     newer request;
      //  3. matches the id this request locked onto with its first draft.
      const streamId = typeof part.id === "string" ? part.id : null;
      if (streamId === null || chatKeyFromMessageId(streamId) !== chatId || finishedRequestIdsRef.current.has(streamId)) {
        return;
      }
      const current = requestsRef.current.get(chatId);
      if (!current) {
        // No record for this chat: accepted only when NO request from any
        // chat instance is in flight and this chat is streaming.
        if (requestsRef.current.size > 0 || !isStreaming) {
          return;
        }
      } else if (current.draftStreamId === null) {
        current.draftStreamId = streamId;
      } else if (current.draftStreamId !== streamId) {
        return;
      }
      if (update.kind === "clear") {
        clearDraft();
        return;
      }
      setDraftState((previous) =>
        previous.chatId === chatId
          ? { chatId, text: previous.text + update.text }
          : { chatId, text: update.text }
      );
    },
    onFinish: (finished) => handleFinish(finished as FinishInfo),
    onError: (err) => {
      const originId = errorOriginChatId();
      if (originId !== null) {
        handleRequestError(err, originId);
        return;
      }
      // Ambiguous (requests from several chat instances in flight): defer
      // to the onFinish the AI SDK calls synchronously next, which can be
      // attributed. Safety net if no onFinish follows: treat it as the
      // current chat's error once the current task has finished.
      pendingErrorRef.current = err;
      queueMicrotask(() => {
        if (pendingErrorRef.current === err) {
          pendingErrorRef.current = null;
          handleRequestError(err, chatId);
        }
      });
    },
  });

  const isStreaming = status === "submitted" || status === "streaming";

  // Task 17 — when the session expires (lib/sessionExpiry.ts), abort an in-flight answer with the same
  // AI SDK stop() the Stop button uses (it aborts the request; app/api/chat/route.ts then cancels the
  // upstream stream and persists nothing). Not routed through stopGeneration(): this is not a student's
  // Stop, so no "Response stopped" notice. Never re-sends anything.
  const stopOnExpiryRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    stopOnExpiryRef.current = () => {
      if (isStreaming) void stop();
    };
  });
  useEffect(() => onSessionExpired(() => stopOnExpiryRef.current()), []);
  // Step 3 — the only draft ever exposed: the current chat instance's,
  // and only while it is still streaming.
  const draft = isStreaming && draftState.chatId === chatId ? draftState.text : "";

  // Keep the App_Store's isStreaming flag (used elsewhere, e.g. a future
  // Dashboard-level indicator) in sync with useChat's own status. This
  // runs as an effect, not during render — calling a store setter directly
  // in the render body would be an impure side effect and risks
  // Strict-Mode double-invocation issues.
  useEffect(() => {
    useAppStore.getState().setStreaming(isStreaming);
  }, [isStreaming]);

  useEffect(() => {
    chatIdRef.current = chatId;
  }, [chatId]);

  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);

  // Ready only once THIS conversation's history has been seeded into the
  // current chat instance. A conversation switch (new id, not yet seeded)
  // and the watchdog (which clears the seed) both make it not ready again.
  const historyReady = conversationId !== null && seededFor === conversationId;
  const isHistoryReadyNow = () =>
    conversationIdRef.current !== null && seededForRef.current === conversationIdRef.current;

  // Stuck-stream watchdog — see module docstring. 4 minutes is set well
  // above the worst real generation time measured for this project's
  // local CPU-only Ollama setup (including a cold model load), so this
  // only ever fires for a genuinely orphaned stream, never a slow-but-
  // healthy one.
  const STUCK_STREAM_TIMEOUT_MS = 240_000;
  useEffect(() => {
    if (!isStreaming) {
      return;
    }
    const timer = setTimeout(() => {
      // The abandoned chat instance's request is written off: its
      // flush-loop promise (if it was a replay) is settled as failed, so
      // the queue item stays queued and the loop is not left waiting, and
      // anything it reports later is attributed to a chat that no longer
      // has a request (ignored by the visible state).
      const abandoned = requestsRef.current.get(chatIdRef.current);
      requestsRef.current.delete(chatIdRef.current);
      abandoned?.flushResolve?.(false);
      // The fresh chat instance starts empty and must be re-seeded before
      // anything is sent into it. The cached history predates every turn
      // sent since it was fetched, so it is refreshed first and re-seeding
      // waits for that newer copy (see the seeding effect).
      const abandonedConversationId = conversationIdRef.current;
      seededForRef.current = null;
      setSeededFor(null);
      if (abandonedConversationId) {
        seedNotBeforeRef.current = { conversationId: abandonedConversationId, at: Date.now() };
        void queryClient.invalidateQueries({ queryKey: ["conversation-messages", abandonedConversationId] });
      }
      setStreamGeneration((generation) => generation + 1);
      useAppStore.getState().setStreaming(false);
      // Task 12: a Stop pending on the abandoned instance no longer applies.
      stopRequestedForRef.current = null;
      setStopRequestedFor(null);
      setTimedOut(true);
    }, STUCK_STREAM_TIMEOUT_MS);
    return () => clearTimeout(timer);
    // The timer must restart only when streaming starts/stops; queryClient
    // is the provider's single stable client and is read when it fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStreaming]);

  // Persistent chat history (Step 6) — seeds a resumed conversation's
  // saved messages exactly once per conversationId. `seededForRef` (not a
  // plain boolean) is what makes "once per conversation" correct across a
  // conversation switch: `initialMessages` legitimately becomes available
  // again for a NEW conversationId, and must be applied again for that
  // new id, but must never re-apply for the SAME id after the user has
  // since sent a message in it (which would wipe out what they just
  // sent). `initialMessages === undefined` means "still loading" (see
  // hooks/useConversationMessages.ts) and is deliberately not treated the
  // same as `[]` ("loaded, genuinely empty") — seeding only happens once
  // the real answer is known, never speculatively. Sending is refused until
  // this has run for the current conversation (`historyReady`), so seeding
  // can never replace a message the user has already sent here. A failed
  // history request seeds what is known (usually nothing) so the user is
  // not blocked forever.
  useEffect(() => {
    if (!conversationId || seededForRef.current === conversationId) {
      return;
    }
    const notBefore = seedNotBeforeRef.current;
    const waitingForRefresh =
      notBefore !== null &&
      notBefore.conversationId === conversationId &&
      historyUpdatedAt !== undefined &&
      historyUpdatedAt < notBefore.at;
    if (initialMessages !== undefined && (!waitingForRefresh || historyFailed)) {
      setMessages(initialMessages);
    } else if (historyFailed) {
      setMessages([]);
    } else {
      return;
    }
    seededForRef.current = conversationId;
    seedNotBeforeRef.current = null;
    setSeededFor(conversationId);
  }, [initialMessages, conversationId, setMessages, historyFailed, historyUpdatedAt]);

  // Requirement 8.2 — automatically retry queued messages when
  // connectivity is restored. The browser's native "online" event, not
  // polling — navigator.onLine is only checked reactively here, never
  // pinged proactively. Each item is replayed into the current chat
  // instance, so the replay waits until that chat's history is seeded
  // (otherwise seeding would erase the replayed message from the list).
  // Kept in a ref so both the "online" listener and the readiness effect
  // call the latest version.
  const replayOfflineQueueRef = useRef<() => void>(() => {});
  useEffect(() => {
    replayOfflineQueueRef.current = () => {
      void flushOfflineQueue((item: QueuedChatMessage) => {
        return new Promise<boolean>((resolve) => {
          lastAttemptedTextRef.current = item.text;
          // MVP M5 micro-correction: recorded BEFORE calling sendMessage,
          // so an error can tell "this failure belongs to a replay of THIS
          // exact item" from "a fresh, normal send" — now on the request's
          // own record, together with the flush loop's resolver.
          beginRequestIn(requestsRef.current, chatIdRef.current, {
            conversationId: item.conversationId,
            workspaceId: item.workspaceId,
            text: item.text,
            videoTimestamp: item.videoTimestamp,
            replayItem: item,
            flushResolve: resolve,
          });
          // Replay MUST use the queued item's own ORIGINAL
          // workspaceId/conversationId/videoTimestamp -- never
          // whichever workspace/conversation/video happens to be
          // active right now (the user may have switched any of them
          // while this item sat in the queue) -- overridden per-call
          // via sendMessage's `body` option, which merges on top of
          // (and here, deliberately overrides) the transport's own
          // `body` function above.
          sendMessage(
            { text: item.text },
            { body: { conversationId: item.conversationId, workspaceId: item.workspaceId, videoTimestamp: item.videoTimestamp } }
          );
        });
      });
    };
  }, [sendMessage]);

  useEffect(() => {
    function handleOnline() {
      if (!isHistoryReadyNow()) {
        // Replayed by the readiness effect below once history is seeded.
        // Several "online" events while waiting still cause one replay.
        replayPendingRef.current = true;
        return;
      }
      replayOfflineQueueRef.current();
    }

    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, []);

  // Runs a deferred replay once history is ready. The pending flag is
  // cleared before replaying, and flushOfflineQueue's own re-entrancy guard
  // plus its dequeue-on-success mean an item is never sent twice even if an
  // "online" event lands at the same time.
  useEffect(() => {
    if (!historyReady || !replayPendingRef.current || isOffline()) {
      return;
    }
    replayPendingRef.current = false;
    replayOfflineQueueRef.current();
  }, [historyReady]);

  function submitMessage(text: string) {
    // `seededForRef` (not the `historyReady` state) so a send in the same
    // tick as the history arriving still waits for the seed.
    if (!text.trim() || isStreaming || !conversationId || seededForRef.current !== conversationId) {
      return;
    }

    if (isOffline()) {
      // Requirement 8.1 — queued immediately, without ever attempting a
      // request that's already known to be futile.
      useAppStore.getState().enqueueOfflineMessage({
        id: crypto.randomUUID(),
        text,
        workspaceId,
        conversationId,
        videoTimestamp: useAppStore.getState().video.activeMediaId
          ? useAppStore.getState().video.currentTimestamp
          : null,
        queuedAt: new Date(),
      });
      return;
    }

    lastAttemptedTextRef.current = text;
    beginRequestIn(requestsRef.current, chatId, {
      conversationId,
      workspaceId,
      text,
      videoTimestamp: useAppStore.getState().video.activeMediaId ? useAppStore.getState().video.currentTimestamp : null,
      replayItem: null,
      flushResolve: null,
    });
    setTimedOut(false);
    clearDraft();
    clearStopState();
    sendMessage({ text });
  }

  /** Task 12 — the student's Stop action. Reuses `useChat().stop()` (see
   * the `stopRequestedFor` comment above); calls it at most once per
   * request, and only while this chat instance is actually streaming. */
  function stopGeneration() {
    if (!isStreaming || stopRequestedForRef.current === chatId) {
      return;
    }
    stopRequestedForRef.current = chatId;
    setStopRequestedFor(chatId);
    void stop();
  }

  function retry() {
    clearDraft();
    clearStopState();
    // regenerate() resends the chat's last user message with its SAME id,
    // so that id is the new request's draft tag and must be accepted again.
    const resentId = lastUserMessageId(messages as Array<{ id?: string; role?: string }>);
    if (resentId) {
      finishedRequestIdsRef.current.delete(resentId);
    }
    if (conversationId) {
      beginRequestIn(requestsRef.current, chatId, {
        conversationId,
        workspaceId,
        text: lastAttemptedTextRef.current ?? "",
        videoTimestamp: useAppStore.getState().video.activeMediaId ? useAppStore.getState().video.currentTimestamp : null,
        replayItem: null,
        flushResolve: null,
      });
    }
    clearError();
    regenerate();
  }

  return {
    messages,
    submitMessage,
    isStreaming,
    draft,
    error,
    retry,
    stop: stopGeneration,
    /** A Stop was requested for the current request and is still settling. */
    isStopping: isStreaming && stopRequestedFor === chatId,
    /** The current chat's last request was stopped by the student. */
    stopped: !isStreaming && stoppedFor === chatId,
    timedOut,
    historyReady,
    offlineQueue: useAppStore((state) => state.chat.offlineQueue),
  };
}
