/**
 * Task 8 — does the running app accept a session token WITHOUT a `sid` (the format issued before Task 7)?
 * Mints one exactly as Auth.js does (next-auth/jwt encode, salt = cookie name) for an existing synthetic
 * account, then calls an authenticated API and a protected page with it. AUTH_SECRET / MONGODB_URI are read
 * in-process from the same file the launcher uses; no token or secret is printed or written.
 * Usage (cwd team4c): tsx --tsconfig tsconfig.json legacy_token_probe.ts <accounts.json> <out.json> <label>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const env = readFileSync("D:/Accion-Project/team4c/.env", "utf8");
const val = (k: string) => {
  const m = env.match(new RegExp(`^\\s*${k}\\s*=\\s*(.*)$`, "m"));
  let v = m ? m[1].trim() : "";
  if (v.length >= 2 && /^(["']).*\1$/.test(v)) v = v.slice(1, -1);
  return v;
};
const [accountsPath, outPath, label] = process.argv.slice(2);
const email = JSON.parse(readFileSync(accountsPath, "utf8"))[0];
const req = createRequire("D:/Accion-Project/integration/team4c/package.json");

async function main() {
  const { encode } = await import("file:///D:/Accion-Project/integration/team4c/node_modules/next-auth/jwt.js");
  const mongoose = req("mongoose");
  await mongoose.connect(val("MONGODB_URI"), { serverSelectionTimeoutMS: 5000 });
  const user = await mongoose.connection.db.collection("users").findOne({ email }, { projection: { _id: 1, name: 1, email: 1 } });
  await mongoose.disconnect();
  const salt = "authjs.session-token";
  const token = await encode({ token: { sub: String(user._id), id: String(user._id), name: user.name, email: user.email },
    secret: val("AUTH_SECRET"), salt, maxAge: 30 * 24 * 60 * 60 });
  const cookie = `${salt}=${token}`;
  const api = await fetch("http://localhost:3000/api/workspaces", { headers: { cookie } });
  const page = await fetch("http://localhost:3000/dashboard", { headers: { cookie }, redirect: "manual" });
  const clears = (page.headers.get("set-cookie") ?? "").split(/,(?=\s*[\w.-]+=)/).some((c) => c.trim().startsWith(`${salt}=`) && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c));
  const result = { label, tokenHasSid: false, apiWorkspaces: api.status, dashboard: page.status, dashboardLocation: page.headers.get("location"),
    responseClearsSessionCookie: clears };
  console.log(JSON.stringify(result));
  writeFileSync(outPath, JSON.stringify(result, null, 2));
}
main().catch((e) => { console.error("probe error:", e instanceof Error ? e.message.replace(/eyJ[\w.-]+/g, "REDACTED") : "unknown"); process.exit(1); });
