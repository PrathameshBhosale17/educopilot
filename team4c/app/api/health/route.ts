import mongoose from "mongoose";

import { connectToDatabase } from "@/lib/mongodb";

/**
 * Task 10 — minimal health endpoint for the reverse proxy / process supervisor.
 *
 *   GET /api/health              → 200 {"status":"ok"}  (liveness: the Node process serves requests)
 *   GET /api/health?ready=1      → 200 {"status":"ok"} or 503 {"status":"unavailable"}
 *                                  (readiness: MongoDB answers a ping)
 *
 * Reveals nothing else: no versions, configuration, hostnames, dependency names or error text, and no
 * authentication or user data is involved. The readiness result is cached for a few seconds so the
 * endpoint cannot be used to load the database.
 */
export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" };
const READY_CACHE_MS = 5_000;
const PING_TIMEOUT_MS = 3_000;

let lastReady: { at: number; ok: boolean; pending: Promise<boolean> | null } = { at: 0, ok: false, pending: null };

async function pingDatabase(): Promise<boolean> {
  try {
    await connectToDatabase();
    const db = mongoose.connection.db;
    if (!db) return false;
    await Promise.race([
      db.admin().ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), PING_TIMEOUT_MS)),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function databaseReady(): Promise<boolean> {
  const now = Date.now();
  if (now - lastReady.at < READY_CACHE_MS) return lastReady.ok;
  if (!lastReady.pending) {
    lastReady.pending = pingDatabase().then((ok) => {
      lastReady = { at: Date.now(), ok, pending: null };
      return ok;
    });
  }
  return lastReady.pending;
}

export async function GET(request: Request) {
  if (!new URL(request.url).searchParams.has("ready")) {
    return Response.json({ status: "ok" }, { headers: HEADERS });
  }
  const ok = await databaseReady();
  return Response.json({ status: ok ? "ok" : "unavailable" }, { status: ok ? 200 : 503, headers: HEADERS });
}
