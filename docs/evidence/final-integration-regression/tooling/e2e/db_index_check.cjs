// Task 9 — READ-ONLY database/index verification. Reads MONGODB_URI from the original team4c .env into memory
// (never printed); prints only the database name, collection index specs and aggregate counts. No writes.
const fs = require("fs");
const mongoose = require("D:/Accion-Project/integration/team4c/node_modules/mongoose");
const env = fs.readFileSync("D:/Accion-Project/team4c/.env", "utf8");
let uri = null;
for (const line of env.split(/\r?\n/)) {
  const m = line.match(/^\s*MONGODB_URI\s*=\s*(.*)$/);
  if (m) { uri = m[1].trim().replace(/^(['"])(.*)\1$/, "$2"); }
}
if (!uri) throw new Error("MONGODB_URI missing");
(async () => {
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15000 }).asPromise();
  const db = conn.db;
  const out = { at: new Date().toISOString(), database: db.databaseName, scheme: uri.split("://")[0],
    host_is_local: /@?(localhost|127\.0\.0\.1)(:\d+)?\//.test(uri) || /:\/\/(localhost|127\.0\.0\.1)/.test(uri), collections: {} };
  const admin = conn.db.admin();
  try { out.server_version = (await admin.serverInfo()).version; } catch (e) { out.server_version = "unavailable"; }
  for (const name of ["files", "revokedsessions", "workspaces", "users", "conversations", "messages"]) {
    try {
      const c = db.collection(name);
      out.collections[name] = { indexes: await c.indexes(), count: await c.estimatedDocumentCount() };
    } catch (e) { out.collections[name] = { error: e.codeName || e.name }; }
  }
  const files = db.collection("files");
  out.files_with_hash = await files.countDocuments({ contentSha256: { $type: "string" } });
  out.files_without_hash = await files.countDocuments({ contentSha256: { $exists: false } });
  out.files_hash_non_string = await files.countDocuments({ contentSha256: { $exists: true, $not: { $type: "string" } } });
  out.duplicate_groups = await files.aggregate([
    { $match: { contentSha256: { $type: "string" } } },
    { $group: { _id: { w: "$workspaceId", h: "$contentSha256" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } }, { $count: "groups" }]).toArray();
  // pre-Task-8 duplicates are invisible to the index (no hash): count same name+size within a workspace (informational)
  out.legacy_name_size_duplicate_groups = await files.aggregate([
    { $match: { contentSha256: { $exists: false }, type: "pdf" } },
    { $group: { _id: { w: "$workspaceId", n: "$originalName", s: "$sizeBytes" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } }, { $count: "groups" }]).toArray();
  console.log(JSON.stringify(out, null, 2));
  await conn.close();
})().catch((e) => { console.error("FAILED:", e.name, e.codeName || ""); process.exit(1); });
