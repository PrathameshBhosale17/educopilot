import { describe, expect, it } from "vitest";

import {
  createJwtCallback,
  createSignOutEvent,
  REVOCATION_RETENTION_MARGIN_SECONDS,
  type SessionRevocationStore,
} from "@/lib/authCallbacks";

/**
 * Task 7 (browser E2E, verified live): a session-refreshing response already in flight when the
 * student clicked "Log out" re-set a copy of the old session cookie, so the logged-out browser could
 * open workspaces again. Sessions now carry a random `sid`; logging out revokes it and the JWT
 * callback rejects revoked tokens (null => Auth.js deletes the cookie and treats the request as
 * signed out).
 */
function memoryStore() {
  const revoked = new Map<string, Date>();
  const store: SessionRevocationStore = {
    async revoke(sid, expiresAt) { revoked.set(sid, expiresAt); },
    async isRevoked(sid) { return revoked.has(sid); },
  };
  return { store, revoked };
}

describe("JWT callback", () => {
  it("gives every new sign-in its own random session id and keeps the user id", async () => {
    const { store } = memoryStore();
    let n = 0;
    const jwt = createJwtCallback(store, () => `sid-${++n}`);
    const a = await jwt({ token: {}, user: { id: "user-1" } });
    const b = await jwt({ token: {}, user: { id: "user-1" } });
    expect(a).toMatchObject({ id: "user-1", sid: "sid-1" });
    expect(b).toMatchObject({ id: "user-1", sid: "sid-2" });
  });

  it("keeps an unrevoked session unchanged", async () => {
    const { store } = memoryStore();
    const jwt = createJwtCallback(store);
    const token = { id: "user-1", sid: "s1", exp: 2_000_000_000 };
    expect(await jwt({ token })).toBe(token);
  });

  it("rejects a token whose session was logged out (a stale re-set cookie copy is useless)", async () => {
    const { store } = memoryStore();
    const jwt = createJwtCallback(store);
    const signOut = createSignOutEvent(store);
    const token = { id: "user-1", sid: "s1", exp: 2_000_000_000 };
    await signOut({ token });
    expect(await jwt({ token: { ...token } })).toBeNull();
  });

  it("only revokes the logged-out session, not the user's other sessions", async () => {
    const { store } = memoryStore();
    const jwt = createJwtCallback(store);
    await createSignOutEvent(store)({ token: { id: "user-1", sid: "laptop" } });
    expect(await jwt({ token: { id: "user-1", sid: "phone" } })).not.toBeNull();
  });

  it("Task 8: rejects tokens issued before revocation existed (no sid), so no unrevocable copy survives logout", async () => {
    const { store } = memoryStore();
    const jwt = createJwtCallback(store);
    expect(await jwt({ token: { id: "user-1", exp: 2_000_000_000 } })).toBeNull();
    expect(await jwt({ token: { id: "user-1", sid: "" } })).toBeNull();
  });

  it("a fresh sign-in after logging out works again", async () => {
    const { store } = memoryStore();
    let n = 0;
    const jwt = createJwtCallback(store, () => `sid-${++n}`);
    const first = (await jwt({ token: {}, user: { id: "u" } }))!;
    await createSignOutEvent(store)({ token: first });
    const second = (await jwt({ token: {}, user: { id: "u" } }))!;
    expect(await jwt({ token: { ...second } })).not.toBeNull();
    expect(await jwt({ token: { ...first } })).toBeNull();
  });
});

describe("signOut event", () => {
  it("revokes until the token's own expiry plus the clock-skew retention margin (Task 10)", async () => {
    const { store, revoked } = memoryStore();
    await createSignOutEvent(store)({ token: { sid: "s1", exp: 1_900_000_000 } });
    expect(REVOCATION_RETENTION_MARGIN_SECONDS).toBeGreaterThanOrEqual(15 * 60);
    expect(revoked.get("s1")?.toISOString()).toBe(
      new Date((1_900_000_000 + REVOCATION_RETENTION_MARGIN_SECONDS) * 1000).toISOString()
    );
  });

  it("Task 10: the record outlives the token even when an instance clock runs behind the database clock", async () => {
    const { store, revoked } = memoryStore();
    const exp = 1_900_000_000;
    await createSignOutEvent(store)({ token: { sid: "s1", exp } });
    // The database deletes the record at expiresAt (its clock). An app clock 10 minutes behind still sees the
    // token as valid until database-time exp + 10 min (+ Auth.js tolerance): the record must still exist then.
    const databaseTimeWhenAppStillAccepts = (exp + 10 * 60 + 15) * 1000;
    expect(revoked.get("s1")!.getTime()).toBeGreaterThan(databaseTimeWhenAppStillAccepts);
  });

  it("falls back to 30 days when the token has no exp", async () => {
    const { store, revoked } = memoryStore();
    await createSignOutEvent(store, () => 1_000_000_000_000)({ token: { sid: "s1" } });
    expect(revoked.get("s1")?.getTime()).toBe(
      (1_000_000_000 + 30 * 24 * 60 * 60 + REVOCATION_RETENTION_MARGIN_SECONDS) * 1000
    );
  });

  it("does nothing for a token without sid, a missing token, or a database-session message", async () => {
    const { store, revoked } = memoryStore();
    const signOut = createSignOutEvent(store);
    await signOut({ token: { id: "legacy" } });
    await signOut({ token: null });
    await signOut({ session: {} });
    expect(revoked.size).toBe(0);
  });
});
