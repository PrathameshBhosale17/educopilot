import { describe, expect, it } from "vitest";

import {
  NETWORK_ERROR_MESSAGE,
  SERVER_ERROR_MESSAGE,
  formatChatErrorMessage,
  isServerErrorStatus,
} from "@/lib/networkErrors";

describe("network error vs server error messaging", () => {
  it("a fetch-level TypeError is a network error", () => {
    expect(formatChatErrorMessage(new TypeError("Failed to fetch"))).toBe(NETWORK_ERROR_MESSAGE);
  });

  it("14. an HTTP 500/502 is a server error, never blamed on the user's network", () => {
    expect(isServerErrorStatus(500)).toBe(true);
    expect(isServerErrorStatus(503)).toBe(true);
    expect(isServerErrorStatus(404)).toBe(false);
    expect(formatChatErrorMessage(new Error("<!DOCTYPE html><html>Internal Server Error</html>"))).toBe(
      SERVER_ERROR_MESSAGE
    );
    expect(formatChatErrorMessage(new Error(""))).toBe(SERVER_ERROR_MESSAGE);
  });

  it("unwraps the chat API's own JSON {error} body instead of printing raw JSON", () => {
    expect(
      formatChatErrorMessage(new Error(JSON.stringify({ error: "The query service is temporarily unavailable." })))
    ).toBe("The query service is temporarily unavailable.");
    expect(formatChatErrorMessage(new Error('{"unexpected":true}'))).toBe(SERVER_ERROR_MESSAGE);
  });

  it("leaves plain-text messages exactly as before", () => {
    expect(formatChatErrorMessage(new Error("Stream disconnected."))).toBe("Stream disconnected.");
  });
});
