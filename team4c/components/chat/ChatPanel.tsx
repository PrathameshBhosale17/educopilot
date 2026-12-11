"use client";

import { useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Send, Square, Loader2, AlertCircle, WifiOff, Sparkles, Lightbulb, ListChecks, MessageSquareQuote, ScrollText, Scale, GraduationCap } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { SourceAttribution } from "@/components/chat/SourceAttribution";
import { EmptyState } from "@/components/shared/EmptyState";
import { useChatStream } from "@/hooks/useChatStream";
import { useActiveConversation } from "@/hooks/useActiveConversation";
import { useConversationMessages } from "@/hooks/useConversationMessages";
import { useComposerDraft } from "@/hooks/useComposerDraft";
import { SourceScopePicker } from "@/components/chat/SourceScopePicker";
import { ChatNetworkNotice } from "@/components/network/NetworkNotice";
import { formatChatErrorMessage } from "@/lib/networkErrors";
import { DRAFT_LABEL, draftDisplayText } from "@/lib/draftStream";
import { useAppStore, type SourceAttribution as SourceAttributionType } from "@/store/appStore";
import type { QuestionGeneration } from "@/hooks/useConversationMessages";
import { MAX_QUESTION_CHARS, QUESTION_TOO_LONG_MESSAGE, questionLength } from "@/lib/validation";

/** Task 20 (PCA-10): the character counter appears this close to the limit. */
const QUESTION_COUNTER_THRESHOLD = MAX_QUESTION_CHARS - 200;

/** Task 19 — the stored outcome of a question that has no completed answer (restored history only). */
function questionGenerationOf(message: { parts: Array<{ type: string; data?: unknown }> }): QuestionGeneration | null {
  const part = message.parts.find((p) => p.type === "data-generation");
  return part ? (part.data as QuestionGeneration) : null;
}

const QUESTION_STATE_TEXT: Record<QuestionGeneration["state"], string> = {
  failed: "The answer couldn't be generated.",
  stopped: "This answer was stopped before it finished.",
  interrupted: "This answer was interrupted before it finished.",
  generating: "This question is still being answered. Refresh in a moment to see the answer.",
};

/**
 * Chat_Panel — Accion Labs Requirement 2 (Chat Interface with Streaming
 * Responses) and Requirement 3 (Source Attribution).
 *
 * Covers, per Requirement 2's acceptance criteria:
 *   2.3 — loading indicator + disabled submit while streaming
 *   2.4 — input re-enables on completion, response persisted (via
 *         useChatStream's onFinish -> appStore.addMessage)
 *   2.5 — inline error + retry button on failure/disconnect
 *   2.6 — full conversation history, scrollable, up to 500 messages
 *         without performance degradation
 *
 * Requirement 2.6 / virtualization (corrective change): the requirement
 * text itself only describes an outcome ("scrollback ... without
 * performance degradation for up to 500 messages"), but the Accion Labs
 * Implementation Plan's own Task 2.1 — which lists this exact requirement
 * (2.6) among the ones it covers — explicitly prescribes the approach:
 * "Build message list with virtual scrolling support for 500+ messages."
 * That's the document naming its own implementation technique, not this
 * codebase choosing one independently. `@tanstack/react-virtual` was
 * selected because it's the smallest well-supported option and pairs with
 * `@tanstack/react-query`, already installed for Task 1.3 — no new vendor
 * ecosystem introduced.
 *
 * Why this satisfies the requirement (mechanism, not just a passing
 * test): `useVirtualizer` only mounts DOM nodes for items in/near the
 * visible scroll viewport (a small, roughly constant number regardless of
 * total message count — see `overscan` below), rather than one DOM node
 * per message. A 500-message conversation therefore keeps the mounted DOM
 * node count close to what a 10-message conversation would have, which is
 * the actual mechanism behind "no performance degradation," not an
 * incidental side effect of a test passing. The Accion Labs document does
 * not specify a numeric rendering-time threshold, so none is claimed here.
 */

interface SuggestionChip {
  icon: typeof Lightbulb;
  label: string;
  query: string;
}

