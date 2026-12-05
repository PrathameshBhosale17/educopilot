import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Task 8 — revocation store behaviour when MongoDB is unreachable (verified live before the fix: a stale
 * copy of a logged-out session was treated as signed in during the outage because the check failed open).
 */
const db = { up: true, records: new Map<string, Date>() };
vi.mock("@/lib/mongodb", () => ({
  connectToDatabase: vi.fn(async () => { if (!db.up) throw new Error("unreachable"); }),
}));
vi.mock("@/models/RevokedSession", () => ({
  RevokedSessionModel: {
    updateOne: vi.fn(async (filter: { _id: string }, update: { $set: { expiresAt: Date } }) => {
      if (!db.up) throw new Error("unreachable");
      db.records.set(filter._id, update.$set.expiresAt);
    }),
    findById: vi.fn((sid: string) => ({
      select: () => ({
        lean: async () => {
          if (!db.up) throw new Error("unreachable");
          const exp = db.records.get(sid);
          return exp ? { _id: sid, expiresAt: exp } : null;
        },
      }),
    })),
  },
}));

import {
  __flushPendingRevocationsForTests as flushPending,
  __resetRevocationMemoryForTests,
  mongoSessionRevocationStore as store,
} from "@/lib/sessionRevocation";

const future = () => new Date(Date.now() + 60_000);

beforeEach(() => {
  db.up = true;
  db.records.clear();
  __resetRevocationMemoryForTests();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("session revocation store", () => {
  it("a session logged out on this server stays rejected while MongoDB is down", async () => {
    await store.revoke("s1", future());
    db.up = false;
    expect(await store.isRevoked("s1")).toBe(true);
  });

  it("a revocation that could not be written to MongoDB still takes effect on this server", async () => {
    db.up = false;
    await store.revoke("s2", future());
    expect(await store.isRevoked("s2")).toBe(true);
    expect(db.records.has("s2")).toBe(false);
  });

  it("a revocation recorded by another instance is found in MongoDB and then remembered", async () => {
    db.records.set("s3", future());
    expect(await store.isRevoked("s3")).toBe(true);
    db.up = false;
    expect(await store.isRevoked("s3")).toBe(true);
  });

  it("an unknown session is not revoked, also when MongoDB is down (no mass sign-out on a blip)", async () => {
    expect(await store.isRevoked("never")).toBe(false);
    db.up = false;
    expect(await store.isRevoked("never")).toBe(false);
  });

  // Task 9 (verified live with two production instances and the MongoDB fault proxy): a logout during an outage was
  // kept only in that process's memory and never written to MongoDB, so after recovery another instance — or the
  // same instance after a restart — accepted the logged-out session again (API 200).
  it("a revocation made during an outage is written to MongoDB once it is reachable again", async () => {
    db.up = false;
    await store.revoke("s5", future());
    expect(db.records.has("s5")).toBe(false);
    db.up = true;
    await store.isRevoked("someone-else");               // any later session check on this server
    await flushPending();
    expect(db.records.has("s5")).toBe(true);              // now visible to every instance and survives a restart
  });

  it("a pending revocation is also written by the next successful logout", async () => {
    db.up = false;
    await store.revoke("s6", future());
    db.up = true;
    await store.revoke("s7", future());
    await flushPending();
    expect(db.records.has("s6")).toBe(true);
    expect(db.records.has("s7")).toBe(true);
  });

  it("pending revocations stay queued (and in force on this server) while MongoDB is still down", async () => {
    db.up = false;
    await store.revoke("s8", future());
    await store.isRevoked("s8");
    await flushPending();
    expect(db.records.has("s8")).toBe(false);
    expect(await store.isRevoked("s8")).toBe(true);
    db.up = true;
    await flushPending();
    expect(db.records.has("s8")).toBe(true);
  });

  it("an expired pending revocation is dropped instead of being written", async () => {
    db.up = false;
    await store.revoke("s9", new Date(Date.now() - 1000));
    db.up = true;
    await flushPending();
    expect(db.records.has("s9")).toBe(false);
  });

  it("an in-memory entry is dropped once its token would have expired", async () => {
    await store.revoke("s4", new Date(Date.now() - 1000));
    db.records.clear();
    expect(await store.isRevoked("s4")).toBe(false);
  });
});
