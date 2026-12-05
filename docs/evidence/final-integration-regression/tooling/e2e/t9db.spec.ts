import { test, type BrowserContext } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 9 — duplicate-upload protection against the PRODUCTION server. Synthetic account and fictional PDFs only.
 * Records statuses / counts / booleans only. Workspace IDs are written to db-workspaces.json for the read-only
 * database cross-check (db_verify.cjs). Workspaces are deleted at the end through the app.
 */
const OUT = process.env.T9_OUT!;
const FIX = process.env.T9_FIX!;
const PASSWORD = "E2E-test-password-1";
const U = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `e2e-t9db-${U}@example.test`;
type R = { id: string; check: string; result: "Passed" | "Failed" | "Observation"; detail?: unknown };
const results: R[] = [];
const wsIds: Record<string, string> = {};
const save = () => {
  fs.writeFileSync(path.join(OUT, "db-results.json"), JSON.stringify({ email: EMAIL, results }, null, 2));
  fs.writeFileSync(path.join(OUT, "db-workspaces.json"), JSON.stringify(wsIds, null, 2));
};
const rec = (id: string, check: string, ok: boolean | "Observation", detail?: unknown) => {
  results.push({ id, check, result: ok === "Observation" ? "Observation" : ok ? "Passed" : "Failed", detail });
  console.log(`${results[results.length - 1].result.padEnd(11)} ${id} ${check}`);
  save();
};
let ctx: BrowserContext;
type Up = { name: string; mimeType: string; buffer: Buffer };
const pdf = (name: string, sub = ""): Up => ({ name, mimeType: "application/pdf", buffer: fs.readFileSync(path.join(FIX, sub, name)) });
async function createWs(label: string) {
  const r = await ctx.request.post("/api/workspaces", { data: { name: `T9 ${label} ${U}`.slice(0, 60) } });
  const id = (await r.json()).id as string;
  wsIds[label] = id;
  save();
  return id;
}
async function upload(ws: string, file: Up, key = `${U}-${Math.random()}`) {
  const r = await ctx.request.post(`/api/workspaces/${ws}/files`, { multipart: { type: "pdf", uploadIdempotencyKey: key, file } });
  return { status: r.status(), body: await r.json().catch(() => ({})) };
}
const list = async (ws: string) => (await (await ctx.request.get(`/api/workspaces/${ws}/files`)).json()) as { id: string; originalName: string; status: string }[];

test.describe.configure({ mode: "serial" });
test.setTimeout(1_200_000);

test.beforeAll(async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
  const page = await ctx.newPage();
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t9 db");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/, { timeout: 60_000 });
  if (!page.url().endsWith("/dashboard")) {
    await page.getByLabel("Email").fill(EMAIL);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Log in" }).click();
    await page.waitForURL("/dashboard");
  }
});
test.afterAll(async () => { save(); await ctx?.close(); });

