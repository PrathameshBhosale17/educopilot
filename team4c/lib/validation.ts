const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LENGTH = 8;

/** Task 2 (b): sign-up maximum lengths. Too-long input is rejected with a field error, never truncated. */
export const MAX_NAME_LENGTH = 100; // characters, after trimming
export const MAX_EMAIL_LENGTH = 254; // characters, after trimming (the practical limit for an address)
/**
 * bcrypt only uses the first 72 BYTES of a password and silently ignores the
 * rest, so anything longer is refused rather than accepted and cut short.
 * Measured in UTF-8 bytes: an accented letter or an emoji takes 2-4 bytes.
 */
export const MAX_PASSWORD_BYTES = 72;

function characterCount(value: string): number {
  return Array.from(value).length; // code points, so an emoji counts once
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export interface SignupInput {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: Partial<Record<keyof SignupInput, string>>;
}

/**
 * Pure validation logic for the signup form, deliberately separated from
 * the API route so it can be unit tested without a database connection or
 * bcrypt (per the Phase 4 testing requirements — "signup validation" is
 * listed as its own test target, distinct from "duplicate email handling",
 * which does need the database).
 */
export function validateSignupInput(input: Partial<SignupInput>): ValidationResult {
  const errors: ValidationResult["errors"] = {};

  // Task 8 (verified live): a JSON body with a non-string field (e.g. `"email": {"$ne": null}`) made
  // `.trim()` throw and the sign-up API answer 500. Anything that is not a string counts as missing.
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const name = text(input.name).trim();
  const email = text(input.email).trim();
  const password = text(input.password);
  const confirmPassword = text(input.confirmPassword);

  if (!name) {
    errors.name = "Name is required.";
  } else if (characterCount(name) > MAX_NAME_LENGTH) {
    errors.name = `Name must be ${MAX_NAME_LENGTH} characters or fewer.`;
  }

  if (!email) {
    errors.email = "Email is required.";
  } else if (characterCount(email) > MAX_EMAIL_LENGTH) {
    errors.email = `Email must be ${MAX_EMAIL_LENGTH} characters or fewer.`;
  } else if (!EMAIL_REGEX.test(email)) {
    errors.email = "Enter a valid email address.";
  }

  if (!password) {
    errors.password = "Password is required.";
  } else if (utf8ByteLength(password) > MAX_PASSWORD_BYTES) {
    errors.password = `Password is too long. Use at most ${MAX_PASSWORD_BYTES} characters (fewer if it includes accented letters or emoji).`;
  } else if (password.length < MIN_PASSWORD_LENGTH) {
    errors.password = `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }

  if (!confirmPassword) {
    errors.confirmPassword = "Please confirm your password.";
  } else if (password && confirmPassword !== password) {
    errors.confirmPassword = "Passwords do not match.";
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

export const MAX_WORKSPACE_NAME_LENGTH = 60;

export interface WorkspaceNameValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Pure validation for workspace names, deliberately separated from the API
 * route (same reasoning as validateSignupInput above) so it's independently
 * unit-testable without a database connection.
 */
export function validateWorkspaceName(name: unknown): WorkspaceNameValidationResult {
  if (typeof name !== "string") {
    return { valid: false, error: "Workspace name is required." };
  }

  const trimmed = name.trim();

  if (!trimmed) {
    return { valid: false, error: "Workspace name is required." };
  }

  if (trimmed.length > MAX_WORKSPACE_NAME_LENGTH) {
    return {
      valid: false,
      error: `Workspace name must be ${MAX_WORKSPACE_NAME_LENGTH} characters or fewer.`,
    };
  }

  return { valid: true };
}

export interface SimpleValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Matches the two common YouTube URL forms named in the Phase 6 spec:
 *   https://www.youtube.com/watch?v=VIDEO_ID  (also without "www.")
 *   https://youtu.be/VIDEO_ID
 * Deliberately does NOT accept arbitrary URLs, YouTube playlist/channel
 * URLs, or bare video IDs — only a URL that is recognizably one of these
 * two shapes, so nothing that isn't actually a playable single video slips
 * through as "youtube_url" material.
 */
/*
 * Task 4 (YouTube verification): the previous pattern also accepted
 * `http://`, ids of any length >= 6, a `#fragment` after the query and a
 * repeated `v=`. The integrated backend (app/services/source_fetch.py
 * `youtube_video_id`) refuses all of those, so such a link was saved and
 * then always failed. These checks mirror the backend for the two
 * documented shapes only; no new URL shape is accepted.
 */
const YOUTUBE_VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_WATCH_HOSTS = new Set(["youtube.com", "www.youtube.com"]);
const VISIBLE_ASCII_URL_REGEX = /^[\x21-\x7e]{8,2048}$/;

function youtubeVideoIdFrom(raw: string): string | null {
  if (!VISIBLE_ASCII_URL_REGEX.test(raw) || raw.includes("#") || raw.includes("\\")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password) {
    return null;
  }
  let candidate: string | null = null;
  if (parsed.hostname === "youtu.be") {
    candidate = /^\/[^/]+$/.test(parsed.pathname) ? parsed.pathname.slice(1) : null;
  } else if (YOUTUBE_WATCH_HOSTS.has(parsed.hostname) && parsed.pathname === "/watch") {
    const ids = parsed.searchParams.getAll("v");
    candidate = ids.length === 1 ? ids[0] : null;
  }
  return candidate !== null && YOUTUBE_VIDEO_ID_REGEX.test(candidate) ? candidate : null;
}

/**
 * Task 13 — the canonical identity of a YouTube material: the 11-character video id (case-sensitive,
 * never lowercased) of a URL accepted by validateYoutubeUrl, or null for anything it would refuse.
 * `https://www.youtube.com/watch?v=ID`, `https://youtube.com/watch?v=ID&t=30s` and
 * `https://youtu.be/ID?si=...` all yield the same id. Titles and URL spelling are never the identity.
 */
export function extractYoutubeVideoId(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim()) {
    return null;
  }
  return youtubeVideoIdFrom(url.trim());
}

export function validateYoutubeUrl(url: unknown): SimpleValidationResult {
  if (typeof url !== "string" || !url.trim()) {
    return { valid: false, error: "A YouTube URL is required." };
  }

  if (youtubeVideoIdFrom(url.trim()) === null) {
    return {
      valid: false,
      error:
        "Enter a valid YouTube video URL starting with https:// (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...).",
    };
  }

  return { valid: true };
}

/**
 * Task 14 — conversation titles set by renaming. 100 characters (code points, like MAX_NAME_LENGTH)
 * comfortably fits an automatic first-message title (60 characters + "…", app/api/chat/route.ts), so an
 * existing title can always be saved unchanged.
 */
export const MAX_CONVERSATION_TITLE_LENGTH = 100;

// Control characters (incl. newlines/tabs) and bidirectional overrides/isolates, which can make a title
// display as something other than what it contains.
// Task 14 acceptance review: U+2028/U+2029 (line/paragraph separators) render as line breaks just like the
// newlines above, so they are refused too.
const DISALLOWED_TITLE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// A title must contain at least one VISIBLE character: zero-width/format characters (Unicode category Cf,
// e.g. U+200B, U+2060, ZWJ, soft hyphen) and lone combining marks (category M) render as nothing, so such a
// title would show as blank (and give the row's buttons an empty accessible name).
const VISIBLE_TITLE_CHARACTER = /[^\s\p{Cf}\p{M}]/u;
// Unpaired UTF-16 surrogates cannot be stored as UTF-8; the database driver would silently replace them,
// so the stored title would differ from what was sent.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface ConversationTitleValidationResult {
  valid: boolean;
  /** The trimmed title to store, when valid. */
  title?: string;
  error?: string;
}

/** Pure validation for a conversation rename (shared by the API route and the sidebar dialog). */
export function validateConversationTitle(value: unknown): ConversationTitleValidationResult {
  if (typeof value !== "string") {
    return { valid: false, error: "Conversation title is required." };
  }
  const title = value.trim();
  if (!title || !VISIBLE_TITLE_CHARACTER.test(title)) {
    return { valid: false, error: "Conversation title can't be empty." };
  }
  if (characterCount(title) > MAX_CONVERSATION_TITLE_LENGTH) {
    return { valid: false, error: `Conversation title must be ${MAX_CONVERSATION_TITLE_LENGTH} characters or fewer.` };
  }
  if (DISALLOWED_TITLE_CHARACTERS.test(title) || LONE_SURROGATE.test(title)) {
    return { valid: false, error: "Conversation title contains characters that aren't allowed." };
  }
  return { valid: true, title };
}

/**
 * Task 20 (PCA-10) — the longest question the RAG service accepts. Mirrors the backend contract
 * (`MAX_QUERY_CHARS = 2000` in app/models/canonical.py; Pydantic counts characters, i.e. code points),
 * so an over-long question is refused with a clear message BEFORE it is sent, instead of the backend's
 * generic 422 ("Invalid query request.") that a Retry could only repeat.
 */
export const MAX_QUESTION_CHARS = 2000;
export const QUESTION_TOO_LONG_MESSAGE = "Your question is too long. Please keep it under 2,000 characters.";

/** Length of a question as the backend counts it (code points: an emoji counts once). */
export function questionLength(text: string): number {
  return Array.from(text).length;
}

// Accion Labs Requirement 5.1/5.4: PDF <= 50MB, MP4 <= 500MB. These replace
// the earlier dev-safe placeholders (20MB/200MB) — this is now the actual
// product limit, not a temporary cap.
//
// Note: this constant governs client/server *validation* only. It does not
// by itself guarantee a 500MB upload succeeds in every deployment
// environment — Next.js Route Handlers (unlike Server Actions) have no
// body-size config in this project's next.config.ts, so nothing in this
// codebase blocks it locally or on a self-hosted Node server. Serverless
// hosting platforms (e.g. Vercel) impose their own separate request-body
// ceiling on functions, which this validation constant cannot override —
// a genuinely large-file-tolerant production deployment would need a
// direct-to-object-storage (presigned URL) upload path instead of routing
// bytes through this API route. That's a deployment/infrastructure
// decision outside Task 6.1's scope, flagged here rather than silently
// assumed away.
export const MAX_PDF_SIZE_BYTES = 50 * 1024 * 1024; // 50MB
export const MAX_VIDEO_SIZE_BYTES = 500 * 1024 * 1024; // 500MB

export interface UploadableFileLike {
  name: string;
  type: string;
  size: number;
}

function isUploadableFileLike(value: unknown): value is UploadableFileLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    "type" in value &&
    "size" in value
  );
}

