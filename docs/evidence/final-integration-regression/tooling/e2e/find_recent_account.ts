/** Read-only: synthetic accounts with a given prefix created after a given UTC time (emails only). */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const env = readFileSync("D:/Accion-Project/team4c/.env", "utf8");
const m = env.match(/^\s*MONGODB_URI\s*=\s*(.*)$/m); let uri = m ? m[1].trim() : ""; if (/^(["']).*\1$/.test(uri)) uri = uri.slice(1, -1);
const [prefix, since, out] = process.argv.slice(2);
const mongoose = createRequire("D:/Accion-Project/integration/team4c/package.json")("mongoose");
(async () => {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  const rows = await mongoose.connection.db.collection("users").find({ email: { $regex: `^${prefix}` }, createdAt: { $gte: new Date(since) } }, { projection: { email: 1 } }).toArray();
  await mongoose.disconnect();
  const emails = rows.map((r: { email: string }) => r.email).filter((e: string) => /@example\.test$/.test(e));
  console.log(JSON.stringify(emails)); writeFileSync(out, JSON.stringify(emails));
})().catch((e) => { console.error("error:", e instanceof Error ? e.message.replace(/mongodb:\/\/\S+/g, "<uri>") : "unknown"); process.exit(1); });
