import { randomUUID } from "crypto";
import { Types, type HydratedDocument } from "mongoose";

import { MessageModel, type Message as MessageDoc } from "@/models/Message";

/**
 * Task 19 — durable student questions and their answer lifecycle.
 *
 * BEFORE: app/api/chat/route.ts persisted the question and the answer together, only once a complete
 * answer existed. A failure, a Stop, a closed tab, a dropped connection or a session expiry lost the
 * question entirely.
 *
 * NOW: the question is stored when the request is ACCEPTED (after authentication, the rate limit and the
 * conversation-ownership check, before the RAG service is called), with the AI SDK message id as its
 * idempotency key (`clientMessageId`, unique per conversation). Its answer has a lifecycle on the same
 * document:
 *
 *     generating --complete--> answered (+ one assistant message, replyTo = the question)
 *                --fail------> failed   (fixed message, no assistant message)
 *                --stop------> stopped  (verified partial text kept as `partialAnswer`, never as an answer)
 *     failed / stopped / expired generating --retry--> generating (new attempt id)
 *
 * SAFETY
 *  - Exactly once: the question is inserted once (unique index; a concurrent duplicate insert loses with
 *    E11000 and reuses the winner). A retry re-sends the same id and reuses the stored question — and
 *    its stored TEXT, so a retry always asks the original question.
 *  - One attempt at a time: an attempt CLAIMS the question with a conditional update (only from
 *    failed/stopped/answered-without-answer, or from a generating whose lease expired). A second attempt
 *    while one is live is refused ("busy").
 *  - Liveness: a generating attempt holds a lease renewed every GENERATION_HEARTBEAT_MS while its request
 *    is alive (the Task 18 pattern). If the server dies mid-answer, the lease expires and the question
 *    becomes retryable; it is shown as interrupted.
 *  - No late overwrite: every terminal write is conditional on `generationAttemptId === this attempt` and
 *    `generationState === "generating"`. A superseded attempt writes nothing (and creates no answer).
 *  - Already answered (e.g. the server finished but the browser lost the response): the stored answer is
 *    REPLAYED instead of generating a second one.
 *  - Never "complete" by accident: only `complete()` sets answered, and only it creates an assistant
 *    message. A partial answer lives only in `partialAnswer` of a stopped question.
 */

export const GENERATION_LEASE_TTL_MS = 2 * 60 * 1000;
export const GENERATION_HEARTBEAT_MS = 30 * 1000;
export const MAX_CLIENT_MESSAGE_ID_LENGTH = 200;
export const MAX_PARTIAL_ANSWER_CHARS = 20_000;

/** Fixed user-facing text for a failed generation (never a server detail). */
export const QUESTION_FAILED_MESSAGE = "The answer couldn't be generated. Your question is saved — you can retry.";

/** Stored states that are NOT a completed exchange (excluded from RAG context restoration). */
export const UNANSWERED_STATES = ["generating", "failed", "stopped"] as const;

export interface StoredCitation {
  fileId: unknown;
  type: "pdf" | "video";
  pageNumber?: number;
  timestampSeconds?: number;
}

export type BeginQuestionResult =
  | { kind: "attempt"; attempt: QuestionAttempt; question: string }
  | { kind: "replay"; answer: HydratedDocument<MessageDoc> }
  | { kind: "busy" }
  /** Nothing to persist (empty question): the caller keeps its pre-Task-19 behaviour. */
  | { kind: "none" };

function leaseExpiry(now = Date.now()): Date {
  return new Date(now + GENERATION_LEASE_TTL_MS);
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000;
}

function usableClientId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_CLIENT_MESSAGE_ID_LENGTH ? value : undefined;
}

/** One generation attempt that owns a stored question. Terminal methods run at most once. */
export class QuestionAttempt {
  private settled = false;
  private readonly stopHeartbeat: () => void;

  constructor(
    readonly conversationId: string,
    readonly questionId: Types.ObjectId,
    readonly attemptId: string
  ) {
    const timer = setInterval(() => {
      MessageModel.updateOne(this.ownedFilter(), { $set: { generationLeaseExpiresAt: leaseExpiry() } })
        .then((result) => {
          if (result && result.matchedCount === 0) clearInterval(timer); // lost or finished: stop renewing
        })
        .catch((error: unknown) => {
          console.warn("[chat] Question lease renewal failed:", error instanceof Error ? error.name : "Unknown error");
        });
    }, GENERATION_HEARTBEAT_MS);
    (timer as { unref?: () => void }).unref?.();
    this.stopHeartbeat = () => clearInterval(timer);
  }

  /** The atomic ownership condition every write of this attempt carries. */
  ownedFilter(): Record<string, unknown> {
    return { _id: this.questionId, generationAttemptId: this.attemptId, generationState: "generating" };
  }

  get isSettled(): boolean {
    return this.settled;
  }

  private async settle(update: Record<string, unknown>): Promise<boolean> {
    if (this.settled) return false;
    this.settled = true;
    this.stopHeartbeat();
    const result = await MessageModel.updateOne(this.ownedFilter(), update);
    return (result?.matchedCount ?? 0) > 0;
  }

  /**
   * The answer is complete: mark the question answered (only if this attempt still owns it), then store
   * the one assistant message. Returns false — and stores nothing — when a newer attempt superseded this
   * one. Database errors propagate (the caller reports a failed stream, as before Task 19).
   */
  async complete(answer: { content: string; citations?: StoredCitation[] }): Promise<boolean> {
    const owned = await this.settle({
      $set: { generationState: "answered" },
      $unset: { generationLeaseExpiresAt: "", generationError: "", partialAnswer: "" },
    });
    if (!owned) return false;
    await MessageModel.create({
      conversationId: this.conversationId,
      role: "assistant",
      content: answer.content,
      citations: answer.citations && answer.citations.length > 0 ? answer.citations : undefined,
      replyTo: this.questionId,
    });
    return true;
  }

