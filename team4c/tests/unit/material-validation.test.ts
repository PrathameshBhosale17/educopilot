import { describe, expect, it } from "vitest";

import {
  validateYoutubeUrl,
  extractYoutubeVideoId,
  validateUploadedFile,
  isMp4File,
  MAX_PDF_SIZE_BYTES,
  MAX_VIDEO_SIZE_BYTES,
} from "@/lib/validation";

describe("validateYoutubeUrl", () => {
  it("accepts a standard youtube.com/watch?v= URL", () => {
    expect(validateYoutubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ").valid).toBe(true);
  });

  it("accepts a youtube.com URL without www", () => {
    expect(validateYoutubeUrl("https://youtube.com/watch?v=dQw4w9WgXcQ").valid).toBe(true);
  });

  it("accepts a youtu.be short URL", () => {
    expect(validateYoutubeUrl("https://youtu.be/dQw4w9WgXcQ").valid).toBe(true);
  });

  it("accepts a youtu.be short URL with a playlist query parameter (regression)", () => {
    // Reproduces the reported bug exactly: a youtu.be link's query string
    // starts with "?", not "&" — the regex's trailing group previously only
    // permitted "&", so this shape was incorrectly rejected.
    expect(
      validateYoutubeUrl(
        "https://youtu.be/kBdIM6hNDAE?list=PLxCzCOWd7aiFAN6I8CuViBuCdJ"
      ).valid
    ).toBe(true);
  });

  it("accepts a youtu.be short URL with a timestamp query parameter", () => {
    expect(validateYoutubeUrl("https://youtu.be/dQw4w9WgXcQ?t=42").valid).toBe(true);
  });

  it("accepts a youtube.com URL with extra query params", () => {
    expect(validateYoutubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s").valid).toBe(
      true
    );
  });

  it("rejects an empty URL", () => {
    const result = validateYoutubeUrl("");
    expect(result.valid).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("rejects an arbitrary non-YouTube URL", () => {
    const result = validateYoutubeUrl("https://example.com/video");
    expect(result.valid).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("rejects a YouTube channel/playlist URL (not a single video)", () => {
    const result = validateYoutubeUrl("https://www.youtube.com/channel/UC1234567890");
    expect(result.valid).toBe(false);
  });

  it("rejects a non-string value", () => {
    expect(validateYoutubeUrl(undefined).valid).toBe(false);
  });

  // Task 4: aligned with the backend's youtube_video_id (app/services/source_fetch.py),
  // which refuses each of these. Previously they passed here and always failed at ingestion.
  it.each([
    ["http (not https)", "http://www.youtube.com/watch?v=dQw4w9WgXcQ"],
    ["http short link", "http://youtu.be/dQw4w9WgXcQ"],
    ["id shorter than 11", "https://www.youtube.com/watch?v=abcdef"],
    ["id longer than 11", "https://www.youtube.com/watch?v=dQw4w9WgXcQXYZ"],
    ["short link id of 8", "https://youtu.be/abcdefgh"],
    ["fragment after the query", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1#x"],
    ["fragment", "https://www.youtube.com/watch?v=dQw4w9WgXcQ#t=30"],
    ["repeated v", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=abcdefghijk"],
    ["explicit port", "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ"],
    ["credentials", "https://user:pw@www.youtube.com/watch?v=dQw4w9WgXcQ"],
    ["short link with extra path", "https://youtu.be/dQw4w9WgXcQ/extra"],
    ["look-alike host", "https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ"],
  ])("rejects a URL the backend refuses: %s", (_label, url) => {
    const result = validateYoutubeUrl(url);
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/https:\/\//);
  });

  it.each([
    "https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?si=AbCdEf123",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2",
    "HTTPS://WWW.YOUTUBE.COM/watch?v=dQw4w9WgXcQ",
    "  https://youtu.be/dQw4w9WgXcQ  ",
  ])("still accepts a documented shape with extra parameters: %s", (url) => {
    expect(validateYoutubeUrl(url).valid).toBe(true);
  });

  it.each([
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
  ])("does not expand the accepted shapes: %s stays rejected", (url) => {
    expect(validateYoutubeUrl(url).valid).toBe(false);
  });
});

describe("validateUploadedFile — PDF", () => {
  it("accepts a valid PDF by MIME type", () => {
    const result = validateUploadedFile(
      { name: "lecture.pdf", type: "application/pdf", size: 1024 },
      "pdf"
    );
    expect(result.valid).toBe(true);
  });

  it("accepts a PDF by extension when MIME type is missing", () => {
    const result = validateUploadedFile({ name: "lecture.pdf", type: "", size: 1024 }, "pdf");
    expect(result.valid).toBe(true);
  });

  it("rejects a non-PDF file for the pdf slot", () => {
    const result = validateUploadedFile(
      { name: "notes.docx", type: "application/msword", size: 1024 },
      "pdf"
    );
    expect(result).toEqual({ valid: false, error: "Only PDF files are accepted." });
  });

  it("rejects a PDF larger than the size cap", () => {
    const result = validateUploadedFile(
      { name: "huge.pdf", type: "application/pdf", size: MAX_PDF_SIZE_BYTES + 1 },
      "pdf"
    );
    expect(result.valid).toBe(false);
  });
});

describe("validateUploadedFile — MP4 video", () => {
  it("accepts an MP4 for the video slot", () => {
    const result = validateUploadedFile({ name: "lecture12.mp4", type: "video/mp4", size: 1024 }, "video");
    expect(result).toEqual({ valid: true });
  });

  it("accepts an MP4 by extension when the MIME type is missing", () => {
    expect(validateUploadedFile({ name: "LECTURE.MP4", type: "", size: 1024 }, "video")).toEqual({ valid: true });
  });

  it("accepts an MP4 of exactly the size cap and rejects one byte more", () => {
    const at = { name: "big.mp4", type: "video/mp4", size: MAX_VIDEO_SIZE_BYTES };
    expect(validateUploadedFile(at, "video").valid).toBe(true);
    expect(validateUploadedFile({ ...at, size: MAX_VIDEO_SIZE_BYTES + 1 }, "video")).toEqual({
      valid: false,
      error: "Video must be 500MB or smaller.",
    });
  });

  it("rejects any other video format sent as a video", () => {
    const result = validateUploadedFile({ name: "lecture12.mov", type: "video/quicktime", size: 1024 }, "video");
    expect(result).toEqual({ valid: false, error: "Only MP4 videos are accepted." });
  });

  it("rejects an MP4 sent as a PDF (the material type must match the file)", () => {
    const result = validateUploadedFile({ name: "lecture12.mp4", type: "video/mp4", size: 1024 }, "pdf");
    expect(result).toEqual({ valid: false, error: "Only PDF files are accepted." });
  });

  it("rejects a missing file", () => {
    expect(validateUploadedFile(null, "video").valid).toBe(false);
    expect(validateUploadedFile(undefined, "pdf").valid).toBe(false);
  });
});

describe("isMp4File", () => {
  it("detects MP4 by MIME type or extension, and nothing else", () => {
    expect(isMp4File({ name: "a.mp4", type: "video/mp4", size: 1 })).toBe(true);
    expect(isMp4File({ name: "a.MP4", type: "", size: 1 })).toBe(true);
    expect(isMp4File({ name: "a.pdf", type: "application/pdf", size: 1 })).toBe(false);
    expect(isMp4File(null)).toBe(false);
  });
});

describe("extractYoutubeVideoId (Task 13 — canonical YouTube identity)", () => {
  const ID = "dQw4w9WgXcQ";

  it("maps every accepted URL form of one video to the same 11-character id", () => {
    for (const url of [
      `https://www.youtube.com/watch?v=${ID}`,
      `https://youtube.com/watch?v=${ID}`,
      `https://youtu.be/${ID}`,
      `https://www.youtube.com/watch?v=${ID}&t=30s`,
      `https://www.youtube.com/watch?feature=share&v=${ID}`,
      `https://youtu.be/${ID}?si=abc&t=4`,
      `  https://youtu.be/${ID}  `,
    ]) {
      expect(extractYoutubeVideoId(url)).toBe(ID);
    }
  });

  it("keeps the id's case (ids are case-sensitive) and different ids distinct", () => {
    expect(extractYoutubeVideoId("https://youtu.be/ABCDEFGHIJK")).toBe("ABCDEFGHIJK");
    expect(extractYoutubeVideoId("https://youtu.be/abcdefghijk")).toBe("abcdefghijk");
  });

  it("returns null for exactly the inputs validateYoutubeUrl refuses", () => {
    for (const bad of [
      undefined, null, 42, "", "   ", ID, `http://youtu.be/${ID}`, "https://youtu.be/short", `https://youtu.be/${ID}X`,
      `https://www.youtube.com/watch?v=${ID}&v=AAAAAAAAAAA`, `https://youtu.be/${ID}#t=1`, "https://www.youtube.com/watch",
      `https://youtube.com.evil.example/watch?v=${ID}`, `https://youtu.be:8443/${ID}`,
    ]) {
      expect(extractYoutubeVideoId(bad)).toBeNull();
      expect(validateYoutubeUrl(bad).valid).toBe(false);
    }
  });
});
