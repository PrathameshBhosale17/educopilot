import { Schema, model, models, type Model } from "mongoose";

/**
 * Task 7 — sessions ended by "Log out".
 *
 * Sessions are stateless JWT cookies (docs/decisions.md §7). Logging out deletes the cookie, but a
 * session-refreshing response that was already in flight (for example a `GET /api/auth/session`
 * started just before the click) could re-set a copy of the old cookie afterwards — verified live:
 * the "logged-out" browser could open the workspace again. Each session therefore carries a random
 * `sid`, and logging out records it here; the JWT callback (lib/authCallbacks.ts) rejects any token
 * whose `sid` is listed. Records expire with the token they describe (TTL index on `expiresAt`), so
 * the collection stays small. Only an opaque random id is stored — no user or token data.
 */
const revokedSessionSchema = new Schema(
  {
    _id: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);

revokedSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type RevokedSession = { _id: string; expiresAt: Date };

export const RevokedSessionModel: Model<RevokedSession> =
  models.RevokedSession ?? model<RevokedSession>("RevokedSession", revokedSessionSchema);
