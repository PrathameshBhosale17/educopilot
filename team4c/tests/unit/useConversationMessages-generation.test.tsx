import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { useConversationMessages } from "@/hooks/useConversationMessages";

/** Task 19 — restored history carries a stored question's outcome as a `data-generation` part. */

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => vi.unstubAllGlobals());

describe("useConversationMessages — Task 19 generation state", () => {
  it("adds a data-generation part to unanswered questions only; answered messages are unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      conversationId: "c1",
      messages: [
        { id: "q1", role: "user", content: "Answered?", createdAt: "2026-01-01T00:00:00Z" },
        { id: "a1", role: "assistant", content: "Yes.", createdAt: "2026-01-01T00:00:01Z" },
        { id: "q2", role: "user", content: "Stopped?", createdAt: "2026-01-01T00:00:02Z", generation: { state: "stopped", partialAnswer: "Half" } },
      ],
    }), { status: 200 })));
    const { result } = renderHook(() => useConversationMessages("w1", "c1"), { wrapper });
    await waitFor(() => expect(result.current.initialMessages).toBeDefined());
    const [q1, a1, q2] = result.current.initialMessages!;
    expect(q1.parts).toEqual([{ type: "text", text: "Answered?" }]);
    expect(a1.parts).toEqual([{ type: "text", text: "Yes." }]);
    expect(q2.parts).toEqual([
      { type: "text", text: "Stopped?" },
      { type: "data-generation", data: { state: "stopped", partialAnswer: "Half" } },
    ]);
  });
});