  /** Generation failed. Best effort: never throws (it must not mask the original failure). */
  async fail(): Promise<void> {
    try {
      await this.settle({
        $set: { generationState: "failed", generationError: QUESTION_FAILED_MESSAGE },
        $unset: { generationLeaseExpiresAt: "", partialAnswer: "" },
      });
    } catch (error) {
      console.warn("[chat] Could not record a failed answer:", error instanceof Error ? error.name : "Unknown error");
    }
  }

  /**
   * The request was aborted (Stop, tab closed or refreshed, connection lost, session expired): keep the
   * verified text received so far as a PARTIAL answer of a stopped question. Best effort: never throws.
   */
  async stop(verifiedPartialText: string): Promise<void> {
    const partial = verifiedPartialText.trim().slice(0, MAX_PARTIAL_ANSWER_CHARS);
    try {
      await this.settle({
        $set: { generationState: "stopped", ...(partial ? { partialAnswer: partial } : {}) },
        $unset: { generationLeaseExpiresAt: "", generationError: "", ...(partial ? {} : { partialAnswer: "" }) },
      });
    } catch (error) {
      console.warn("[chat] Could not record a stopped answer:", error instanceof Error ? error.name : "Unknown error");
    }
  }
}

/** The stored answer of an already-answered question, if there is one. */
async function storedAnswerFor(question: HydratedDocument<MessageDoc>): Promise<HydratedDocument<MessageDoc> | null> {
  if (question.generationState === "answered") {
    return MessageModel.findOne({ conversationId: question.conversationId, role: "assistant", replyTo: question._id }).sort({
      createdAt: -1,
    });
  }
  // Pre-Task-19 message (no state): it was saved together with its answer — the next message, if it is
  // an assistant message.
  const next = await MessageModel.findOne({
    conversationId: question.conversationId,
    createdAt: { $gt: question.createdAt },
  }).sort({ createdAt: 1 });
  return next && next.role === "assistant" ? next : null;
}

/**
 * Stores (or finds) the question and claims it for a new attempt.
 * `conversationId` must already be ownership-checked by the caller; every lookup is scoped to it.
 */
export async function beginQuestionAttempt(input: {
  conversationId: string;
  clientMessageId: unknown;
  text: string;
}): Promise<BeginQuestionResult> {
  const { conversationId, text } = input;
  if (!text.trim()) return { kind: "none" };
  const clientId = usableClientId(input.clientMessageId);
  const attemptId = randomUUID();

  let existing: HydratedDocument<MessageDoc> | null = null;
  // A restored question is re-sent with its database id (history uses `_id` as the message id).
  if (clientId && /^[0-9a-f]{24}$/i.test(clientId) && Types.ObjectId.isValid(clientId)) {
    existing = await MessageModel.findOne({ _id: clientId, conversationId, role: "user" });
  }
  if (!existing && clientId) {
    existing = await MessageModel.findOne({ conversationId, role: "user", clientMessageId: clientId });
  }

  if (!existing) {
    try {
      // Created ALREADY owned by this attempt (state + attempt id + lease in the same insert): there is
      // no moment at which the stored question is unowned.
      const created = await MessageModel.create({
        conversationId,
        role: "user",
        content: text,
        ...(clientId ? { clientMessageId: clientId } : {}),
        generationState: "generating",
        generationAttemptId: attemptId,
        generationLeaseExpiresAt: leaseExpiry(),
      });
      return { kind: "attempt", attempt: new QuestionAttempt(conversationId, created._id, attemptId), question: text };
    } catch (error) {
      if (!isDuplicateKeyError(error) || !clientId) throw error;
      // A concurrent request stored the same question first: continue with that one.
      existing = await MessageModel.findOne({ conversationId, role: "user", clientMessageId: clientId });
      if (!existing) throw error;
    }
  }

  if (existing.generationState === undefined || existing.generationState === null || existing.generationState === "answered") {
    const answer = await storedAnswerFor(existing);
    if (answer) return { kind: "replay", answer };
  }

  const now = new Date();
  const claimed = await MessageModel.updateOne(
    {
      _id: existing._id,
      conversationId,
      role: "user",
      $or: [
        { generationState: { $in: ["failed", "stopped", "answered"] } },
        { generationState: { $exists: false } },
        { generationState: "generating", generationLeaseExpiresAt: { $lt: now } },
      ],
    },
    {
      $set: { generationState: "generating", generationAttemptId: attemptId, generationLeaseExpiresAt: leaseExpiry(now.getTime()) },
      $unset: { generationError: "", partialAnswer: "" },
    }
  );
  if ((claimed?.matchedCount ?? 0) === 0) return { kind: "busy" };
  return { kind: "attempt", attempt: new QuestionAttempt(conversationId, existing._id, attemptId), question: existing.content };
}

/**
 * How a stored question is presented in history. `null` = a normal answered question (incl. pre-Task-19).
 * "interrupted" = a generating attempt whose lease expired (its server request is gone).
 */
export function presentedGenerationState(
  question: Pick<MessageDoc, "generationState" | "generationLeaseExpiresAt">,
  hasStoredAnswer: boolean,
  now = new Date()
): "generating" | "failed" | "stopped" | "interrupted" | null {
  switch (question.generationState) {
    case "generating":
      return question.generationLeaseExpiresAt && question.generationLeaseExpiresAt.getTime() > now.getTime()
        ? "generating"
        : "interrupted";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "answered":
      return hasStoredAnswer ? null : "failed"; // answer missing (e.g. a crash right after marking)
    default:
      return null;
  }
}
