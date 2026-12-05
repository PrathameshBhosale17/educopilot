import { expect, test, type BrowserContext, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 8 — live checks on the final build (scratchpad). Dedupe (UI + API, incl. truly concurrent uploads),
 * reliability (reload during processing, concurrent ingestion of different files) and security probes
 * (cookie flags, headers, injection, error bodies). Records names/flags/statuses only — never values.
 */
const OUT = process.env.T8_OUT!;
const FIX = process.env.T8_FIX!;
const PASSWORD = "E2E-test-password-1";
const U = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `e2e-t8-${U}@example.test`;
type R = { id: string; area: string; check: string; result: "Passed" | "Failed" | "Observation"; detail?: unknown };
const results: R[] = [];
const save = () => fs.writeFileSync(path.join(OUT, "live-results.json"), JSON.stringify({ email: EMAIL, results }, null, 2));
const rec = (id: string, area: string, check: string, ok: boolean | "Observation", detail?: unknown) => {
  results.push({ id, area, check, result: ok === "Observation" ? "Observation" : ok ? "Passed" : "Failed", detail });
  console.log(`${results[results.length - 1].result.padEnd(11)} ${id} ${check}`);
  save();
};
let ctx: BrowserContext;
let page: Page;
const pdf = (name: string, sub = "") => ({ name, mimeType: "application/pdf", buffer: fs.readFileSync(path.join(FIX, sub, name)) });
async function createWs(name: string) {
  const r = await ctx.request.post("/api/workspaces", { data: { name } });
  return (await r.json()).id as string;
}
async function upload(ws: string, file: ReturnType<typeof pdf>, key = `${Math.random()}`) {
  const r = await ctx.request.post(`/api/workspaces/${ws}/files`, { multipart: { type: "pdf", uploadIdempotencyKey: key, file } });
  return { status: r.status(), body: await r.json().catch(() => ({})) };
}
const list = async (ws: string) => (await (await ctx.request.get(`/api/workspaces/${ws}/files`)).json()) as { id: string; originalName: string; status: string }[];

test.describe.configure({ mode: "serial" });
test.setTimeout(1_200_000);

test.beforeAll(async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
  page = await ctx.newPage();
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t8");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/, { timeout: 60_000 });
  rec("A0", "auth", "Sign-up lands on the dashboard (CSRF retry; no bounce to /login)", page.url().endsWith("/dashboard"), { url: new URL(page.url()).pathname });
  if (!page.url().endsWith("/dashboard")) {
    await page.getByLabel("Email").fill(EMAIL);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Log in" }).click();
    await page.waitForURL("/dashboard");
  }
});
test.afterAll(async () => { save(); await ctx?.close(); });

