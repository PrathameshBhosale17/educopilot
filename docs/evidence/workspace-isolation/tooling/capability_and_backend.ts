/**
 * Task 5 — capability URL and backend retrieval-scope checks (scratchpad only).
 * Secrets are loaded INTO THIS PROCESS ONLY, from the same sources the documented launcher uses
 * (D:\Accion-Project\team4c\.env AUTH_SECRET; service-jwt-private-key.pem). No token, secret or
 * capability value is ever printed or written: output = statuses, booleans, synthetic ids.
 * Usage: tsx capability_and_backend.ts <ids.json> <out.json>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { SignJWT } from "D:/Accion-Project/integration/team4c/node_modules/jose";

const ORIG = "D:/Accion-Project/team4c";
for (const line of readFileSync(`${ORIG}/.env`, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*AUTH_SECRET\s*=\s*(.*)$/);
  if (m) {
    let v = m[1].trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    process.env.AUTH_SECRET = v;
  }
}
process.env.SERVICE_JWT_PRIVATE_KEY = readFileSync(`${ORIG}/service-jwt-private-key.pem`, "utf8");
process.env.SERVICE_JWT_KID = "educopilot-demo-1"; // same values as start-demo.ps1 / start-verify.ps1
process.env.SERVICE_JWT_ISSUER = "educopilot-4c-demo";
process.env.SERVICE_JWT_TTL_SECONDS = "300";

const FE = "http://localhost:3000";
const BE = "http://127.0.0.1:8001";
const [idsPath, outPath] = process.argv.slice(2);
const ids = JSON.parse(readFileSync(idsPath, "utf8"));
const results: { group: string; name: string; expected: string; observed: string; result: string; detail?: unknown }[] = [];
const rec = (group: string, name: string, expected: string, observed: string, ok: boolean, detail?: unknown) => {
  results.push({ group, name, expected, observed, result: ok ? "Passed" : "Failed", detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${group}] ${name}: ${observed}`);
};

async function main() {
  const { mintLocalStorageCapabilityToken } = await import("file:///D:/Accion-Project/integration/team4c/lib/localStorageCapability.ts");
  const { mintServiceJwt, loadServiceJwtSigningConfigFromEnv } = await import("file:///D:/Accion-Project/integration/team4c/lib/serviceJwt.ts");
  const secret = new TextEncoder().encode(process.env.AUTH_SECRET!);

  const parts = (p: string) => { const s = p.split("/"); return { ws: s[3], pubEnc: s[4], pub: decodeURIComponent(s[4]) }; };
  const A = parts(ids.A.storagePath), B = parts(ids.B.storagePath), Bdel = parts(ids.B_deleted.storagePath);
  const get = async (urlPath: string, token: string | null) => {
    const res = await fetch(`${FE}${urlPath}${token === null ? "" : `?capability=${encodeURIComponent(token)}`}`, { redirect: "manual" });
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, isPdf: body.subarray(0, 5).toString() === "%PDF-", bodyText: body.subarray(0, 60).toString() };
  };
  const craft = (claims: Record<string, unknown>, o: { iss?: string; aud?: string; exp?: number | string; key?: Uint8Array } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt(Math.floor(Date.now() / 1000) - 1200)
      .setIssuer(o.iss ?? "edu-copilot-team-c-local-storage").setAudience(o.aud ?? "local-storage-capability")
      .setExpirationTime(o.exp ?? "10m").sign(o.key ?? secret);

  // ---------------- capability URLs (no session cookie is ever sent here)
  const G = "capability";
  const validA = await mintLocalStorageCapabilityToken(A.ws, A.pub);
  let r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, validA);
  rec(G, "valid capability, correct workspace and file", "200 + PDF bytes", `${r.status} pdf=${r.isPdf}`, r.status === 200 && r.isPdf);
  r = await get(`/api/local-storage/${B.ws}/${A.pubEnc}`, validA);
  rec(G, "A's capability used with B's workspace", "404", `${r.status} pdf=${r.isPdf}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${B.ws}/${B.pubEnc}`, validA);
  rec(G, "A's capability used for B's file (B's URL)", "404", `${r.status} pdf=${r.isPdf}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${B.pubEnc}`, validA);
  rec(G, "A's capability with a different file id in A's workspace", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  const validB = await mintLocalStorageCapabilityToken(B.ws, B.pub);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, validB);
  rec(G, "B's capability used for A's file", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, await craft({ workspaceId: A.ws, publicId: A.pub }, { exp: Math.floor(Date.now() / 1000) - 60 }));
  rec(G, "expired capability (correct claims, exp 60 s ago)", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, "not-a-jwt");
  rec(G, "malformed capability (not a JWT)", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  const tampered = validA.slice(0, -4) + (validA.endsWith("AAAA") ? "BBBB" : "AAAA");
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, tampered);
  rec(G, "tampered signature", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, await craft({ workspaceId: A.ws, publicId: A.pub }, { key: new TextEncoder().encode("wrong-secret-for-testing-only-0000") }));
  rec(G, "signed with a different secret", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify({ workspaceId: A.ws, publicId: A.pub, iss: "edu-copilot-team-c-local-storage", aud: "local-storage-capability", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.`;
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, none);
  rec(G, "unsigned alg=none token", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, await craft({ workspaceId: A.ws, publicId: A.pub }, { aud: "team4a-ingestion" }));
  rec(G, "wrong audience", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, await craft({ workspaceId: A.ws, publicId: A.pub }, { iss: "someone-else" }));
  rec(G, "wrong issuer", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, "");
  rec(G, "empty capability parameter, no session", "401", `${r.status}`, r.status === 401 && !r.isPdf);
  r = await get(`/api/local-storage/${A.ws}/${A.pubEnc}`, null);
  rec(G, "missing capability, no session", "401", `${r.status}`, r.status === 401 && !r.isPdf);
  const trav = `../${B.ws}/${B.pub}`;
  r = await get(`/api/local-storage/${A.ws}/${encodeURIComponent(trav)}`, await mintLocalStorageCapabilityToken(A.ws, trav));
  rec(G, "validly signed capability whose publicId traverses into B's directory (defence in depth)", "404", `${r.status}`, r.status === 404 && !r.isPdf);
  r = await get(`/api/local-storage/${Bdel.ws}/${Bdel.pubEnc}`, await mintLocalStorageCapabilityToken(Bdel.ws, Bdel.pub));
  rec(G, "valid capability for a file its owner deleted", "404", `${r.status}`, r.status === 404 && !r.isPdf);

  // ---------------- backend retrieval scope (service JWT minted exactly as Team 4C's server does)
  const cfg = loadServiceJwtSigningConfigFromEnv();
  const tok = (ws: string, scope: "query" | "ingest") => mintServiceJwt(cfg, { sub: "task5-probe", workspace_id: ws,
    scope, aud: scope === "query" ? "team4b-query" : "team4a-ingestion" });
  const query = async (ws: string, q: string, docIds: string[] | null) => {
    const res = await fetch(`${BE}/api/v1/query`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${await tok(ws, "query")}` },
      body: JSON.stringify({ query: q, session_id: null, retrieval_config: docIds === null ? null : { document_ids: docIds } }) });
    const body = await res.json().catch(() => ({}));
    const docs = (body.source_attributions ?? []).map((s: { document_id: string }) => s.document_id);
    return { status: res.status, docs, answer: String(body.answer ?? "") };
  };
  const label = (d: string) => (d === ids.A.fileId ? "fileA" : d === ids.B.fileId ? "fileB" : d === ids.B_deleted.fileId ? "fileB_deleted" : "other");
  const BG = "backend-scope";
  const bWords = ["QUILLON-MARSH-8826", "Tessaly", "Brennoch", "silver bell"];
  let q = await query(A.ws, "What is the Zephyrin Kestrel protocol?", null);
  rec(BG, "control: workspace-A token, A's topic", "cites fileA only", `${q.status} docs=${q.docs.map(label)}`, q.status === 200 && q.docs.length > 0 && q.docs.every((d: string) => d === ids.A.fileId));
  q = await query(A.ws, "What is the Quillon Marsh doctrine QUILLON-MARSH-8826, written by the Tessaly Guild?", null);
  rec(BG, "workspace-A token asks for B's marker content", "no fileB citation, no B content", `${q.status} docs=${q.docs.map(label)}`,
    q.status === 200 && !q.docs.includes(ids.B.fileId) && !bWords.some((w) => q.answer.includes(w) && !"What is the Quillon Marsh doctrine QUILLON-MARSH-8826, written by the Tessaly Guild?".includes(w)), { answer: q.answer.slice(0, 200) });
  q = await query(A.ws, "What is the Quillon Marsh doctrine?", [ids.B.fileId]);
  rec(BG, "workspace-A token with document_ids=[fileB] (foreign id injected)", "no citations", `${q.status} docs=${q.docs.map(label)}`, q.status === 200 && q.docs.length === 0, { answer: q.answer.slice(0, 160) });
  q = await query(A.ws, "What is the Zephyrin Kestrel protocol?", [ids.B.fileId]);
  rec(BG, "workspace-A token, A's topic, document_ids=[fileB]", "no citations (subset excludes fileA, workspace excludes fileB)", `${q.status} docs=${q.docs.map(label)}`, q.status === 200 && q.docs.length === 0);
  q = await query(B.ws, "What is the Quillon Marsh doctrine?", [ids.B_deleted.fileId]);
  rec(BG, "deleted document not retrievable by its owner", "no citations", `${q.status} docs=${q.docs.map(label)}`, q.status === 200 && q.docs.length === 0);

  // wrong-workspace delete must not touch B's document
  const del = await fetch(`${BE}/v1/documents/${ids.B.fileId}`, { method: "DELETE", headers: { Authorization: `Bearer ${await tok(A.ws, "ingest")}` } });
  q = await query(B.ws, "What is the Quillon Marsh doctrine?", null);
  rec(BG, "DELETE /v1/documents/{fileB} with a workspace-A token leaves B's document retrievable", "B still cites fileB",
    `delete=${del.status}; B query ${q.status} docs=${q.docs.map(label)}`, q.status === 200 && q.docs.includes(ids.B.fileId));
  const noAuth = await fetch(`${BE}/api/v1/query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "x" }) });
  rec(BG, "backend query without a service token", "401", `${noAuth.status}`, noAuth.status === 401);

  writeFileSync(outPath, JSON.stringify(results, null, 2));
}
main().catch((e) => { console.error("script error:", e instanceof Error ? e.message.replace(/eyJ[\w.-]+/g, "REDACTED") : "unknown"); process.exit(1); });
