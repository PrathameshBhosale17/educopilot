/**
 * Task 20 (PCA-19) — what the browser sends to POST /api/chat.
 *
 * The AI SDK's default request body carries the ENTIRE conversation on every question, but the route
 * reads only the last user message (app/api/chat/route.ts: `lastUserMessage`; the server keeps history
 * in MongoDB and the RAG service keeps its own session). So only that message is sent: requests no
 * longer grow with the conversation. Its id is kept, which is what Task 19 retry/replay relies on.
 */
export function messagesForChatRequest<T extends { role: string }>(messages: readonly T[]): T[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "user") return [messages[index]];
  }
  return [...messages]; // no user message at all: send as is (the route rejects it like before)
}