test("dedupe", async () => {
  const ws1 = await createWs(`T8 dedupe A ${U}`);
  const ws2 = await createWs(`T8 dedupe B ${U}`);
  const first = await upload(ws1, pdf("velmora-notes.pdf"));
  const again = await upload(ws1, { ...pdf("velmora-notes.pdf"), name: "velmora-renamed-copy.pdf" });
  rec("D1", "dedupe", "Identical content in the same workspace reuses the existing record (even under another name)",
    first.status === 201 && again.status === 200 && again.body.id === first.body.id && again.body.reusedExisting === true && (await list(ws1)).length === 1,
    { first: first.status, again: again.status, sameId: again.body.id === first.body.id, reusedExisting: again.body.reusedExisting, filesInWorkspace: (await list(ws1)).length });
  const variant = await upload(ws1, pdf("velmora-notes.pdf", "variant"));
  rec("D2", "dedupe", "Same file name with different content stays a separate file",
    variant.status === 201 && variant.body.id !== first.body.id && (await list(ws1)).length === 2, { status: variant.status, filesInWorkspace: (await list(ws1)).length });
  const other = await upload(ws2, pdf("velmora-notes.pdf"));
  rec("D3", "dedupe", "Identical content in a different workspace stays independent",
    other.status === 201 && other.body.id !== first.body.id && (await list(ws2)).length === 1, { status: other.status, filesInWs2: (await list(ws2)).length });
  // truly concurrent identical uploads into a fresh workspace
  const ws3 = await createWs(`T8 concurrent ${U}`);
  const parallel = await Promise.all([1, 2, 3].map((i) => upload(ws3, pdf("brasko-notes.pdf"), `par-${U}-${i}`)));
  await new Promise((r) => setTimeout(r, 2000));
  const files3 = await list(ws3);
  rec("D4", "dedupe", "Three simultaneous identical uploads create exactly one record (others reuse it or get 'in progress')",
    files3.length === 1 && parallel.filter((p) => p.status === 201).length === 1 && parallel.every((p) => [200, 201, 409].includes(p.status)),
    { statuses: parallel.map((p) => p.status), records: files3.length, finalStatus: files3[0]?.status });
  // UI: uploading the same file again shows one card and an "already here" toast
  await page.goto(`/workspace/${ws1}`);
  await page.getByRole("button", { name: "Add Material" }).first().click();
  await page.getByRole("dialog").locator('input[type="file"]').setInputFiles(path.join(FIX, "velmora-notes.pdf"));
  await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  const toast = page.getByText("Already in this workspace");
  await toast.waitFor({ timeout: 60_000 }).catch(() => undefined);
  await page.waitForTimeout(1000);
  const cards = await page.getByRole("button", { name: /^Delete velmora-notes\.pdf$/ }).count();
  await page.screenshot({ path: path.join(OUT, "D5-dedupe-ui.png") });
  rec("D5", "dedupe", "UI: re-uploading identical content shows 'Already in this workspace' and no extra card",
    (await toast.count()) > 0 && (await list(ws1)).length === 2 && cards === 2, { toastShown: (await toast.count()) > 0, velmoraCards: cards, filesInWorkspace: (await list(ws1)).length });
  // retrieval sanity: no duplicate chips for the deduplicated content
  const input = page.getByLabel("Chat message");
  await expect(input).toBeEnabled({ timeout: 60_000 });
  const rp = page.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 300_000 });
  await input.fill("Who charted the Velmora Tide cycle?");
  await page.getByRole("button", { name: "Send" }).click();
  const raw = (await (await rp).body()).toString("utf8");
  let cites: { fileId: string; location: number }[] = [];
  for (const line of raw.split("\n")) if (line.startsWith("data: ") && line.includes("data-citations")) cites = JSON.parse(line.slice(6)).data;
  const keys = cites.map((c) => `${c.fileId}:${c.location}`);
  rec("D6", "dedupe", "Answer citations contain no duplicated file/page pairs", new Set(keys).size === keys.length && cites.length > 0,
    { citations: cites.length, distinct: new Set(keys).size });
});

