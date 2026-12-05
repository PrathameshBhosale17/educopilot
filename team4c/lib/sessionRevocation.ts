import { connectToDatabase } from "@/lib/mongodb";
import { RevokedSessionModel } from "@/models/RevokedSession";
import type { SessionRevocationStore } from "@/lib/authCallbacks";

/**
 * Task 7/8 — store for sessions ended by "Log out" (see lib/authCallbacks.ts).
 *
 * Durable record: MongoDB (`revokedsessions`, TTL on `expiresAt`), shared by every server instance.
 *
 * Task 8 (verified live with MongoDB made unreachable through a local fault proxy): the check used to
 * fail open, so a stale copy of a logged-out session cookie was treated as signed in for as long as
 * MongoDB was unreachable. Now every revocation is ALSO kept in this process's memory until the token
 * expires, and memory is consulted first:
 *   - a session logged out on this server stays rejected during an outage (this is the realistic case:
 *     the logout race happens in the same process that handled the logout);
 *   - a revocation that could not be written to MongoDB still takes effect on this server;
 *   - for sessions this process has never seen revoked, an unreachable MongoDB still answers "not
 *     revoked" rather than signing every user out on a transient blip — every data route needs MongoDB
 *     and fails on its own (verified: 500, no data) and the record is checked again once it is back.
 * Only opaque random ids are held; entries are dropped when their token would have expired anyway.
 */
const MAX_MEMORY_ENTRIES = 50_000;
const revokedInMemory = new Map<string, number>(); // sid -> expiry (ms since epoch)

function rememberRevoked(sid: string, expiresAt: Date, now = Date.now()) {
  if (revokedInMemory.size >= MAX_MEMORY_ENTRIES) {
    for (const [key, exp] of revokedInMemory) {
      if (exp <= now) revokedInMemory.delete(key);
    }
    if (revokedInMemory.size >= MAX_MEMORY_ENTRIES) {
      const oldest = revokedInMemory.keys().next().value;
      if (oldest !== undefined) revokedInMemory.delete(oldest);
    }
  }
  revokedInMemory.set(sid, expiresAt.getTime());
}

function revokedInMemoryNow(sid: string, now = Date.now()): boolean {
  const exp = revokedInMemory.get(sid);
  if (exp === undefined) return false;
  if (exp <= now) {
    revokedInMemory.delete(sid);
    return false;
  }
  return true;
}

/**
 * Task 9 (verified live with two production instances and the MongoDB fault proxy): a revocation that could not be
 * written during an outage used to live ONLY in this process's memory and was never written later, so after MongoDB
 * recovered another instance — and this instance after a restart — accepted the logged-out session again (API 200).
 * Such revocations are now queued and written as soon as MongoDB is reachable: by the next logout, or by the next
 * session check on this server (in the background, at most once per FLUSH_RETRY_MS, so an outage adds no latency).
 * Remaining limit: a revocation still queued when the process stops (outage not yet over) is lost.
 */
const FLUSH_RETRY_MS = 15_000;
const pendingPersist = new Map<string, Date>(); // sid -> expiresAt, not yet written to MongoDB
let flushInFlight: Promise<void> | null = null;
let lastFlushAttempt = 0;

function queuePending(sid: string, expiresAt: Date) {
  if (pendingPersist.size >= MAX_MEMORY_ENTRIES) {
    const oldest = pendingPersist.keys().next().value;
    if (oldest !== undefined) pendingPersist.delete(oldest);
  }
  pendingPersist.set(sid, expiresAt);
}

async function writePending(): Promise<void> {
  await connectToDatabase();
  for (const [sid, expiresAt] of [...pendingPersist]) {
    if (expiresAt.getTime() <= Date.now()) {
      pendingPersist.delete(sid);
      continue;
    }
    await RevokedSessionModel.updateOne({ _id: sid }, { $set: { expiresAt } }, { upsert: true });
    pendingPersist.delete(sid);
  }
}

function flushPending(force = false): Promise<void> {
  if (pendingPersist.size === 0) return Promise.resolve();
  if (flushInFlight) return flushInFlight;
  if (!force && Date.now() - lastFlushAttempt < FLUSH_RETRY_MS) return Promise.resolve();
  lastFlushAttempt = Date.now();
  flushInFlight = writePending()
    .catch(() => {
      console.error("[auth] logged-out sessions are still waiting to be recorded in the database (kept in memory)");
    })
    .finally(() => {
      flushInFlight = null;
    });
  return flushInFlight;
}

/** Test hook: forget the in-memory revocations. */
export function __resetRevocationMemoryForTests() {
  revokedInMemory.clear();
  pendingPersist.clear();
  flushInFlight = null;
  lastFlushAttempt = 0;
}

/** Test hook: write queued revocations now (bypasses the retry interval) and wait for the attempt to finish. */
export function __flushPendingRevocationsForTests(): Promise<void> {
  return flushPending(true);
}

export const mongoSessionRevocationStore: SessionRevocationStore = {
  async revoke(sid, expiresAt) {
    rememberRevoked(sid, expiresAt);
    try {
      await connectToDatabase();
      await RevokedSessionModel.updateOne({ _id: sid }, { $set: { expiresAt } }, { upsert: true });
      void flushPending(true);
    } catch {
      queuePending(sid, expiresAt);
      console.error("[auth] could not record a logged-out session in the database (kept in memory)");
    }
  },
  async isRevoked(sid) {
    void flushPending();
    if (revokedInMemoryNow(sid)) {
      return true;
    }
    try {
      await connectToDatabase();
      const record = await RevokedSessionModel.findById(sid).select("expiresAt").lean();
      if (record) {
        rememberRevoked(sid, new Date(record.expiresAt));
        return true;
      }
      return false;
    } catch {
      console.error("[auth] could not check whether a session was logged out (database unreachable)");
      return false;
    }
  },
};
