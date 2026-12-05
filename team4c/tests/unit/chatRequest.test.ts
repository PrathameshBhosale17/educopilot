import { describe, expect, it } from "vitest";

import { messagesForChatRequest } from "@/lib/chatRequest";

/** Task 20 (PCA-19) — only the last user message is sent to POST /api/chat. */

const user = (id: string, text: string) => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, text: string) => ({ id, role: "assistant", parts: [{ type: "text", text }] });

describe("messagesForChatRequest", () => {
  it("sends only the last user message of a long conversation, with its id intact (Task 19 retry/replay key)", () => {
    const history = [user("u1", "first"), assistant("a1", "one"), user("u2", "second"), assistant("a2", "two"), user("u3", "third")];
    expect(messagesForChatRequest(history)).toEqual([user("u3", "third")]);
  });

  it("a regenerate request whose list ends with the assistant still sends the last USER message", () => {
    expect(messagesForChatRequest([user("u1", "q"), assistant("a1", "partial")])).toEqual([user("u1", "q")]);
  });

  it("keeps any extra parts of that message (e.g. a restored data-generation part)", () => {
    const restored = { id: "db-id", role: "user", parts: [{ type: "text", text: "q" }, { type: "data-generation", data: { state: "failed" } }] };
    expect(messagesForChatRequest([restored])).toEqual([restored]);
  });

  it("without any user message, the list is sent unchanged (the route then rejects it as before)", () => {
    const onlyAssistant = [assistant("a1", "x")];
    expect(messagesForChatRequest(onlyAssistant)).toEqual(onlyAssistant);
    expect(messagesForChatRequest([])).toEqual([]);
  });
});
