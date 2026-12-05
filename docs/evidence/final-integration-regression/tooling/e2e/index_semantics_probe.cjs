// Task 9 — index SEMANTICS probe on a THROWAWAY database (t9_index_probe_<ts>) created and dropped by this script.
// Recreates exactly the production index spec read from the real `files` collection, then tests what it allows.
// The real database is only READ (index spec); nothing in it is written.
const fs = require("fs");
const mongoose = require("D:/Accion-Project/integration/team4c/node_modules/mongoose");
const env = fs.readFileSync("D:/Accion-Project/team4c/.env", "utf8");
const uri = env.split(/\r?\n/).map((l) => l.match(/^\s*MONGODB_URI\s*=\s*(.*)$/)).find(Boolean)[1].trim().replace(/^(['"])(.*)\1$/, "$2");
(async () => {
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15000 }).asPromise();
  const real = (await conn.db.collection("files").indexes()).find((i) => i.name === "workspace_content_sha256_unique");
  const name = `t9_index_probe_${Date.now()}`;
  const probe = conn.useDb(name).db;
  const c = probe.collection("files");
  const out = { at: new Date().toISOString(), probeDatabase: name, realIndex: real, cases: [] };
  try {
    await c.createIndex(real.key, { name: real.name, unique: real.unique, partialFilterExpression: real.partialFilterExpression });
    const w1 = new mongoose.Types.ObjectId(), w2 = new mongoose.Types.ObjectId();
    const h = "a".repeat(64), h2 = "b".repeat(64);
    const tryInsert = async (label, doc, expectOk) => {
      let ok = true, code = null;
      try { await c.insertOne(doc); } catch (e) { ok = false; code = e.code; }
      out.cases.push({ label, inserted: ok, errorCode: code, expected: expectOk ? "inserted" : "rejected (11000)", pass: ok === expectOk && (expectOk || code === 11000) });
    };
    await tryInsert("first (w1, h)", { workspaceId: w1, contentSha256: h }, true);
    await tryInsert("duplicate (w1, h)", { workspaceId: w1, contentSha256: h }, false);
    await tryInsert("same hash, other workspace (w2, h)", { workspaceId: w2, contentSha256: h }, true);
    await tryInsert("other hash, same workspace (w1, h2)", { workspaceId: w1, contentSha256: h2 }, true);
    await tryInsert("no hash field #1 (w1) — e.g. YouTube / legacy", { workspaceId: w1 }, true);
    await tryInsert("no hash field #2 (w1)", { workspaceId: w1 }, true);
    await tryInsert("hash null #1 (w1) — not a string, outside the partial filter", { workspaceId: w1, contentSha256: null }, true);
    await tryInsert("hash null #2 (w1)", { workspaceId: w1, contentSha256: null }, true);
    await c.deleteOne({ workspaceId: w1, contentSha256: h });
    await tryInsert("re-insert (w1, h) after delete", { workspaceId: w1, contentSha256: h }, true);
    out.explainUsesIndex = JSON.stringify((await c.find({ workspaceId: w1, contentSha256: h }).explain()).queryPlanner.winningPlan).includes(real.name);
  } finally {
    await probe.dropDatabase();
    out.probeDatabaseDropped = !(await conn.db.admin().listDatabases()).databases.some((d) => d.name === name);
    await conn.close();
  }
  out.allPass = out.cases.every((x) => x.pass);
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error("FAILED:", e.name, e.code); process.exit(1); });
