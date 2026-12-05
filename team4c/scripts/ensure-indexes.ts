/**
 * Task 10 — verify (and optionally install) the MongoDB indexes production depends on.
 *
 *   npm run db:indexes:check   verify only; changes nothing                       (exit 0 = all present)
 *   npm run db:indexes         create MISSING indexes, then verify                 (exit 0 = all present)
 *
 * Options: --expect-db <name>  refuse to run unless the URI's database is exactly <name> (recommended).
 *
 * Safety:
 *   - reads MONGODB_URI from the process environment only (no .env file is loaded implicitly, so the target
 *     database is always deliberate); the URI is never printed;
 *   - never drops, rebuilds or modifies an index and never deletes or updates a document. It does NOT use
 *     Mongoose syncIndexes() (which drops indexes missing from the schema) and does not import the models,
 *     so Mongoose autoIndex plays no part;
 *   - an existing index with the same key but different options, or the same name but a different key, is
 *     reported as INCOMPATIBLE and left untouched -- a human decides;
 *   - before creating a unique index it counts duplicate groups and refuses with a clear message instead of
 *     failing half-way; no document value is printed;
 *   - idempotent: a second run creates nothing.
 * Exit codes: 0 all required indexes present and compatible; 1 missing/incompatible/failed; 2 cannot run.
 */
import mongoose from "mongoose";

import {
  assessIndex,
  createOptions,
  REQUIRED_INDEXES,
  uniquenessScope,
  type ExistingIndex,
  type RequiredIndex,
} from "../lib/requiredIndexes";

type Db = NonNullable<typeof mongoose.connection.db>;

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function listIndexes(db: Db, collection: string): Promise<ExistingIndex[]> {
  try {
    return (await db.collection(collection).listIndexes().toArray()) as unknown as ExistingIndex[];
  } catch (error) {
    if ((error as { code?: number }).code === 26) return []; // NamespaceNotFound: collection not created yet
    throw error;
  }
}

async function duplicateGroups(db: Db, required: RequiredIndex): Promise<number> {
  const groupId = Object.fromEntries(Object.keys(required.key).map((field) => [field, `$${field}`]));
  const result = await db
    .collection(required.collection)
    .aggregate([
      { $match: uniquenessScope(required) },
      { $group: { _id: groupId, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $count: "groups" },
    ], { allowDiskUse: true })
    .toArray();
  return result.length ? Number(result[0].groups) : 0;
}

function describe(required: RequiredIndex): string {
  return `${required.collection}.${required.name} ${JSON.stringify(required.key)} ${JSON.stringify(required.options)}`;
}

async function main(): Promise<number> {
  const install = !process.argv.includes("--check");
  const expectDb = argValue("--expect-db");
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
  if (expectDb !== undefined && db.databaseName !== expectDb) {
    console.error("Refusing to run: the URI's database is not the one given with --expect-db.");
    return 2;
  }

  console.log(`mode: ${install ? "install missing + verify" : "verify only (no changes)"}`);
  let failures = 0;
  for (const required of REQUIRED_INDEXES) {
    let status = assessIndex(required, await listIndexes(db, required.collection));
    if (status.state === "missing" && install) {
      try {
        const duplicates = required.options.unique ? await duplicateGroups(db, required) : 0;
        if (duplicates > 0) {
          console.log(`FAIL     ${describe(required)} — ${duplicates} group(s) of duplicate documents exist; ` +
            "resolve them first (nothing was changed)");
          failures++;
          continue;
        }
        await db.collection(required.collection).createIndex(required.key, createOptions(required));
        status = assessIndex(required, await listIndexes(db, required.collection));
        if (status.state === "ok") {
          console.log(`CREATED  ${describe(required)}`);
          continue;
        }
      } catch (error) {
        const code = (error as { code?: number; codeName?: string }).codeName ?? "error";
        console.log(`FAIL     ${describe(required)} — index creation failed (${code}); nothing was dropped`);
        failures++;
        continue;
      }
    }
    if (status.state === "ok") {
      console.log(`OK       ${describe(required)}${status.existingName !== required.name ? ` (as "${status.existingName}")` : ""}`);
    } else if (status.state === "missing") {
      console.log(`MISSING  ${describe(required)}`);
      failures++;
    } else {
      console.log(`INCOMPATIBLE ${describe(required)} — existing "${status.existingName}": ${status.reason}; ` +
        "left untouched, review manually");
      failures++;
    }
  }
  console.log(failures === 0 ? "result: all required indexes present" : `result: ${failures} problem(s)`);
  return failures === 0 ? 0 : 1;
}

main()
  .then(async (code) => {
    await mongoose.disconnect().catch(() => undefined);
    process.exit(code);
  })
  .catch(async () => {
    console.error("Index verification stopped unexpectedly.");
    await mongoose.disconnect().catch(() => undefined);
    process.exit(2);
  });
