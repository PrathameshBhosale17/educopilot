import { NextResponse } from "next/server";
import type { HydratedDocument } from "mongoose";

import { auth } from "@/lib/auth";
import { assertConversationOwnership } from "@/lib/conversationAuth";
import { connectToDatabase } from "@/lib/mongodb";
import { OwnershipError } from "@/lib/ownership";
import { FileModel } from "@/models/File";
import { MessageModel, type Message as MessageDoc } from "@/models/Message";
import { restoreCitation } from "@/lib/messageCitations";
import { presentedGenerationState } from "@/lib/questionPersistence";

function serializeMessage(
  message: HydratedDocument<MessageDoc>,
  workspaceFiles: Map<string, { originalName: string; storageUrl: string }>,
  answeredQuestionIds: Set<string>
) {
  const citations = message.citations?.map((citation) => restoreCitation(citation, workspaceFiles));
  // Task 19: a question without a completed answer says why (failed / stopped / interrupted / still
  // generating elsewhere). A stopped question carries its verified partial text — marked as incomplete,
  // never as an answer. Answered and pre-Task-19 questions are serialized exactly as before.
  const state = message.role === "user" ? presentedGenerationState(message, answeredQuestionIds.has(message._id.toString())) : null;

  return {
    id: message._id.toString(),
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    ...(citations && citations.length > 0 ? { citations } : {}),
    ...(state
      ? {
          generation: {
            state,
            ...(state === "failed" ? { error: message.generationError ?? null } : {}),
            ...(state === "stopped" && message.partialAnswer ? { partialAnswer: message.partialAnswer } : {}),
          },
        }
      : {}),
  };
}

/**
 * GET /api/conversations/[id]/messages?workspaceId=... — MVP: persistent
 * chat history, Step 4.
 *
 * Same authorization chain as `POST /api/chat` (`app/api/chat/route.ts`):
 * `workspaceId` arrives as a query parameter (this route's URL only
 * carries `conversationId`, matching the sibling `GET/PATCH
 * /api/conversations/[id]/scope`'s two-part authorization need), and
 * `assertConversationOwnership` is reused exactly, not reimplemented —
 * a nonexistent conversation, one belonging to a different workspace, and
 * one belonging to a different user's workspace are all rejected with
 * the same indistinguishable 404, for the same reason documented on
 * `assertConversationOwnership` itself.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { id: conversationId } = await params;
  const workspaceId = new URL(request.url).searchParams.get("workspaceId") ?? "";

  await connectToDatabase();

  try {
    await assertConversationOwnership(conversationId, workspaceId, session.user.id);
  } catch (error) {
    if (error instanceof OwnershipError) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    throw error;
  }

  const messages = (await MessageModel.find({ conversationId }).sort({
    createdAt: 1,
  })) as HydratedDocument<MessageDoc>[];

  // One query for every file in the workspace, reused across all messages
  // — matching `app/api/chat/route.ts`'s own "fetch workspace files once"
  // pattern, rather than a per-citation lookup.
  const files = await FileModel.find({ workspaceId });
  const workspaceFiles = new Map(
    files.map((file) => [file._id.toString(), { originalName: file.originalName, storageUrl: file.storageUrl }])
  );
  // Task 19: questions that have their stored answer (assistant messages point back with `replyTo`).
  const answeredQuestionIds = new Set(
    messages.flatMap((message) => (message.role === "assistant" && message.replyTo ? [message.replyTo.toString()] : []))
  );

  return NextResponse.json({
    conversationId,
    messages: messages.map((message) => serializeMessage(message, workspaceFiles, answeredQuestionIds)),
  });
}
