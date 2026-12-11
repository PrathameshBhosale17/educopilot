import { describe, expect, it } from "vitest";

import { describeIngestionFailure } from "@/lib/ingestion";
import { TeamASubmitError } from "@/services/teamA/client";

/**
 * Stage 9 — `describeIngestionFailure()` in isolation: the pure mapping
 * from a thrown ingestion error to a fixed, safe, user-facing message.
 * No route, no mocked FileModel/TeamA service — just the function.
 */
describe("describeIngestionFailure", () => {
  it("maps 409 (DocumentAlreadyLockedError) to a clear, actionable message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(409))).toBe(
      "This file is already being processed. Please wait a moment, then refresh and try again."
    );
  });

  it("maps 404 (ABORTED_MISSING_FILE) to a clear, actionable message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(404))).toBe(
      "We couldn't find your uploaded file to process it. Please try uploading it again."
    );
  });

  it("maps 422 (untrusted/invalid file_url) to a clear, actionable message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(422))).toBe(
      "We couldn't read the text in this file. It may be password-protected, damaged, or a scan that is too unclear to read. Please try another copy of the file."
    );
  });

  it("maps 401 and 403 (rejected internal service JWT) to the same clear message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(401))).toBe(
      "We couldn't authorize this upload right now. Please try again shortly."
    );
    expect(describeIngestionFailure(new TeamASubmitError(403))).toBe(
      "We couldn't authorize this upload right now. Please try again shortly."
    );
  });

  it("maps 502 (source file/video could not be retrieved) to a clear, actionable message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(502))).toBe(
      "We couldn't retrieve or process your file right now. Please try again in a few minutes."
    );
  });

  it("falls back to one generic message for an unrecognized status code", () => {
    expect(describeIngestionFailure(new TeamASubmitError(500))).toBe(
      "Something went wrong while processing your file. Please try again."
    );
  });

  it("falls back to the same generic message for a non-TeamASubmitError exception (e.g. a network failure)", () => {
    expect(describeIngestionFailure(new Error("fetch failed: ECONNREFUSED at 10.0.4.12:8080"))).toBe(
      "Something went wrong while processing your file. Please try again."
    );
  });

  it("falls back to the same generic message for a completely non-Error thrown value", () => {
    expect(describeIngestionFailure("a raw string throw")).toBe(
      "Something went wrong while processing your file. Please try again."
    );
    expect(describeIngestionFailure(undefined)).toBe(
      "Something went wrong while processing your file. Please try again."
    );
  });

  it("never includes the raw status number, a stack trace, or the original error message in any mapped message", () => {
    const sensitiveError = new Error("Connection refused to internal host 10.0.4.12:8080 (secret-service)");
    const message = describeIngestionFailure(sensitiveError);

    expect(message).not.toContain("10.0.4.12");
    expect(message).not.toContain("secret-service");
    expect(message).not.toContain("ECONNREFUSED");
  });
});

/**
 * Task 4 (YouTube verification): YouTube links get their own fixed messages
 * (the file-upload wording was shown for a deleted / caption-less video).
 * PDF messages are unchanged.
 */
describe("describeIngestionFailure for youtube_url materials", () => {
  it("maps 422 (no_text: unavailable, private or caption-less video) to a YouTube-specific message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(422), "youtube_url")).toBe(
      "This YouTube video could not be processed. It may be private, unavailable, or have no captions. Please check the link or try another video."
    );
  });

  it("maps 502 (fetch_failed: YouTube unreachable or blocked) to a YouTube-specific message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(502), "youtube_url")).toBe(
      "YouTube isn't sharing this video's captions right now. Please try again in a few minutes, or upload the lecture as an MP4 file instead."
    );
  });

  it("maps 413 (too_long) to a YouTube-specific message", () => {
    expect(describeIngestionFailure(new TeamASubmitError(413), "youtube_url")).toBe(
      "This video is too long to process. Please try a shorter video (videos without usable English captions can be up to 1 hour long)."
    );
  });

  it("uses a YouTube-worded generic fallback for unknown statuses and non-HTTP errors, without leaking details", () => {
    const generic = "Something went wrong while processing this YouTube video. Please try again.";
    expect(describeIngestionFailure(new TeamASubmitError(503), "youtube_url")).toBe(generic);
    expect(describeIngestionFailure(new Error("ECONNREFUSED 10.0.4.12:8080 secret"), "youtube_url")).toBe(generic);
    expect(describeIngestionFailure(undefined, "youtube_url")).toBe(generic);
  });

  it("leaves PDF messages unchanged when the material type is given", () => {
    expect(describeIngestionFailure(new TeamASubmitError(422), "pdf")).toBe(
      "We couldn't read the text in this file. It may be password-protected, damaged, or a scan that is too unclear to read. Please try another copy of the file."
    );
    expect(describeIngestionFailure(new TeamASubmitError(502), "pdf")).toBe(
      "We couldn't retrieve or process your file right now. Please try again in a few minutes."
    );
  });
});

describe("describeIngestionFailure for youtube_url — statuses that are not YouTube-specific", () => {
  it("keeps the existing wording for 409, 404, 401 and 403", () => {
    for (const status of [409, 404, 401, 403]) {
      expect(describeIngestionFailure(new TeamASubmitError(status), "youtube_url")).toBe(
        describeIngestionFailure(new TeamASubmitError(status))
      );
    }
  });
});
