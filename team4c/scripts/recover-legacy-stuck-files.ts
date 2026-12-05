/**
 * Task 18 — operator tool for files stuck in "uploading"/"processing" that were created BEFORE processing
 * leases existed (lib/processingRecovery.ts). Such records carry no evidence about whether a process is
 * still working on them, so the application never recovers them automatically.
 *
 * DEFAULT IS READ-ONLY: prints how many legacy stuck files exist per status (no ids, names or contents).
 *
 *   npx tsx scripts/recover-legacy-stuck-files.ts --older-than-hours 6
 *
 * Applying requires BOTH explicit flags, after confirming that every application instance that ran the
 * pre-lease code has been stopped (otherwise a still-running old request could be cut short):
 *
 *   npx tsx scripts/recover-legacy-stuck-files.ts --older-than-hours 6 --apply --confirm-no-pre-lease-instances
 *
 * Applying sets status "failed" + the standard "interrupted" message; nothing is deleted, stored bytes and
 * ownership are untouched, and the existing Retry action works on the result. MONGODB_URI is read from
 * the environment (no .env file is read). Optional `--expect-db <name>` refuses to run elsewhere.
 */
import mongoose from "mongoose";

import { legacyStuckFilter, PROCESSING_INTERRUPTED_MESSAGE } from "../lib/processingRecovery";

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const hours = Number(argValue("--older-than-hours"));
  if (!Number.isFinite(hours) || hours < 1) {
    console.error("--older-than-hours <n> (n >= 1) is required.");
    return 2;
  }
  const apply = process.argv.includes("--apply");
  if (apply && !process.argv.includes("--confirm-no-pre-lease-instances")) {
    console.error("Refusing to apply without --confirm-no-pre-lease-instances (see the header of this script).");
    return 2;
  }
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is not set in the environment (no .env file is read by this script).");
    return 2;
  }
  try {
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  } catch {
    console.error("Cannot connect to MongoDB with MONGODB_URI (check that it is reachable).");
    return 2;
  }
  const db = mongoose.connection.db;
  if (!db) return 2;
  const expectDb = argValue("--expect-db");
  if (expectDb !== undefined && db.databaseName !== expectDb) {
    console.error("Refusing to run: the URI's database is not the one given with --expect-db.");
    return 2;
  }

  const filter = legacyStuckFilter(new Date(Date.now() - hours * 60 * 60 * 1000));
  const files = db.collection("files");
  const counts = await files.aggregate([{ $match: filter }, { $group: { _id: "$status", n: { $sum: 1 } } }]).toArray();
  console.log(`mode: ${apply ? "APPLY" : "dry run (read-only)"}; legacy stuck files older than ${hours}h:`);
  for (const row of counts) console.log(`  ${row._id}: ${row.n}`);
  if (counts.length === 0) console.log("  none");

  if (apply) {
    const result = await files.updateMany(filter, {
      $set: { status: "failed", processingError: PROCESSING_INTERRUPTED_MESSAGE, updatedAt: new Date() },
    });
    console.log(`recovered: ${result.modifiedCount}`);
  }
  return 0;
}

main()
  .then((code) => mongoose.disconnect().finally(() => process.exit(code)))
  .catch(() => {
    console.error("Unexpected error (details withheld).");
    void mongoose.disconnect().finally(() => process.exit(1));
  });