test("reliability", async () => {
  const ws = await createWs(`T8 reliability ${U}`);
  // concurrent ingestion of three different files
  const t0 = Date.now();
  const res = await Promise.all(["orrin-notes.pdf", "tamsk-notes.pdf", "brasko-notes.pdf"].map((f, i) => upload(ws, pdf(f), `cc-${U}-${i}`)));
  const files = await list(ws);
  rec("R1", "reliability", "Three different PDFs ingested concurrently all reach Ready",
    res.every((r) => r.status === 201 && r.body.status === "ready") && files.length === 3, { statuses: res.map((r) => `${r.status}:${r.body.status}`), seconds: (Date.now() - t0) / 1000 });
  // reload during processing (YouTube ingestion takes several seconds)
  await page.goto(`/workspace/${ws}`);
  await page.getByRole("button", { name: "Add Material" }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Add YouTube URL" }).click();
  await page.getByRole("dialog").getByLabel("YouTube URL").fill("https://www.youtube.com/watch?v=bSrm9RXwBaI");
  await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  await page.waitForTimeout(1500);
  await page.reload();
  const seen: string[] = [];
  for (let i = 0; i < 60; i++) {
    const yt = (await list(ws)).find((f) => f.originalName.includes("bSrm9RXwBaI"));
    if (yt) { seen.push(yt.status); if (yt.status === "ready" || yt.status === "failed") break; }
    await page.waitForTimeout(2000);
  }
  await page.reload();
  const ui = await page.locator("main").innerText();
  rec("R2", "reliability", "Reload during YouTube processing: the request still completes server-side and the material ends Ready (one record)",
    seen[seen.length - 1] === "ready" && (await list(ws)).filter((f) => f.originalName.includes("bSrm9RXwBaI")).length === 1 && /Ready/.test(ui),
    { statusesObserved: [...new Set(seen)], records: (await list(ws)).filter((f) => f.originalName.includes("bSrm9RXwBaI")).length });
  await page.screenshot({ path: path.join(OUT, "R2-reload-during-processing.png") });
});

test("security", async ({ browser }) => {
  // cookie flags (names + attributes only)
  const c = await ctx.cookies();
  const sess = c.find((x) => /session-token/.test(x.name));
  const csrf = c.find((x) => /csrf-token/.test(x.name));
  rec("S1", "security", "Session cookie is HttpOnly + SameSite=Lax (Secure/__Secure- prefix is applied by Auth.js on https only)",
    !!sess && sess.httpOnly && sess.sameSite === "Lax" && !!csrf && csrf.httpOnly,
    { session: sess && { name: sess.name, httpOnly: sess.httpOnly, sameSite: sess.sameSite, secure: sess.secure, path: sess.path },
      csrf: csrf && { name: csrf.name, httpOnly: csrf.httpOnly, sameSite: csrf.sameSite, secure: csrf.secure } });
  // headers
  const h = (await ctx.request.get("/dashboard")).headers();
  rec("S2", "security", "Security headers present; framework banner", !!h["content-security-policy"] && h["x-frame-options"] === "DENY" && h["x-content-type-options"] === "nosniff",
    { csp: !!h["content-security-policy"], xfo: h["x-frame-options"], xcto: h["x-content-type-options"], referrer: h["referrer-policy"], xPoweredBy: h["x-powered-by"] ?? null });
  // NoSQL-style injection on login (object instead of string) via the real credentials endpoint
  const anon = await browser.newContext({ baseURL: "http://localhost:3000" });
  const csrfTok = (await (await anon.request.get("/api/auth/csrf")).json()).csrfToken;
  const inj = await anon.request.post("/api/auth/callback/credentials", { form: { csrfToken: csrfTok, "email[$ne]": "x", "password[$ne]": "x", json: "true" }, maxRedirects: 0 });
  const injSession = await (await anon.request.get("/api/auth/session")).json().catch(() => null);
  const injObj = await anon.request.post("/api/auth/signup", { data: { name: "x", email: { $ne: null }, password: { $gt: "" }, confirmPassword: { $gt: "" } } });
  rec("S3", "security", "Operator-injection payloads on login and sign-up do not authenticate or create accounts",
    !injSession?.user && [400, 429].includes(injObj.status()), { loginStatus: inj.status(), authenticated: !!injSession?.user, signupStatus: injObj.status() });
  await anon.close();
  // stored XSS attempt in a workspace name is rendered as text
  let dialog = false;
  page.on("dialog", async (d) => { dialog = true; await d.dismiss(); });
  const xssName = `<img src=x onerror=alert(1)> T8 ${U}`.slice(0, 60);
  const ws = await createWs(xssName);
  await page.goto("/dashboard");
  await page.waitForTimeout(1500);
  await page.goto(`/workspace/${ws}`);
  await page.waitForTimeout(1500);
  const injectedImg = await page.locator('img[src="x"]').count();
  rec("S4", "security", "A workspace name containing HTML is shown as text (no script execution)", !dialog && injectedImg === 0 && (await page.getByText(xssName.slice(0, 20)).count()) > 0,
    { dialogFired: dialog, injectedImgElements: injectedImg });
  // error bodies do not leak internals
  const probes = [await ctx.request.get("/api/workspaces/not-an-id"), await ctx.request.post(`/api/workspaces/${ws}/files`, { multipart: { type: "bogus" } }),
    await ctx.request.post("/api/chat", { data: { nonsense: true } })];
  const bodies = await Promise.all(probes.map((p) => p.text()));
  rec("S5", "security", "Error responses are short fixed messages without stack traces or internal paths",
    bodies.every((b) => !/at \w+ \(|node_modules|D:\\|mongodb:\/\/|Error:/.test(b) && b.length < 300), probes.map((p, i) => ({ status: p.status(), body: bodies[i].slice(0, 100) })));
});
