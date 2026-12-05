// @vitest-environment node
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

/**
 * Stage 2 — dedicated tests for `realTeamB.queryStream()`'s NDJSON
 * parsing (services/teamB/client.ts), a genuinely untested path before
 * this file (confirmed: no prior test file exercised it at all). Part of
 * Stage 2's investigation into the reported AI Tutor blank-response
 * issue — Step 3's own hypothesis list explicitly calls out "Incorrect
 * SSE or streaming event parsing" and "Malformed or missing text-delta
 * events" as candidates; this file rules them in or out for the REAL
 * client's own line-buffering/JSON-parsing logic specifically (Team4C's
 * route-level forwarding is already covered by
 * tests/unit/chat-api.test.ts's "Stage 9B" suite against a fake
 * `queryStream`).
 *
 * Drives a REAL `ReadableStream` (chunked exactly as specified, not one
 * chunk per line) through the REAL client, never a mock of the parsing
 * logic itself.
 */

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]));
      index += 1;
    },
  });
}

async function setupSigningEnv() {
  process.env.TEAM_B_API_URL = "https://team-b.example.test";
  const { generateKeyPair, exportPKCS8 } = await import("jose");
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  process.env.SERVICE_JWT_PRIVATE_KEY = await exportPKCS8(privateKey);
  process.env.SERVICE_JWT_KID = "k1";
  process.env.SERVICE_JWT_ISSUER = "https://educopilot.internal";
}

const baseRequest = {
  query: "hi",
  session_id: null,
  retrieval_config: null,
  sub: "u1",
  workspace_id: "w1",
};

