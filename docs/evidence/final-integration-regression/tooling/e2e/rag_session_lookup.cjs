// READ-ONLY: prints whether a synthetic conversation has a ragSessionId and checks it against the legacy route. No value is printed.
const fs = require("fs"); const mongoose = require("D:/Accion-Project/integration/team4c/node_modules/mongoose");
const env = fs.readFileSync("D:/Accion-Project/team4c/.env", "utf8");
const uri = env.split(/\r?\n/).map((l) => l.match(/^\s*MONGODB_URI\s*=\s*(.*)$/)).find(Boolean)[1].trim().replace(/^(['"])(.*)\1$/, "$2");
(async () => {
  const c = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15000 }).asPromise();
  const conv = await c.db.collection("conversations").findOne({ _id: new mongoose.Types.ObjectId(process.argv[2]) }, { projection: { ragSessionId: 1 } });
  await c.close();
  const sid = conv && conv.ragSessionId;
  const out = { conversationFound: !!conv, hasRagSessionId: !!sid };
  if (sid) {
    const legacy = await fetch(`http://127.0.0.1:8001/api/v1/sessions/${sid}/history`);
    const lb = await legacy.json();
    out.legacyRoute = { status: legacy.status, exists: lb.exists, turnsReturned: (lb.turns || []).length };
    const tenant = await fetch(`http://127.0.0.1:8001/api/v1/sessions/${sid}/history`, { headers: { Authorization: "Bearer invalid" } });
    out.tenantRouteInvalidToken = tenant.status;
  }
  console.log(JSON.stringify(out));
})();
