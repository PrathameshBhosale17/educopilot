// READ-ONLY: workspace + file ids of the most recent synthetic file with the given URL fragment (ids only).
const fs = require("fs"); const mongoose = require("D:/Accion-Project/integration/team4c/node_modules/mongoose");
const env = fs.readFileSync("D:/Accion-Project/team4c/.env", "utf8");
const uri = env.split(/\r?\n/).map((l) => l.match(/^\s*MONGODB_URI\s*=\s*(.*)$/)).find(Boolean)[1].trim().replace(/^(['"])(.*)\1$/, "$2");
(async () => {
  const c = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15000 }).asPromise();
  const f = await c.db.collection("files").find({ originalName: { $regex: process.argv[2] } }).sort({ createdAt: -1 }).limit(1).toArray();
  console.log(JSON.stringify({ workspaceId: String(f[0].workspaceId), fileId: String(f[0]._id), status: f[0].status }));
  await c.close();
})();
