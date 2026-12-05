import { isNetworkError } from "@/components/chat/OfflineQueue";

/**
 * Network-error vs server-error messaging, shared by chat and uploads so
 * the app never blames the user's internet for a server failure (HTTP
 * 500/502/503 mean the network worked), or vice versa.
 *
 * Classification reuses the existing `isNetworkError` (components/chat/
 * OfflineQueue.ts) — the same rule that already decides whether a chat
 * message goes to the OfflineQueue.
 */

export const NETWORK_ERROR_MESSAGE = "Network error. Please check your connection and try again.";
export const SERVER_ERROR_MESSAGE = "Something went wrong on the server. Please try again.";

export function isServerErrorStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

/**
 * Human-readable text for the chat's inline error (useChat's `error`).
 *
 * The installed AI SDK turns a non-2xx /api/chat response into
 * `new Error(await response.text())`, so the message can be this app's own
 * JSON body (`{"error":"…"}`) or an HTML error page. Plain-text messages
 * are shown unchanged, exactly as before.
 */
export function formatChatErrorMessage(error: unknown): string {
  if (isNetworkError(error)) {
    return NETWORK_ERROR_MESSAGE;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  if (!message) {
    return SERVER_ERROR_MESSAGE;
  }
  if (message.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(message);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "error" in parsed &&
        typeof (parsed as { error: unknown }).error === "string"
      ) {
        return (parsed as { error: string }).error;
      }
    } catch {
      // Not JSON after all — fall through to the raw message.
    }
    return SERVER_ERROR_MESSAGE;
  }
  if (message.startsWith("<")) {
    // An HTML error page (e.g. an unhandled 500) — never render raw markup.
    return SERVER_ERROR_MESSAGE;
  }
  return message;
}
