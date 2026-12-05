// Task 9 — READ-ONLY: per synthetic workspace (IDs from db-workspaces.json), count File records and group by
// contentSha256. Prints counts/booleans only (no hashes, names or user data). Usage: node db_verify.cjs <ws.json>
const fs = require("fs");
const mongoose = require("D:/Accion-Project/integration/team4c/node_modules/mongoose");
const env = fs.readFileSync("D:/Accion-Project/team4c/.env", "utf8");
const uri = env.split(/\r?\n/).map((l) => l.match(/^\s*MONGODB_URI\s*=\s*(.*)$/)).find(Boolean)[1].trim().replace(/^(['"])(.*)\1$/, "$2");
const ws = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
(async () => {
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15000 }).asPromise();
  const files = conn.db.collection("files");
  const out = { at: new Date().toISOString(), workspaces: {} };
  for (const [label, id] of Object.entries(ws)) {
    const w = new mongoose.Types.ObjectId(id);
    const docs = await files.find({ workspaceId: w }, { projection: { contentSha256: 1, status: 1 } }).toArray();
    const groups = {};
    for (const d of docs) groups[d.contentSha256 ?? "none"] = (groups[d.contentSha256 ?? "none"] ?? 0) + 1;
    out.workspaces[label] = { records: docs.length, allHaveSha256: docs.every((d) => typeof d.contentSha256 === "string" && /^[0-9a-f]{64}$/.test(d.contentSha256)),
      distinctHashes: Object.keys(groups).length, maxPerHash: Math.max(0, ...Object.values(groups)), statuses: docs.map((d) => d.status) };
  }
  // cross-workspace: identical content may exist once per workspace
  const a = ws["dup-seq"], b = ws["dup-other-ws"];
  if (a && b) {
    const ha = (await files.find({ workspaceId: new mongoose.Types.ObjectId(a) }).toArray()).map((d) => d.contentSha256);
    const hb = (await files.find({ workspaceId: new mongoose.Types.ObjectId(b) }).toArray()).map((d) => d.contentSha256);
    out.sameContentInBothWorkspaces = hb.some((h) => ha.includes(h));
  }
  console.log(JSON.stringify(out, null, 2));
  await conn.close();
})().catch((e) => { console.error("FAILED:", e.name); process.exit(1); });