describe("realTeamB.queryStream() — NDJSON parsing robustness", () => {
  const originalFetch = global.fetch;

  beforeEach(async () => {
    await setupSigningEnv();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("parses multiple real NDJSON events delivered across arbitrary chunk boundaries", async () => {
    const { realTeamB } = await import("@/services/teamB/client");

    // Deliberately split mid-line (not one chunk per line) -- proves the
    // client buffers a partial line across chunks rather than assuming
    // each chunk boundary aligns with a line boundary.
    const line1 = '{"type":"delta","text":"Hello "}\n';
    const line2 = '{"type":"delta","text":"world."}\n';
    const line3 = '{"type":"done","answer":"Hello world.","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}\n';
    const fullBody = line1 + line2 + line3;
    const chunks = [fullBody.slice(0, 20), fullBody.slice(20, 55), fullBody.slice(55)];

    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks(chunks) } as unknown as Response;
    }) as typeof fetch;

    try {
      const events = [];
      for await (const event of realTeamB.queryStream!(baseRequest)) {
        events.push(event);
      }
      expect(events).toEqual([
        { type: "delta", text: "Hello " },
        { type: "delta", text: "world." },
        { type: "done", answer: "Hello world.", session_id: "s1", source_attributions: [], retrieval_metadata: {} },
      ]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("propagates a malformed JSON line as a real, visible error rather than silently dropping it", async () => {
    const { realTeamB } = await import("@/services/teamB/client");

    const chunks = ['{"type":"delta","text":"partial"}\n', "not valid json at all\n"];
    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks(chunks) } as unknown as Response;
    }) as typeof fetch;

    try {
      const iterator = realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.value).toEqual({ type: "delta", text: "partial" });

      await expect(iterator.next()).rejects.toThrow();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("a non-ok HTTP response throws TeamBQueryError before any event is ever yielded", async () => {
    const { realTeamB, TeamBQueryError } = await import("@/services/teamB/client");

    global.fetch = (async () => {
      return { ok: false, status: 503, body: null } as unknown as Response;
    }) as typeof fetch;

    try {
      const iterator = realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]();
      await expect(iterator.next()).rejects.toBeInstanceOf(TeamBQueryError);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("an empty stream body (zero lines) completes with zero events, not an error", async () => {
    const { realTeamB } = await import("@/services/teamB/client");

    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks([]) } as unknown as Response;
    }) as typeof fetch;

    try {
      const events = [];
      for await (const event of realTeamB.queryStream!(baseRequest)) {
        events.push(event);
      }
      expect(events).toEqual([]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("a trailing line with no final newline is still parsed (not silently dropped)", async () => {
    const { realTeamB } = await import("@/services/teamB/client");

    // No trailing "\n" after the done event -- the real Team4B server
    // always terminates NDJSON lines, but the client must not depend on
    // that for the LAST line specifically.
    const chunks = ['{"type":"delta","text":"hi"}\n', '{"type":"done","answer":"hi","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}'];
    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks(chunks) } as unknown as Response;
    }) as typeof fetch;

    try {
      const events = [];
      for await (const event of realTeamB.queryStream!(baseRequest)) {
        events.push(event);
      }
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ type: "done", answer: "hi" });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("an event of an unknown future type is skipped, not treated as an error", async () => {
    const { realTeamB } = await import("@/services/teamB/client");

    const chunks = [
      '{"type":"delta","text":"a"}\n',
      '{"type":"progress","stage":"verifying"}\n',
      '{"type":"done","answer":"a","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}\n',
    ];
    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks(chunks) } as unknown as Response;
    }) as typeof fetch;

    try {
      const events = [];
      for await (const event of realTeamB.queryStream!(baseRequest)) {
        events.push(event);
      }
      expect(events.map((event) => event.type)).toEqual(["delta", "done"]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it.each([
    ["a delta without text", '{"type":"delta"}'],
    ["a delta with non-string text", '{"type":"delta","text":42}'],
    ["a done without answer", '{"type":"done","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}'],
    ["a done without session_id", '{"type":"done","answer":"a","source_attributions":[],"retrieval_metadata":{}}'],
    ["a done whose source_attributions is not an array", '{"type":"done","answer":"a","session_id":"s1","source_attributions":{},"retrieval_metadata":{}}'],
    ["a done with a non-object attribution", '{"type":"done","answer":"a","session_id":"s1","source_attributions":[null],"retrieval_metadata":{}}'],
    ["a done without retrieval_metadata", '{"type":"done","answer":"a","session_id":"s1","source_attributions":[]}'],
    ["an error without detail", '{"type":"error"}'],
    ["an event without a type", '{"text":"a"}'],
    ["a non-object JSON value", '["delta"]'],
  ])("rejects %s with TeamBStreamProtocolError instead of yielding it", async (_label, line) => {
    const { realTeamB } = await import("@/services/teamB/client");
    const { TeamBStreamProtocolError } = await import("@/services/teamB/streamEvents");

    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks([`${line}\n`]) } as unknown as Response;
    }) as typeof fetch;

    try {
      const iterator = realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]();
      await expect(iterator.next()).rejects.toBeInstanceOf(TeamBStreamProtocolError);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("blank lines between real events are skipped, not treated as malformed", async () => {
    const { realTeamB } = await import("@/services/teamB/client");

    const chunks = ['{"type":"delta","text":"a"}\n', "\n", "\n", '{"type":"done","answer":"a","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}\n'];
    global.fetch = (async () => {
      return { ok: true, status: 200, body: streamFromChunks(chunks) } as unknown as Response;
    }) as typeof fetch;

    try {
      const events = [];
      for await (const event of realTeamB.queryStream!(baseRequest)) {
        events.push(event);
      }
      expect(events).toHaveLength(2);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("realTeamB.queryStream() — Step 3 draft events and feature flag", () => {
  const originalFetch = global.fetch;
  const doneLine = '{"type":"done","answer":"Final.","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}\n';

  beforeEach(async () => {
    await setupSigningEnv();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  async function requestedUrl(): Promise<string> {
    const { realTeamB } = await import("@/services/teamB/client");
    let url = "";
    global.fetch = (async (input: unknown) => {
      url = String(input);
      return { ok: true, status: 200, body: streamFromChunks([doneLine]) } as unknown as Response;
    }) as typeof fetch;
    for await (const event of realTeamB.queryStream!(baseRequest)) {
      void event;
    }
    return url;
  }

  it("parses a draft event (split across chunks) and yields it typed, in order", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const body = '{"type":"draft","text":"Provisional [1] text"}\n{"type":"delta","text":"Final."}\n' + doneLine;
    global.fetch = (async () =>
      ({ ok: true, status: 200, body: streamFromChunks([body.slice(0, 13), body.slice(13)]) }) as unknown as Response) as typeof fetch;

    const events = [];
    for await (const event of realTeamB.queryStream!(baseRequest)) {
      events.push(event);
    }

    expect(events.map((event) => event.type)).toEqual(["draft", "delta", "done"]);
    expect(events[0]).toEqual({ type: "draft", text: "Provisional [1] text" });
  });

  it("rejects a malformed draft event (no string text) with TeamBStreamProtocolError", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const { TeamBStreamProtocolError } = await import("@/services/teamB/streamEvents");
    global.fetch = (async () =>
      ({ ok: true, status: 200, body: streamFromChunks(['{"type":"draft","text":null}\n']) }) as unknown as Response) as typeof fetch;

    await expect(realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
      TeamBStreamProtocolError
    );
  });

  it("does NOT request drafts when TEAM_B_STREAM_DRAFTS is unset (disabled by default)", async () => {
    vi.stubEnv("TEAM_B_STREAM_DRAFTS", "");
    expect(await requestedUrl()).toBe("https://team-b.example.test/api/v1/query/stream");
  });

  it("does NOT request drafts for any value other than exactly \"true\"", async () => {
    vi.stubEnv("TEAM_B_STREAM_DRAFTS", "1");
    expect(await requestedUrl()).toBe("https://team-b.example.test/api/v1/query/stream");
  });

  it("requests drafts with ?draft=1 only when TEAM_B_STREAM_DRAFTS=true", async () => {
    vi.stubEnv("TEAM_B_STREAM_DRAFTS", "true");
    expect(await requestedUrl()).toBe("https://team-b.example.test/api/v1/query/stream?draft=1");
  });
});

/**
 * Step 2 (streaming UX) — cancellation. `abortableBody()` behaves like a
 * real fetch body: it delivers its chunks, then waits; aborting `signal`
 * errors the stream with an `AbortError`, exactly as undici does for an
 * aborted fetch. `cancelSpy` records a cancel of the underlying source.
 */
function abortableBody(chunks: string[], signal?: AbortSignal) {
  const encoder = new TextEncoder();
  const cancelSpy = vi.fn();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
        return;
      }
      return new Promise<void>((resolve) => {
        const fail = () => {
          controller.error(new DOMException("The operation was aborted.", "AbortError"));
          resolve();
        };
        if (signal?.aborted) {
          fail();
        } else {
          signal?.addEventListener("abort", fail, { once: true });
        }
      });
    },
    cancel: cancelSpy,
  });
  return { body, cancelSpy };
}

describe("realTeamB.queryStream() — cancellation", () => {
  const originalFetch = global.fetch;

  beforeEach(async () => {
    await setupSigningEnv();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("passes the request's AbortSignal to fetch() and never serializes it into the body", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const controller = new AbortController();
    let init: RequestInit | undefined;

    global.fetch = (async (_url: unknown, requestInit?: RequestInit) => {
      init = requestInit;
      return {
        ok: true,
        status: 200,
        body: streamFromChunks([
          '{"type":"done","answer":"a","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}\n',
        ]),
      } as unknown as Response;
    }) as typeof fetch;

    for await (const event of realTeamB.queryStream!({ ...baseRequest, signal: controller.signal })) {
      void event;
    }

    expect(init?.signal).toBe(controller.signal);
    expect(JSON.parse(String(init?.body))).toEqual({ query: "hi", session_id: null, retrieval_config: null });
  });

  it("an abort while reading rejects with an AbortError and releases the reader lock", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const { isAbortError } = await import("@/services/teamB/streamEvents");
    const controller = new AbortController();
    const { body } = abortableBody(['{"type":"delta","text":"partial"}\n'], controller.signal);
    global.fetch = (async () => ({ ok: true, status: 200, body }) as unknown as Response) as typeof fetch;

    const iterator = realTeamB.queryStream!({ ...baseRequest, signal: controller.signal })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: "delta", text: "partial" });

    const pending = iterator.next();
    controller.abort();
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason
    );

    expect(isAbortError(error)).toBe(true);
    expect(body.locked).toBe(false);
  });

  it("an aborted fetch (before headers) surfaces as an AbortError, not a TeamBQueryError", async () => {
    const { realTeamB, TeamBQueryError } = await import("@/services/teamB/client");
    const { isAbortError } = await import("@/services/teamB/streamEvents");
    const controller = new AbortController();
    controller.abort();
    global.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      throw new Error("fetch should have seen the aborted signal");
    }) as typeof fetch;

    const error = await realTeamB.queryStream!({ ...baseRequest, signal: controller.signal })
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => null,
        (reason: unknown) => reason
      );

    expect(isAbortError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(TeamBQueryError);
  });

  it("a consumer stopping early (return()) cancels the upstream reader and releases its lock", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const { body, cancelSpy } = abortableBody(['{"type":"delta","text":"one"}\n']);
    global.fetch = (async () => ({ ok: true, status: 200, body }) as unknown as Response) as typeof fetch;

    const iterator = realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: "delta", text: "one" });
    await iterator.return?.(undefined);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("a malformed line cancels the upstream reader and releases its lock", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const { body, cancelSpy } = abortableBody(['{"type":"delta","text":"one"}\n', "not json\n"]);
    global.fetch = (async () => ({ ok: true, status: 200, body }) as unknown as Response) as typeof fetch;

    const iterator = realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]();
    await iterator.next();
    await expect(iterator.next()).rejects.toThrow();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("a fully-read stream releases its lock without cancelling", async () => {
    const { realTeamB } = await import("@/services/teamB/client");
    const cancelSpy = vi.fn();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('{"type":"done","answer":"a","session_id":"s1","source_attributions":[],"retrieval_metadata":{}}\n')
        );
        controller.close();
      },
      cancel: cancelSpy,
    });
    global.fetch = (async () => ({ ok: true, status: 200, body }) as unknown as Response) as typeof fetch;

    const events = [];
    for await (const event of realTeamB.queryStream!(baseRequest)) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });

  it("a non-ok response's unread body is cancelled before TeamBQueryError is thrown", async () => {
    const { realTeamB, TeamBQueryError } = await import("@/services/teamB/client");
    const { body, cancelSpy } = abortableBody([]);
    global.fetch = (async () => ({ ok: false, status: 503, body }) as unknown as Response) as typeof fetch;

    await expect(realTeamB.queryStream!(baseRequest)[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
      TeamBQueryError
    );
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});
