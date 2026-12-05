import type { TeamBStreamEvent } from "@/types/teamB";

/**
 * Validation for Team B's NDJSON streaming events (`POST /api/v1/query/stream`).
 *
 * Known event types (`delta`, `done`, `error`) are checked field by field: a
 * known event with a missing or wrongly-typed required field throws
 * `TeamBStreamProtocolError`, exactly like a line that is not JSON at all.
 * An event with any OTHER string `type` is reported as unknown so callers can
 * skip it — a newer backend may add event types this client does not
 * understand yet, and those must not end an otherwise healthy stream.
 */

/**
 * Step 3 feature flag — draft streaming is DISABLED unless the server
 * environment sets `TEAM_B_STREAM_DRAFTS` to exactly "true". Read fresh on
 * every call (like USE_MOCK_TEAM_B in services/teamB/index.ts). When
 * disabled, drafts are neither requested from the backend nor forwarded to
 * the browser, even if a backend sends them anyway.
 */
export function isDraftStreamingEnabled(): boolean {
  return process.env.TEAM_B_STREAM_DRAFTS === "true";
}

/** Query string the client adds to `/api/v1/query/stream` only when drafts are enabled. */
export const TEAM_B_DRAFT_QUERY = "draft=1";

/** Generic, user-safe text; the specific reason is kept on `reason` for server logs only. */
export const TEAM_B_STREAM_PROTOCOL_MESSAGE = "The query service returned an invalid response.";

export class TeamBStreamProtocolError extends Error {
  constructor(public readonly reason: string) {
    super(TEAM_B_STREAM_PROTOCOL_MESSAGE);
    this.name = "TeamBStreamProtocolError";
  }
}

export type ClassifiedTeamBStreamEvent =
  | { known: true; event: TeamBStreamEvent }
  | { known: false; type: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function classifyTeamBStreamEvent(value: unknown): ClassifiedTeamBStreamEvent {
  if (!isPlainObject(value) || typeof value.type !== "string") {
    throw new TeamBStreamProtocolError("event is not an object with a string type");
  }

  switch (value.type) {
    case "delta":
      if (typeof value.text !== "string") {
        throw new TeamBStreamProtocolError("delta event without string text");
      }
      return { known: true, event: value as unknown as TeamBStreamEvent };
    case "done":
      if (typeof value.answer !== "string") {
        throw new TeamBStreamProtocolError("done event without string answer");
      }
      if (typeof value.session_id !== "string") {
        throw new TeamBStreamProtocolError("done event without string session_id");
      }
      if (!Array.isArray(value.source_attributions) || !value.source_attributions.every(isPlainObject)) {
        throw new TeamBStreamProtocolError("done event without a source_attributions array of objects");
      }
      if (!isPlainObject(value.retrieval_metadata)) {
        throw new TeamBStreamProtocolError("done event without retrieval_metadata object");
      }
      return { known: true, event: value as unknown as TeamBStreamEvent };
    case "error":
      if (typeof value.detail !== "string") {
        throw new TeamBStreamProtocolError("error event without string detail");
      }
      return { known: true, event: value as unknown as TeamBStreamEvent };
    case "draft":
      if (typeof value.text !== "string") {
        throw new TeamBStreamProtocolError("draft event without string text");
      }
      return { known: true, event: value as unknown as TeamBStreamEvent };
    default:
      return { known: false, type: value.type };
  }
}

/** Parses and classifies one NDJSON line. Malformed JSON throws `TeamBStreamProtocolError`. */
export function parseTeamBStreamLine(line: string): ClassifiedTeamBStreamEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new TeamBStreamProtocolError("line is not valid JSON");
  }
  return classifyTeamBStreamEvent(value);
}

/** True for a fetch/stream cancellation (`AbortError`), as opposed to an upstream failure. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "AbortError"
  );
}
