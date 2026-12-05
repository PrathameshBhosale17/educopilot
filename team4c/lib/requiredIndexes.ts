/**
 * Task 10 — the MongoDB indexes production depends on, and the pure comparison logic used by
 * scripts/ensure-indexes.ts. Kept free of any database client so it is unit-testable; a unit test
 * checks this list against the Mongoose schemas so the two cannot drift apart.
 *
 * Correctness-critical (unique/TTL) indexes enforce invariants the code relies on:
 *   - users.email_1                          one account per email (signup race)
 *   - conversations.ragSessionId_1           a RAG session id is never shared between conversations
 *   - files.uploadIdempotencyKey_1           a retried upload reuses its File (no duplicate File)
 *   - files.workspace_content_sha256_unique  one File per identical content per workspace (Task 8)
 *   - files.workspace_youtube_video_id_unique one File per YouTube video id per workspace (Task 13)
 *   - messages.conversation_client_message_unique a submitted question is stored once (Task 19)
 *   - revokedsessions.expiresAt_1 (TTL)      revocation records are removed after expiry
 * The others serve the ownership/isolation filters on every request (workspaceId, userId, conversationId).
 */

export type IndexKey = Record<string, 1 | -1>;

export interface IndexOptions {
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
}

export interface RequiredIndex {
  collection: string;
  name: string;
  key: IndexKey;
  options: IndexOptions;
  purpose: string;
}

export const REQUIRED_INDEXES: readonly RequiredIndex[] = [
  { collection: "users", name: "email_1", key: { email: 1 }, options: { unique: true },
    purpose: "one account per email; sign-in lookup" },
  { collection: "workspaces", name: "userId_1", key: { userId: 1 }, options: {},
    purpose: "list a user's workspaces" },
  { collection: "conversations", name: "workspaceId_1", key: { workspaceId: 1 }, options: {},
    purpose: "workspace-scoped conversation queries and deletes" },
  { collection: "conversations", name: "ragSessionId_1", key: { ragSessionId: 1 }, options: { unique: true, sparse: true },
    purpose: "a RAG session id belongs to exactly one conversation" },
  { collection: "messages", name: "conversationId_1", key: { conversationId: 1 }, options: {},
    purpose: "conversation history and cascade deletes" },
  { collection: "messages", name: "conversation_client_message_unique", key: { conversationId: 1, clientMessageId: 1 },
    options: { unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } } },
    purpose: "a submitted question is stored exactly once (Task 19)" },
  { collection: "files", name: "workspaceId_1", key: { workspaceId: 1 }, options: {},
    purpose: "workspace-scoped file queries and deletes" },
  { collection: "files", name: "userId_1", key: { userId: 1 }, options: {},
    purpose: "owner lookups" },
  { collection: "files", name: "uploadIdempotencyKey_1", key: { uploadIdempotencyKey: 1 },
    options: { unique: true, sparse: true }, purpose: "retried uploads reuse one File" },
  { collection: "files", name: "workspace_content_sha256_unique", key: { workspaceId: 1, contentSha256: 1 },
    options: { unique: true, partialFilterExpression: { contentSha256: { $type: "string" } } },
    purpose: "one File per identical content per workspace (duplicate upload prevention)" },
  { collection: "files", name: "workspace_youtube_video_id_unique", key: { workspaceId: 1, youtubeVideoId: 1 },
    options: { unique: true, partialFilterExpression: { youtubeVideoId: { $type: "string" } } },
    purpose: "one File per YouTube video per workspace (duplicate link prevention)" },
  { collection: "revokedsessions", name: "expiresAt_1", key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 },
    purpose: "TTL removal of expired session revocations" },
];

/** Shape returned by the driver's listIndexes(). */
export interface ExistingIndex {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
}

export type IndexStatus =
  | { state: "ok"; existingName: string }
  | { state: "missing" }
  | { state: "incompatible"; existingName: string; reason: string };

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** Key order matters for compound indexes, so keys are compared in order (numbers normalised). */
function sameKey(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ea = Object.entries(a);
  const eb = Object.entries(b);
  return ea.length === eb.length && ea.every(([k, v], i) => eb[i][0] === k && Number(eb[i][1]) === Number(v));
}

function optionDifferences(required: IndexOptions, existing: ExistingIndex): string[] {
  const diffs: string[] = [];
  if (Boolean(required.unique) !== Boolean(existing.unique)) diffs.push("unique");
  if (Boolean(required.sparse) !== Boolean(existing.sparse)) diffs.push("sparse");
  if (canonical(required.partialFilterExpression ?? null) !== canonical(existing.partialFilterExpression ?? null)) {
    diffs.push("partialFilterExpression");
  }
  const reqTtl = required.expireAfterSeconds;
  const exTtl = existing.expireAfterSeconds;
  if ((reqTtl === undefined) !== (exTtl === undefined) || (reqTtl !== undefined && Number(exTtl) !== reqTtl)) {
    diffs.push("expireAfterSeconds");
  }
  return diffs;
}

/**
 * Compares one required index with what exists. An existing index with the same key but different options,
 * or the same name but a different key, is INCOMPATIBLE: it is reported, never dropped or replaced.
 */
export function assessIndex(required: RequiredIndex, existing: readonly ExistingIndex[]): IndexStatus {
  const sameKeyIndexes = existing.filter((index) => sameKey(required.key, index.key));
  const exact = sameKeyIndexes.find((index) => optionDifferences(required.options, index).length === 0);
  if (exact) return { state: "ok", existingName: exact.name };
  if (sameKeyIndexes.length > 0) {
    const other = sameKeyIndexes[0];
    return { state: "incompatible", existingName: other.name,
      reason: `same key, different ${optionDifferences(required.options, other).join(", ")}` };
  }
  const sameName = existing.find((index) => index.name === required.name);
  if (sameName) return { state: "incompatible", existingName: sameName.name, reason: "same name, different key" };
  return { state: "missing" };
}

/**
 * The filter selecting the documents a unique index constrains: used to look for existing duplicates
 * BEFORE creating it, so the failure is explained instead of surfacing as a driver error.
 */
export function uniquenessScope(required: RequiredIndex): Record<string, unknown> {
  if (required.options.partialFilterExpression) return required.options.partialFilterExpression;
  if (required.options.sparse) {
    return { $or: Object.keys(required.key).map((field) => ({ [field]: { $exists: true } })) };
  }
  return {};
}

export function createOptions(required: RequiredIndex): IndexOptions & { name: string } {
  return { name: required.name, ...required.options };
}
