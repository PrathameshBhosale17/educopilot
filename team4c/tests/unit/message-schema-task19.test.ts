// @vitest-environment node
import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { Types } from "mongoose";

import { MessageModel } from "@/models/Message";

/**
 * Task 19 review — checks against the REAL Mongoose schema and the REAL route source (no model mocks):
 * the documents the persistence code writes are valid, the answer link field exists, the idempotency
 * index is declared, and the chat route itself never inserts a message (only lib/questionPersistence.ts
 * does: the question once at acceptance, the answer once on completion).
 */

describe("Message schema (real model, validation only — no database)", () => {
  it("accepts a question with its lifecycle fields and an answer linked with replyTo", () => {
    const conversationId = new Types.ObjectId();
    const question = new MessageModel({
      conversationId, role: "user", content: "Q", clientMessageId: "chat::1",
      generationState: "generating", generationAttemptId: "a1", generationLeaseExpiresAt: new Date(),
    });
    expect(question.validateSync()).toBeUndefined();
    const answer = new MessageModel({ conversationId, role: "assistant", content: "A", replyTo: question._id });
    expect(answer.validateSync()).toBeUndefined();
    expect(answer.replyTo?.toString()).toBe(question._id.toString());
  });

  it("rejects an unknown generation state", () => {
    const doc = new MessageModel({ conversationId: new Types.ObjectId(), role: "user", content: "Q", generationState: "done" });
    expect(doc.validateSync()?.errors.generationState).toBeDefined();
  });

  it("declares the unique partial idempotency index on {conversationId, clientMessageId}", () => {
    const index = MessageModel.schema.indexes().find(([, options]) => options.name === "conversation_client_message_unique");
    expect(index).toBeDefined();
    expect(index![0]).toEqual({ conversationId: 1, clientMessageId: 1 });
    expect(index![1]).toMatchObject({ unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } } });
  });
});

describe("chat route source", () => {
  it("contains no direct message insert (the question is never inserted a second time on success)", () => {
    const source = readFileSync(path.join(process.cwd(), "app", "api", "chat", "route.ts"), "utf8");
    expect(source).not.toMatch(/MessageModel\s*\.\s*create/);
    expect(source).not.toMatch(/from "@\/models\/Message"/);
    expect(source).toMatch(/attempt\.complete\(/); // the answer is stored only through the attempt
  });
});
