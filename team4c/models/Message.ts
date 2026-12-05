import { Schema, model, models, Types, type InferSchemaType, type Model } from "mongoose";

/**
 * Fields match docs/decisions.md §4 "messages" exactly.
 *
 * `citations` mirrors the exact shape agreed in docs/api-contracts.md §B.2 /
 * §B.5: { fileId, type, timestampSeconds?, pageNumber? }. No additional
 * citation fields (e.g. a text snippet) are added here — that field is
 * explicitly marked "TO CONFIRM" in api-contracts.md, not approved yet, so
 * it does not belong in the schema until Team B's contract is finalized.
 *
 * `citations[].type` intentionally has only two values ("video" | "pdf"),
 * not three — this is a deliberate subset of the file `type` enum, not an
 * omission. A `youtube_url` file's citations use type "video", since both
 * MP4 and YouTube content seek identically via react-player. This mapping is
 * documented in docs/decisions.md §16, item 2.
 */
export const CITATION_TYPE_VALUES = ["video", "pdf"] as const;
export type CitationType = (typeof CITATION_TYPE_VALUES)[number];

export const MESSAGE_ROLE_VALUES = ["user", "assistant"] as const;
export type MessageRole = (typeof MESSAGE_ROLE_VALUES)[number];

/**
 * Task 19 — lifecycle of the answer to a USER message (lib/questionPersistence.ts):
 *   generating -> answered | failed | stopped   (a retry moves failed/stopped back to generating)
 * Absent on messages created before Task 19: those are treated as answered (they were only ever saved
 * together with their answer).
 */
export const GENERATION_STATE_VALUES = ["generating", "answered", "failed", "stopped"] as const;
export type GenerationState = (typeof GENERATION_STATE_VALUES)[number];

const citationSchema = new Schema(
  {
    fileId: {
      type: Schema.Types.ObjectId,
      ref: "File",
      required: true,
    },
    type: {
      type: String,
      enum: CITATION_TYPE_VALUES,
      required: true,
    },
    timestampSeconds: {
      type: Number,
      required: false,
    },
    pageNumber: {
      type: Number,
      required: false,
    },
  },
  { _id: false }
);

const messageSchema = new Schema(
  {
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: "Conversation",
      required: true,
      index: true,
    },
    role: {
      type: String,
      enum: MESSAGE_ROLE_VALUES,
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    citations: {
      type: [citationSchema],
      required: false,
      default: undefined,
    },
    // ---- Task 19 (all optional; no migration) ------------------------------------------------------
    // USER messages: the client's message id (the AI SDK's own id for this question). Unique per
    // conversation (index below): the same question is stored exactly once however often its request
    // is retried or replayed.
    clientMessageId: { type: String, required: false },
    // USER messages: state of the answer, the attempt that currently owns it, that attempt's lease
    // (renewed while its request is alive; an expired lease means the attempt is gone), a fixed
    // user-facing failure text, and the verified partial text of a stopped attempt (never shown as a
    // complete answer, never sent to the RAG service as context).
    generationState: { type: String, enum: GENERATION_STATE_VALUES, required: false },
    generationAttemptId: { type: String, required: false },
    generationLeaseExpiresAt: { type: Date, required: false },
    generationError: { type: String, required: false },
    partialAnswer: { type: String, required: false },
    // ASSISTANT messages: the question this answers and the attempt that produced it.
    replyTo: { type: Schema.Types.ObjectId, ref: "Message", required: false },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

// Task 19 — one stored question per client message id per conversation (partial: only messages that
// have a client id; older messages and assistant messages are not constrained, so creating the index
// can never fail on existing data).
messageSchema.index(
  { conversationId: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } }, name: "conversation_client_message_unique" }
);

export type Message = InferSchemaType<typeof messageSchema> & {
  _id: Types.ObjectId;
};

export const MessageModel: Model<Message> =
  models.Message ?? model<Message>("Message", messageSchema);
