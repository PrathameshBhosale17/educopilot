"use client";

import { useQuery } from "@tanstack/react-query";
import type { UIMessage } from "ai";

import type { SourceAttribution } from "@/store/appStore";

/**
 * Task 19 — why a stored question has no completed answer (absent for answered questions). Carried into
 * the UI message as a `data-generation` part on the user message.
 */
export interface QuestionGeneration {
  state: "generating" | "failed" | "stopped" | "interrupted";
  error?: string | null;
  partialAnswer?: string;
}

interface RestoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  citations?: SourceAttribution[];
  generation?: QuestionGeneration;
}

interface MessagesResponse {
  conversationId: string;
  messages: RestoredMessage[];
}

/**
 * Converts one message from `GET /api/conversations/[id]/messages`'s
 * response into the exact `UIMessage` shape `ChatPanel`/`useChatStream`
 * already render live messages in — a restored message and a live one are
 * indistinguishable to the rendering code below this point. Citations go
 * into a `data-citations` part with the SAME `SourceAttribution[]` shape
 * the live streaming response already sends (app/api/chat/route.ts's
 * `data-citations` stream part) — no new citation-rendering path is
 * introduced.
 */
function toUIMessage(message: RestoredMessage): UIMessage {
  return {
    id: message.id,
    role: message.role,
    parts: [
      { type: "text", text: message.content },
      ...(message.citations && message.citations.length > 0
        ? [{ type: "data-citations" as const, data: message.citations }]
        : []),
      ...(message.role === "user" && message.generation
        ? [{ type: "data-generation" as const, data: message.generation }]
        : []),
    ],
  } as UIMessage;
}

/**
 * Persistent chat history — Step 6. Fetches a conversation's saved
 * message history (Step 4's endpoint) and adapts it into the shape
 * `useChatStream` seeds `useChat()` with on conversation selection.
 *
 * `enabled: !!conversationId` — no request while
 * `useActiveConversation` is still establishing the active conversation
 * (conversationId is briefly `null` on a first visit).
 *
 * `initialMessages` is `undefined` while loading/not yet requested (a
 * real "don't know yet" state, distinct from `[]`, which means "loaded,
 * genuinely no messages") — callers must not treat the two the same.
 *
 * Stale-cache fix: `useChatStream` seeds a conversation only once per
 * visit, so whatever `initialMessages` holds at that moment is what the
 * user sees. Coming back to a conversation used to seed the copy cached on
 * the previous visit (up to 10s old and never refetched, or older and
 * refetched too late to be used), which leaves out messages sent since. So:
 *   - `staleTime: 0`: every visit (each change of query key) refetches.
 *   - `initialMessages` is only exposed once the query has been fetched
 *     during THIS visit (`isFetchedAfterMount`, which React Query resets
 *     whenever the query key changes). Cached data from an earlier visit is
 *     never seeded. A failed refetch also counts as fetched, so the cached
 *     copy is then the fallback rather than nothing.
 * A background refetch (e.g. on window focus) does not reset
 * `isFetchedAfterMount`, so it never hides an already-shown conversation.
 */
export function useConversationMessages(workspaceId: string, conversationId: string | null) {
  const { data, isError, isFetchedAfterMount, dataUpdatedAt } = useQuery<MessagesResponse>({
    queryKey: ["conversation-messages", conversationId],
    queryFn: async () => {
      const response = await fetch(
        `/api/conversations/${conversationId}/messages?workspaceId=${encodeURIComponent(workspaceId)}`
      );
      if (!response.ok) {
        throw new Error("Unable to load conversation history.");
      }
      return response.json();
    },
    enabled: !!conversationId,
    staleTime: 0,
  });

  const initialMessages = data && isFetchedAfterMount ? data.messages.map(toUIMessage) : undefined;

  return {
    initialMessages,
    // "Restoring": a conversation is selected and neither fresh history
    // nor a final failure is known yet.
    isLoading: !!conversationId && initialMessages === undefined && !isError,
    isError,
    /** When `initialMessages` was fetched; see useChatStream's watchdog. */
    historyUpdatedAt: initialMessages ? dataUpdatedAt : undefined,
  };
}