test("duplicate-upload protection", async () => {
  // DB1 repeated sequential submissions (distinct idempotency keys, so only the content hash can match)
  const a = await createWs("dup-seq");
  const s = [];
  for (let i = 0; i < 3; i++) s.push(await upload(a, i === 2 ? { ...pdf("velmora-notes.pdf"), name: "renamed-copy.pdf" } : pdf("velmora-notes.pdf")));
  const la = await list(a);
  rec("DB1", "Three sequential submissions of identical content (third under another name) -> one record; 201 then 200/200 reusedExisting",
    s[0].status === 201 && s[1].status === 200 && s[2].status === 200 && s.every((x) => x.body.id === s[0].body.id) && s[1].body.reusedExisting === true && la.length === 1,
    { statuses: s.map((x) => x.status), sameId: s.every((x) => x.body.id === s[0].body.id), reused: s.map((x) => x.body.reusedExisting ?? false), records: la.length, finalStatus: la[0]?.status });

  // DB2 same idempotency key twice (retry of one logical upload)
  const key = `${U}-same-key`;
  const k1 = await upload(a, pdf("orrin-notes.pdf"), key);
  const k2 = await upload(a, pdf("orrin-notes.pdf"), key);
  rec("DB2", "Retry with the same idempotency key reuses the record (201 then 200)", k1.status === 201 && k2.status === 200 && k1.body.id === k2.body.id && (await list(a)).length === 2,
    { statuses: [k1.status, k2.status], records: (await list(a)).length });

  // DB3 truly concurrent identical uploads (5 parallel requests, distinct keys)
  const c = await createWs("dup-concurrent");
  const par = await Promise.all([1, 2, 3, 4, 5].map((i) => upload(c, pdf("brasko-notes.pdf"), `${U}-par-${i}`)));
  await new Promise((r) => setTimeout(r, 2000));
  const lc = await list(c);
  rec("DB3", "Five simultaneous identical uploads create exactly one record (one 201; others 409 'in progress' or 200 reuse)",
    lc.length === 1 && par.filter((p) => p.status === 201).length === 1 && par.every((p) => [200, 201, 409].includes(p.status)),
    { statuses: par.map((p) => p.status).sort(), records: lc.length, finalStatus: lc[0]?.status });
  const again = await upload(c, pdf("brasko-notes.pdf"));
  rec("DB3b", "After the race settles, a further identical upload returns the single winner (200, reusedExisting)",
    again.status === 200 && again.body.id === lc[0]?.id && again.body.reusedExisting === true, { status: again.status });

  // DB4 same filename, different content
  const v = await upload(a, pdf("velmora-notes.pdf", "variant"));
  rec("DB4", "Same file name with different content -> separate record (201)", v.status === 201 && v.body.id !== s[0].body.id && (await list(a)).length === 3,
    { status: v.status, records: (await list(a)).length });

  // DB5 identical content in a different workspace
  const b = await createWs("dup-other-ws");
  const o = await upload(b, pdf("velmora-notes.pdf"));
  rec("DB5", "Identical content in a different workspace -> independent record (201)", o.status === 201 && o.body.id !== s[0].body.id && (await list(b)).length === 1 && (await list(a)).length === 3,
    { status: o.status, recordsB: (await list(b)).length, recordsA: (await list(a)).length });

  // DB6 delete then re-upload identical content -> a new record (the index does not block re-adding deleted content)
  const del = await ctx.request.delete(`/api/workspaces/${b}/files/${o.body.id}`);
  const afterDel = await list(b);
  const re = await upload(b, pdf("velmora-notes.pdf"));
  rec("DB6", "Delete, then re-upload the same content -> deleted record gone; new record created (201) and Ready",
    del.status() === 200 && afterDel.length === 0 && re.status === 201 && re.body.id !== o.body.id && re.body.status === "ready" && (await list(b)).length === 1,
    { deleteStatus: del.status(), recordsAfterDelete: afterDel.length, reuploadStatus: re.status, newId: re.body.id !== o.body.id, state: re.body.status });
  const delAgain = await ctx.request.delete(`/api/workspaces/${b}/files/${o.body.id}`);
  rec("DB6b", "Deleting the already-deleted record again -> 404 (no effect on the new record)", delAgain.status() === 404 && (await list(b)).length === 1, { status: delAgain.status() });

  // DB7 failed record: identical bad content is retried on the SAME record, never duplicated
  const f = await createWs("dup-failed");
  const bad: Up = { name: "broken-notes.pdf", mimeType: "application/pdf", buffer: Buffer.from(`not really a pdf ${U}\n`.repeat(20)) };
  const f1 = await upload(f, bad);
  const f2 = await upload(f, { ...bad, name: "broken-notes-again.pdf" });
  const lf = await list(f);
  rec("DB7", "Failed upload, then identical content again -> same record retried (200), still one record, still Failed (no false Ready)",
    f1.body.status === "failed" && f2.status === 200 && f2.body.id === f1.body.id && lf.length === 1 && lf[0].status === "failed",
    { first: `${f1.status}:${f1.body.status}`, second: `${f2.status}:${f2.body.status}`, records: lf.length });
  const retry = await ctx.request.post(`/api/workspaces/${f}/files/${f1.body.id}/retry`);
  rec("DB7b", "Explicit Retry on the failed record keeps one record and it stays Failed", (await list(f)).length === 1 && (await list(f))[0].status === "failed",
    { retryStatus: retry.status(), records: (await list(f)).length });
});

test("cleanup (synthetic workspaces created by this spec)", async () => {
  if (process.env.T9_DEFER_CLEAN) { const waitFor = path.join(OUT, "verified.flag"); for (let i = 0; i < 300 && !fs.existsSync(waitFor); i++) await new Promise((r) => setTimeout(r, 1000)); }
  const out: Record<string, number> = {};
  for (const [label, id] of Object.entries(wsIds)) out[label] = (await ctx.request.delete(`/api/workspaces/${id}`)).status();
  const gone: Record<string, number> = {};
  for (const [label, id] of Object.entries(wsIds)) gone[label] = (await ctx.request.get(`/api/workspaces/${id}`)).status();
  rec("CLEAN", "Synthetic workspaces deleted through the app (DELETE 200, then GET 404)", Object.values(out).every((x) => x === 200) && Object.values(gone).every((x) => x === 404), { deleteStatus: out, getAfter: gone });
});