const SUGGESTION_CHIPS: SuggestionChip[] = [
  { icon: Lightbulb, label: "Explain this simply", query: "Explain the key idea in this material simply, like I'm new to the topic." },
  { icon: ScrollText, label: "Summarize the material", query: "Summarize the main points of this material." },
  { icon: ListChecks, label: "Key concepts", query: "What are the key concepts I should know from this material?" },
  { icon: GraduationCap, label: "Exam questions", query: "Give me a few exam-style questions based on this material." },
  { icon: MessageSquareQuote, label: "Explain with an example", query: "Explain the main concept with a concrete example." },
  { icon: Scale, label: "Compare two concepts", query: "Compare and contrast the two most important concepts covered here." },
];

export function ChatPanel({ workspaceId }: { workspaceId: string }) {
  const conversationId = useActiveConversation(workspaceId);
  // Persistent chat history (Step 6) — restores a selected/resumed
  // conversation's saved messages.
  const { initialMessages, isError: historyFailed, historyUpdatedAt } = useConversationMessages(
    workspaceId,
    conversationId
  );
  const {
    messages,
    submitMessage,
    isStreaming,
    draft,
    error,
    retry,
    stop,
    isStopping,
    stopped,
    timedOut,
    historyReady,
    offlineQueue,
  } = useChatStream(workspaceId, conversationId, initialMessages, { historyFailed, historyUpdatedAt });
  // Restoration-race fix: "restoring" until the selected conversation's
  // history has actually been seeded into the chat (not merely fetched).
  // This also distinguishes "still loading this conversation's history"
  // from "confirmed genuinely empty", so the wrong empty-state copy is never
  // shown mid-fetch. Sending is disabled for the same span: seeding
  // replaces the message list, so a message sent before it would vanish.
  const isRestoring = conversationId !== null && !historyReady;
  const canSend = !isStreaming && historyReady;
  // Task 20 (PCA-09): starting this workspace's conversation failed — say so instead of leaving the chat
  // silently disabled, and offer another attempt (hooks/useActiveConversation.ts).
  const conversationInitFailed = useAppStore((state) => state.chat.conversationInitFailedFor === workspaceId);
  // Task 15 — the input's unsent text is kept per conversation (scoped by signed-in user and workspace),
  // so switching conversations never shows or loses another conversation's draft.
  const userId = useAppStore((state) => state.session?.userId ?? null);
  const { text: input, setText: setInput, clearAfterSend } = useComposerDraft(userId, workspaceId, conversationId);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const rowVirtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollContainerRef.current,
    // A reasonable starting estimate for a short text bubble; actual
    // height is measured per-item below via `measureElement`, so variable
    // message lengths (including a streaming message growing token by
    // token) are handled correctly, not just fixed-height rows.
    estimateSize: () => 56,
    overscan: 8,
    // Measuring a bubble while React renders must not force a synchronous re-render: with the default
    // (true) React reports "flushSync was called from inside a lifecycle method" in development.
    useFlushSync: false,
  });

  // Keeps the newest message in view as it streams in or as new messages
  // arrive — without this, virtualization would only render the visible
  // window and the user would not see incremental token updates land at
  // the bottom, which would break the "must not break incremental
  // assistant-token rendering" requirement. Depends on the last message's
  // own text content (not just its id) so it re-fires on every streamed
  // token, not only when a new message is added.
  const lastMessage = messages[messages.length - 1];
  const lastMessageText = lastMessage
    ? lastMessage.parts
        .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("")
    : "";

  useEffect(() => {
    if (messages.length > 0) {
      rowVirtualizer.scrollToIndex(messages.length - 1, { align: "end" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, lastMessageText]);

  // Step 3 — draft streaming (off unless TEAM_B_STREAM_DRAFTS=true on the
  // server). The draft is UNVERIFIED text: it is shown only in its own
  // labelled, visually distinct area below the conversation — never as an
  // assistant bubble, never with citation markers or chips — and only until
  // verified answer text exists. Once the assistant message has real
  // (verified) text, the draft is not shown at all; the route also clears
  // it before writing that text, and useChatStream hides it on completion,
  // errors and aborts.
  const assistantHasVerifiedText = lastMessage?.role === "assistant" && lastMessageText.length > 0;
  const displayDraft = assistantHasVerifiedText ? "" : draftDisplayText(draft);
  const showDraft = isStreaming && displayDraft.trim().length > 0;

  useEffect(() => {
    if (showDraft && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
  }, [showDraft, displayDraft]);

  // Stage 2 — this project's own local CPU-only Ollama generation is
  // genuinely slow and variable (8.9s-140s+ measured across real
  // validation passes, see docs/LIMITATIONS.md), and the streaming
  // design (Stage 9B/team4b's own Phase-5K-safe buffering) deliberately
  // withholds the first visible token until enough of the answer is
  // known to be safe to show — so a real, correctly-working request can
  // legitimately leave the assistant bubble showing no text for well
  // over LONG_WAIT_THRESHOLD_MS while "Thinking…" is the only signal
  // something is happening. Reported as "the response remains blank...
  // appears empty or stuck" — investigated live (real streaming
  // requests, confirmed progressively updating DOM, no hang, no
  // console/network error) and traced through useChatStream.ts/
  // app/api/chat/route.ts (no artificial timeout or stale-response
  // guard exists to discard a slow-but-valid answer). This adds a
  // second, more reassuring line once a request has genuinely been
  // running a while, so a slow-but-healthy generation reads as "still
  // working," not as something that might be stuck — without changing
  // streaming behavior, timeouts, or any backend code.
  const LONG_WAIT_THRESHOLD_MS = 15_000;
  const [isTakingLongerThanUsual, setIsTakingLongerThanUsual] = useState(false);
  useEffect(() => {
    if (!isStreaming) {
      setIsTakingLongerThanUsual(false);
      return;
    }
    const timer = setTimeout(() => setIsTakingLongerThanUsual(true), LONG_WAIT_THRESHOLD_MS);
    return () => clearTimeout(timer);
  }, [isStreaming]);

  // Task 20 (PCA-10): the backend refuses questions over MAX_QUESTION_CHARS; say so before sending.
  const questionChars = questionLength(input);
  const questionTooLong = questionChars > MAX_QUESTION_CHARS;

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.trim() || !canSend || questionTooLong) {
      return;
    }
    submitMessage(input);
    clearAfterSend(); // clears only THIS conversation's draft
  }

  function handleSuggestion(query: string) {
    if (!canSend) return;
    submitMessage(query);
  }

  return (
    <div className="flex h-full flex-col">
      <SourceScopePicker workspaceId={workspaceId} conversationId={conversationId} />
      {/* Task 7: a scrollable region must be keyboard-reachable even when it holds nothing focusable
          (axe: scrollable-region-focusable, e.g. the empty chat or a long answer without links). */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        tabIndex={0}
        role="region"
        aria-label="Message list"
      >
        {isRestoring ? (
          // Distinct from the "no messages yet" empty state below — this
          // conversation may well have history, it just hasn't loaded
          // yet. Showing "Ask your AI tutor" here would misrepresent a
          // conversation that actually has saved messages.
          <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>Loading conversation…</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-5">
            <EmptyState
              icon={Sparkles}
              title="Ask your AI tutor"
              description="Ask questions about your uploaded course material and learn faster."
              className="border-none"
            />
            <div className="flex w-full max-w-sm flex-wrap justify-center gap-2" role="group" aria-label="Suggested questions">
              {SUGGESTION_CHIPS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => handleSuggestion(chip.query)}
                  disabled={!canSend}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card/60 px-3 py-1.5 text-xs font-medium text-foreground/90 transition-colors duration-[var(--duration-sm)] hover:border-primary/40 hover:bg-primary/10 hover:text-brand-indigo focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <chip.icon className="h-3.5 w-3.5 text-brand-indigo" aria-hidden="true" />
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <ul
            className="relative w-full"
            style={{ height: rowVirtualizer.getTotalSize() }}
            aria-live="polite"
          >
            {rowVirtualizer.getVirtualItems().map((virtualItem) => {
              const message = messages[virtualItem.index];
              const messageText = message.parts
                .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
                .map((part) => part.text)
                .join("");
              // An assistant message exists as soon as its stream starts,
              // before any verified text arrives (with drafts on, the draft
              // parts arrive first; on a mid-stream error no text may ever
              // arrive). Such a message has nothing to show, so no bubble is
              // rendered for it — otherwise an empty grey bubble sits above
              // the draft area or the error. The row itself is kept so the
              // virtualizer's item count and measurement are unchanged.
              const showBubble = message.role === "user" || messageText.length > 0;
              return (
                <li
                  key={message.id}
                  data-index={virtualItem.index}
                  ref={rowVirtualizer.measureElement}
                  className="absolute left-0 top-0 w-full pb-3"
                  style={{ transform: `translateY(${virtualItem.start}px)` }}
                >
                  {showBubble ? (
                    <div
                      className={
                        // NOTE: the assistant branch's exact classes
                        // `rounded-lg bg-muted` are a real E2E test contract
                        // (tests/e2e/core-rag.spec.ts's `assistantBubbles`
                        // locator disambiguates the message bubble from the
                        // sibling citations row, which shares `mr-auto`/
                        // `max-w-[80%]` but never `bg-muted`) — kept
                        // literally present, extra visual polish layered
                        // around them rather than replacing them.
                        message.role === "user"
                          ? "ml-auto max-w-[80%] rounded-lg bg-gradient-to-br from-primary to-brand-violet px-3.5 py-2.5 text-primary-foreground shadow-[var(--shadow-sm)]"
                          : "mr-auto max-w-[80%] rounded-lg bg-muted px-3.5 py-2.5 shadow-[var(--shadow-sm)]"
                      }
                    >
                      <MarkdownContent content={messageText} />
                    </div>
                  ) : null}
                  {(() => {
                    // Task 19 — a restored question without a completed answer: why, any verified
                    // partial text (clearly marked incomplete — never styled as an answer), and Retry on
                    // the latest one. Hidden once an answer follows it (e.g. after a successful retry).
                    const generation = message.role === "user" ? questionGenerationOf(message) : null;
                    const next = messages[virtualItem.index + 1];
                    if (!generation || next?.role === "assistant") {
                      return null;
                    }
                    const isLatest = virtualItem.index === messages.length - 1;
                    const canRetry = isLatest && generation.state !== "generating" && !isStreaming && !error;
                    return (
                      <div className="ml-auto mt-1.5 flex max-w-[80%] flex-col items-end gap-1.5" data-testid="question-status">
                        {generation.partialAnswer ? (
                          <div className="w-full rounded-md border border-dashed border-border/70 px-3 py-2 text-sm text-muted-foreground">
                            <p className="mb-1 text-[0.7rem] font-medium uppercase tracking-wide">Incomplete answer</p>
                            <p className="whitespace-pre-wrap">{generation.partialAnswer}</p>
                          </div>
                        ) : null}
                        <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {generation.state === "failed" && generation.error ? generation.error : QUESTION_STATE_TEXT[generation.state]}
                          </span>
                          {canRetry ? (
                            // A stop is not a failure (Task 12): it is offered as "Ask again".
                            <Button type="button" variant="outline" size="sm" className="h-7" onClick={retry}>
                              {generation.state === "stopped" ? "Ask again" : "Retry"}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })()}
                  {(() => {
                    // Requirement 3.1 — attributions render as clickable
                    // inline elements associated with the assistant
                    // response they belong to, read from the same
                    // `message.parts` array already used for text above.
                    const citationsPart = message.parts.find(
                      (part): part is { type: "data-citations"; data: SourceAttributionType[] } =>
                        part.type === "data-citations"
                    );
                    if (!citationsPart || citationsPart.data.length === 0) {
                      return null;
                    }
                    return (
                      <div className="mr-auto mt-2 max-w-[80%]">
                        {citationsPart.data.length > 1 ? (
                          <p className="mb-1 text-[0.7rem] font-medium uppercase tracking-wide text-muted-foreground">
                            Sources ({citationsPart.data.length})
                          </p>
                        ) : null}
                        <div className="flex flex-wrap gap-1.5">
                          {citationsPart.data.map((attribution, index) => (
                            <SourceAttribution key={`${attribution.fileId}-${index}`} attribution={attribution} />
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                </li>
              );
            })}
          </ul>
        )}

        {isStreaming ? (
          <div className="mt-2 flex flex-col gap-1 text-sm text-muted-foreground">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{showDraft ? DRAFT_LABEL : "Thinking…"}</span>
            </div>
            {showDraft ? (
              // Deliberately NOT `rounded-lg bg-muted` (the E2E contract for
              // a real assistant bubble) and aria-live="off" so assistive
              // technology announces only the verified answer.
              <div
                data-testid="draft-answer"
                aria-live="off"
                className="mr-auto max-w-[80%] whitespace-pre-wrap rounded-md border border-dashed border-border/70 px-3.5 py-2.5 italic text-muted-foreground"
              >
                {displayDraft}
              </div>
            ) : null}
            {isTakingLongerThanUsual ? (
              <span className="pl-6 text-xs" role="status">
                Still working — detailed answers on this local setup can take a little longer.
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Task 12: shown after the student pressed Stop. Task 19: the question was stored when it was
            sent, and the stopped answer is kept only as an incomplete answer (never as a completed one);
            "Ask again" re-asks the same stored question (no duplicate message). Deliberately not labelled
            "Retry": a stop is not presented as a failure (Task 12). */}
        {stopped ? (
          <div className="mt-2 flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Square className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Response stopped. Your question is saved in this conversation; the unfinished answer is kept as incomplete.</span>
            <Button type="button" variant="outline" size="sm" className="h-7" onClick={retry} disabled={isStreaming}>
              Ask again
            </Button>
          </div>
        ) : null}

        {timedOut ? (
          <div
            className="mt-2 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
            role="status"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>This response took too long and may be stuck. Please try asking again.</span>
          </div>
        ) : null}

        {offlineQueue.length > 0 ? (
          <div
            className="mt-2 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
            role="status"
          >
            <WifiOff className="h-4 w-4 shrink-0" />
            <span>
              {offlineQueue.length === 1
                ? "Message queued — it will send when you're back online."
                : `${offlineQueue.length} messages queued — they'll send when you're back online.`}
            </span>
          </div>
        ) : null}

        {error ? (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <span className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4" />
              {/* Network Intelligence (ported from the original Team 4C
                  project): distinguishes a network failure from a server
                  error, and unwraps the API's JSON `{error}` body instead
                  of printing it raw. Plain messages are unchanged. */}
              {formatChatErrorMessage(error) || "Something went wrong. Please try again."}
            </span>
            <Button variant="outline" size="sm" onClick={retry}>
              Retry
            </Button>
          </div>
        ) : null}
      </div>

      {conversationId === null && conversationInitFailed ? (
        <div
          role="alert"
          className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <span className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            We couldn&apos;t start a conversation. Check your connection and try again.
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => useAppStore.getState().retryConversationInit()}>
            Try again
          </Button>
        </div>
      ) : null}

      {/* Network Intelligence: non-blocking slow/offline hint directly
          above the input. Never disables sending — offline sends still go
          to the existing OfflineQueue via useChatStream. */}
      <ChatNetworkNotice isStreaming={isStreaming} />

      {questionChars > QUESTION_COUNTER_THRESHOLD ? (
        <p
          id="question-length"
          className={`px-3 pb-1 text-right text-xs ${questionTooLong ? "text-destructive" : "text-muted-foreground"}`}
          aria-live="polite"
        >
          {questionTooLong ? `${QUESTION_TOO_LONG_MESSAGE} ` : ""}
          {questionChars.toLocaleString("en-US")} / {MAX_QUESTION_CHARS.toLocaleString("en-US")}
        </p>
      ) : null}

      <form onSubmit={handleSubmit} className="flex gap-2 border-t border-border/70 bg-card/40 p-3">
        <Input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Ask a question about your course material…"
          disabled={!canSend}
          aria-label="Chat message"
          aria-invalid={questionTooLong ? true : undefined}
          aria-describedby={questionChars > QUESTION_COUNTER_THRESHOLD ? "question-length" : undefined}
        />
        {isStreaming ? (
          // Task 12 — replaces Send while an answer is generating. A plain
          // button (never a submit), so Enter in the disabled input cannot
          // trigger it; disabled once pressed so a double click stops once.
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={stop}
            disabled={isStopping}
            className="shrink-0"
            title="Stop generating"
          >
            <Square className="h-4 w-4 fill-current" aria-hidden="true" />
            <span className="sr-only">{isStopping ? "Stopping…" : "Stop generating"}</span>
          </Button>
        ) : (
          <Button
            type="submit"
            size="icon"
            disabled={!canSend || !input.trim() || questionTooLong}
            className="shrink-0"
          >
            <Send className="h-4 w-4" />
            <span className="sr-only">Send</span>
          </Button>
        )}
      </form>
    </div>
  );
}