/** MIME type first, filename extension as the fallback (see below). */
export function isMp4File(file: unknown): boolean {
  if (!isUploadableFileLike(file)) {
    return false;
  }
  return file.type === "video/mp4" || file.name.toLowerCase().endsWith(".mp4");
}

/**
 * Validates an upload by MIME type (primary check) with a filename-extension
 * fallback, since browsers/OSes don't always report a MIME type for every
 * file. Accepts a plain `{name, type, size}` shape rather than requiring a
 * real File/Blob instance, so this is testable with plain objects and
 * doesn't need jsdom's File polyfill.
 *
 * `pdf` accepts PDFs up to MAX_PDF_SIZE_BYTES; `video` accepts MP4s up to
 * MAX_VIDEO_SIZE_BYTES (the backend transcribes their speech). The material
 * type must match the file: an MP4 sent as `pdf` (or the reverse) is refused.
 */
export function validateUploadedFile(
  file: unknown,
  materialType: "pdf" | "video"
): SimpleValidationResult {
  if (!isUploadableFileLike(file)) {
    return { valid: false, error: "A file is required." };
  }

  const { name, type, size } = file;
  if (materialType === "video") {
    if (!isMp4File(file)) {
      return { valid: false, error: "Only MP4 videos are accepted." };
    }
    if (size > MAX_VIDEO_SIZE_BYTES) {
      return {
        valid: false,
        error: `Video must be ${MAX_VIDEO_SIZE_BYTES / (1024 * 1024)}MB or smaller.`,
      };
    }
    return { valid: true };
  }

  const isPdf = type === "application/pdf" || name.toLowerCase().endsWith(".pdf");
  if (!isPdf) {
    return { valid: false, error: "Only PDF files are accepted." };
  }
  if (size > MAX_PDF_SIZE_BYTES) {
    return {
      valid: false,
      error: `PDF must be ${MAX_PDF_SIZE_BYTES / (1024 * 1024)}MB or smaller.`,
    };
  }
  return { valid: true };
}
