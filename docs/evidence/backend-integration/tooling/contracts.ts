/**
 * Task 6 — live Team 4C <-> backend contract verification (scratchpad only).
 * Drives Team 4C's REAL clients (services/teamA/client.ts, services/teamB/client.ts) and its stream
 * validator (services/teamB/streamEvents.ts) against the running backend, plus raw requests to check exact
 * key sets, status codes and the error envelope. Secrets are loaded into this process only (same sources
 * as the documented launcher); nothing secret is printed or written.
 * Usage (cwd team4c): tsx --tsconfig tsconfig.json contracts.ts <state.json> <out.json>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const ORIG = "D:/Accion-Project/team4c";
const envFile = readFileSync(`${ORIG}/.env`, "utf8");
const envVal = (k: string) => {
  const m = envFile.match(new RegExp(`^\\s*${k}\\s*=\\s*(.*)$`, "m"));
  if (!m) return undefined;
  let v = m[1].trim();
  if (v.length >= 2 && /^(["']).*\1$/.test(v)) v = v.slice(1, -1);
  return v;
};
process.env.SERVICE_JWT_PRIVATE_KEY = readFileSync(`${ORIG}/service-jwt-private-key.pem`, "utf8");
process.env.SERVICE_JWT_KID = "educopilot-demo-1";
process.env.SERVICE_JWT_ISSUER = "educopilot-4c-demo";
process.env.SERVICE_JWT_TTL_SECONDS = "300";
process.env.TEAM_A_API_URL = "http://127.0.0.1:8001";
process.env.TEAM_B_API_URL = "http://127.0.0.1:8001";
const BE = "http://127.0.0.1:8001";

const [statePath, outPath] = process.argv.slice(2);
const st = JSON.parse(readFileSync(statePath, "utf8"));
type R = { area: string; check: string; result: "Passed" | "Failed"; detail?: unknown };
const out: R[] = [];
const rec = (area: string, check: string, ok: boolean, detail?: unknown) => {
  out.push({ area, check, result: ok ? "Passed" : "Failed", detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${area}] ${check}${detail !== undefined ? " " + JSON.stringify(detail).slice(0, 220) : ""}`);
};
const TS_ATTRIBUTION_KEYS = ["document_id", "document_title", "chunk_id", "relevance_score", "page_number", "section_heading", "start_timestamp", "end_timestamp"];
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isEnvelope = (b: unknown) => {
  const e = (b as { error?: Record<string, unknown> })?.error;
  return !!e && typeof e.code === "string" && typeof e.message === "string" &&
    Object.keys(b as object).length === 1 && Object.keys(e).every((k) => ["code", "message", "fields"].includes(k));
};

function checkAttribution(a: Record<string, unknown>) {
  const problems: string[] = [];
  for (const k of ["document_id", "document_title", "chunk_id"]) if (typeof a[k] !== "string" || !a[k]) problems.push(`${k} not a non-empty string`);
  if (typeof a.relevance_score !== "number" || (a.relevance_score as number) < 0 || (a.relevance_score as number) > 1) problems.push("relevance_score not in [0,1]");
  const extra = Object.keys(a).filter((k) => !TS_ATTRIBUTION_KEYS.includes(k));
  if (extra.length) problems.push(`keys outside TeamBSourceAttribution: ${extra}`);
  const hasPage = a.page_number != null, hasTs = a.start_timestamp != null;
  if (hasPage === hasTs) problems.push("must carry exactly one of page_number / start_timestamp");
  if (hasPage && (!Number.isInteger(a.page_number) || (a.page_number as number) < 1)) problems.push("page_number not int >= 1");
  if (hasTs && (typeof a.start_timestamp !== "number" || (a.start_timestamp as number) < 0)) problems.push("start_timestamp invalid");
  if (a.end_timestamp != null && (typeof a.end_timestamp !== "number" || (a.end_timestamp as number) < (a.start_timestamp as number))) problems.push("end_timestamp < start");
  return problems;
}

async function main() {
  const { realTeamB } = await import("@/services/teamB/client");
  const { realTeamA } = await import("@/services/teamA/client");
  const { classifyTeamBStreamEvent } = await import("@/services/teamB/streamEvents");
  const { mintServiceJwt, loadServiceJwtSigningConfigFromEnv } = await import("@/lib/serviceJwt");
  const cfg = loadServiceJwtSigningConfigFromEnv();
  const auth = { sub: "task6-contract-probe", workspace_id: st.wsId };
  const token = (aud: "team4b-query" | "team4a-ingestion", ws = st.wsId) =>
    mintServiceJwt(cfg, { sub: auth.sub, workspace_id: ws, scope: aud === "team4b-query" ? "query" : "ingest", aud });

  // ---- query (non-stream) through Team 4C's real client
  const q = await realTeamB.query({ query: "What is the Halvern Opal method?", session_id: null, retrieval_config: null, ...auth });
  const qProblems = q.source_attributions.flatMap((a) => checkAttribution(a as unknown as Record<string, unknown>));
  rec("query", "realTeamB.query response matches TeamBQueryResponse", typeof q.answer === "string" && UUID4.test(q.session_id) &&
    Array.isArray(q.source_attributions) && q.source_attributions.length > 0 && qProblems.length === 0 &&
    typeof q.retrieval_metadata === "object", { attributions: q.source_attributions.length, problems: qProblems, retrieval_metadata: q.retrieval_metadata });
  rec("query", "PDF attributions point to this workspace's PDFs with page numbers",
    q.source_attributions.every((a) => [st.pdfFileId, st.dupFileId].includes(a.document_id) && (a.page_number ?? 0) >= 1),
    q.source_attributions.map((a) => ({ doc: a.document_id === st.pdfFileId ? "pdf" : a.document_id === st.dupFileId ? "dup" : "OTHER", page: a.page_number })));

  // ---- raw query: exact top-level keys
  const raw = await fetch(`${BE}/api/v1/query`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${await token("team4b-query")}` },
    body: JSON.stringify({ query: "What is the Halvern Opal method?", session_id: null, retrieval_config: { document_ids: [st.pdfFileId] } }) });
  const rawBody = await raw.json();
  rec("query", "raw /api/v1/query top-level keys exactly {answer, session_id, source_attributions, retrieval_metadata}",
    raw.status === 200 && JSON.stringify(Object.keys(rawBody).sort()) === JSON.stringify(["answer", "retrieval_metadata", "session_id", "source_attributions"]),
    { status: raw.status, keys: Object.keys(rawBody), retrieval_metadata_keys: Object.keys(rawBody.retrieval_metadata ?? {}) });
  rec("query", "document_ids subset honoured (only the selected PDF cited)",
    rawBody.source_attributions.length > 0 && rawBody.source_attributions.every((a: { document_id: string }) => a.document_id === st.pdfFileId));

  // ---- YouTube attribution
  const yq = await realTeamB.query({ query: "कॉपी कंस्ट्रक्टर क्या है?", session_id: null, retrieval_config: { document_ids: [st.ytFileId] }, ...auth });
  const yProblems = yq.source_attributions.flatMap((a) => checkAttribution(a as unknown as Record<string, unknown>));
  rec("query", "YouTube attributions carry start/end timestamps and no page_number",
    yq.source_attributions.length > 0 && yProblems.length === 0 && yq.source_attributions.every((a) => a.document_id === st.ytFileId && a.page_number == null),
    yq.source_attributions.map((a) => ({ start: a.start_timestamp, end: a.end_timestamp })));

  // ---- raw stream: every line validated by Team 4C's own classifier
  const sres = await fetch(`${BE}/api/v1/query/stream`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${await token("team4b-query")}` },
    body: JSON.stringify({ query: "Who described the Halvern Opal method?", session_id: null, retrieval_config: null }) });
  const lines = (await sres.text()).split("\n").filter((l) => l.trim());
  const seq: string[] = []; let deltaText = ""; let done: Record<string, unknown> | null = null; const protocolErrors: string[] = [];
  for (const l of lines) {
    try {
      const c = classifyTeamBStreamEvent(JSON.parse(l));
      const ev = (c as { event?: { type: string; text?: string } }).event;
      seq.push(c.known ? ev!.type : `unknown:${(c as { type: string }).type}`);
      if (ev?.type === "delta") deltaText += ev.text;
      if (ev?.type === "done") done = ev as unknown as Record<string, unknown>;
    } catch (e) { protocolErrors.push(String(e)); }
  }
  const dProblems = done ? (done.source_attributions as Record<string, unknown>[]).flatMap(checkAttribution) : ["no done"];
  rec("stream", "NDJSON stream: deltas then exactly one terminal done; all lines pass classifyTeamBStreamEvent",
    sres.status === 200 && (sres.headers.get("content-type") ?? "").includes("ndjson") && protocolErrors.length === 0 &&
      seq.filter((t) => t === "done").length === 1 && seq[seq.length - 1] === "done" && seq.filter((t) => t === "delta").length > 0 && dProblems.length === 0,
    { status: sres.status, contentType: sres.headers.get("content-type"), events: seq.length, deltas: seq.filter((t) => t === "delta").length, last: seq[seq.length - 1], protocolErrors, dProblems,
      doneKeys: done ? Object.keys(done).sort() : null });
  rec("stream", "concatenated delta text equals done.answer", done !== null && deltaText === done.answer, { deltaChars: deltaText.length, doneChars: String(done?.answer ?? "").length });

  // ---- stream through Team 4C's real client + interruption
  const evTypes: string[] = [];
  for await (const ev of realTeamB.queryStream({ query: "What does the Halvern Opal method require?", session_id: null, retrieval_config: null, ...auth })) evTypes.push(ev.type);
  rec("stream", "realTeamB.queryStream yields delta... done", evTypes.length > 1 && evTypes[evTypes.length - 1] === "done", { types: [...new Set(evTypes)], count: evTypes.length });
  const ac = new AbortController(); let aborted = "none"; let seen = 0;
  try {
    for await (const ev of realTeamB.queryStream({ query: "Explain the Halvern Opal method step by step.", session_id: null, retrieval_config: null, ...auth, signal: ac.signal })) {
      seen++; if (ev.type === "delta") ac.abort();
    }
  } catch (e) { aborted = (e as Error).name; }
  const afterAbort = await realTeamB.query({ query: "What is the Halvern Opal method?", session_id: null, retrieval_config: null, ...auth });
  rec("stream", "client abort mid-stream ends cleanly; backend serves the next request", aborted === "AbortError" && afterAbort.source_attributions.length > 0, { aborted, eventsBeforeAbort: seen });

  // ---- sessions (seed / history / delete) through the real client
  const sid = randomUUID();
  const before = await realTeamB.hasSession(sid, auth);
  const seed = await realTeamB.seedSession(sid, [{ role: "user", content: "What is the Halvern Opal method?" }, { role: "assistant", content: "A fictional technique." }], auth);
  const afterSeed = await realTeamB.hasSession(sid, auth);
  const otherWs = await realTeamB.hasSession(sid, { sub: auth.sub, workspace_id: "000000000000000000000000" });
  const del = await realTeamB.deleteSession(sid, auth);
  const afterDel = await realTeamB.hasSession(sid, auth);
  rec("sessions", "hasSession / seedSession / deleteSession contract (and workspace-scoped)",
    before === false && seed.session_id === sid && seed.seeded === true && seed.turn_count === 1 && afterSeed === true && otherWs === false && del === true && afterDel === false,
    { before, seed, afterSeed, otherWorkspaceSees: otherWs, deleted: del, afterDel });

  // drop the live conversation's backend session so PHASE 2 exercises restoration (read-only Mongo lookup)
  const { createRequire } = await import("node:module");
  const mongoose = createRequire("D:/Accion-Project/integration/team4c/package.json")("mongoose");
  await mongoose.connect(envVal("MONGODB_URI")!, { serverSelectionTimeoutMS: 5000 });
  const conv = await mongoose.connection.db!.collection("conversations").findOne({ _id: new mongoose.Types.ObjectId(st.conversationId) }, { projection: { ragSessionId: 1 } });
  await mongoose.disconnect();
  const rag = conv?.ragSessionId as string | undefined;
  if (!process.env.SKIP_DROP) {
  const had = rag ? await realTeamB.hasSession(rag, auth) : null;
  const dropped = rag ? await realTeamB.deleteSession(rag, auth) : null;
  rec("sessions", "live conversation's backend session existed and was dropped (to test restoration in phase 2)", had === true && dropped === true, { had, dropped });
  }

  // ---- error contract (raw)
  const post = async (p: string, body: unknown, tok?: string, method = "POST") => {
    const r = await fetch(`${BE}${p}`, { method, headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await r.text(); let j: unknown = null; try { j = JSON.parse(t); } catch { /* not json */ }
    return { status: r.status, body: j, leaksTrace: /Traceback|File "|\.py"/.test(t) };
  };
  // a FRESH token per request: the backend rejects a replayed token (jti single use), as Team 4C's client expects
  const reused = await token("team4b-query");
  const firstUse = await post("/api/v1/query", { query: "What is the Halvern Opal method?" }, reused);
  const replay = await post("/api/v1/query", { query: "What is the Halvern Opal method?" }, reused);
  rec("errors", "replayed service token is rejected (first use 200, second use 401)", firstUse.status === 200 && replay.status === 401 && isEnvelope(replay.body), { first: firstUse.status, replay: replay.status });
  const cases: [string, Awaited<ReturnType<typeof post>>, number][] = [
    ["query without token", await post("/api/v1/query", { query: "x" }), 401],
    ["query with an ingestion-audience token", await post("/api/v1/query", { query: "x" }, await token("team4a-ingestion")), 403],
    ["query with an unknown field", await post("/api/v1/query", { query: "x", extra: 1 }, await token("team4b-query")), 422],
    ["query with non-UUIDv4 session_id", await post("/api/v1/query", { query: "x", session_id: "abc" }, await token("team4b-query")), 422],
    ["query with collection_filter (not allowed)", await post("/api/v1/query", { query: "x", retrieval_config: { collection_filter: ["c"] } }, await token("team4b-query")), 422],
    ["ingest without token", await post("/v1/ingest", { document_id: "d1", file_type: "pdf", file_url: "http://localhost:3000/x.pdf" }), 401],
    ["ingest with a query-audience token", await post("/v1/ingest", { document_id: "d1", file_type: "pdf", file_url: "http://localhost:3000/x.pdf" }, await token("team4b-query")), 403],
    ["ingest file_type mp4", await post("/v1/ingest", { document_id: "d1", file_type: "mp4", file_url: "http://localhost:3000/x.mp4" }, await token("team4a-ingestion")), 422],
    ["ingest from a non-allow-listed origin", await post("/v1/ingest", { document_id: "d1", file_type: "pdf", file_url: "https://evil.example/x.pdf" }, await token("team4a-ingestion")), 422],
    ["unknown ingest job", await post(`/v1/ingest/jobs/${randomUUID()}`, undefined, await token("team4a-ingestion"), "GET"), 404],
    ["seed with an invalid role", await post(`/api/v1/sessions/${randomUUID()}/seed`, { turns: [{ role: "system", content: "x" }] }, await token("team4b-query")), 422],
  ];
  for (const [name, r, want] of cases) rec("errors", `${name} -> ${want} with the {error:{code,message}} envelope, no internals`, r.status === want && isEnvelope(r.body) && !r.leaksTrace, { status: r.status, body: r.body });

  // ---- idempotent document delete through the real client (unknown id in this workspace)
  let delOk = false; try { await realTeamA.deleteDocument!(`unknown-${randomUUID().slice(0, 8)}`, auth); delOk = true; } catch (e) { delOk = false; }
  rec("ingest", "realTeamA.deleteDocument is idempotent for an unknown document", delOk);

  writeFileSync(outPath, JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error("script error:", e instanceof Error ? e.message.replace(/eyJ[\w.-]+/g, "REDACTED") : "unknown"); process.exit(1); });
