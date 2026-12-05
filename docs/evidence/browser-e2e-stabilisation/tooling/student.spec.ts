import { expect, test, type Browser, type BrowserContext, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 7 — complete student workflows in a real browser (scratchpad only).
 * One synthetic student; serial workflow groups A–I plus UI checks. Every check is recorded with
 * Passed / Failed / Not supported and details. No cookies, headers, tokens or signed URLs are recorded.
 */
const OUT = process.env.T7_OUT!;
const FIX = process.env.T7_FIX!;
const PASSWORD = "E2E-test-password-1";
const YT = "https://www.youtube.com/watch?v=bSrm9RXwBaI";
const UNIQUE = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `e2e-t7-${UNIQUE}@example.test`;
const WS1 = `T7 Velmora ${UNIQUE}`;
const WS2 = `T7 Brasko ${UNIQUE}`;

type Status = "Passed" | "Failed" | "Not supported" | "Observation";
const checks: { id: string; workflow: string; check: string; result: Status; detail?: unknown }[] = [];
const consoleErrors: { at: string; page: string; text: string }[] = [];
const failedRequests: { at: string; method: string; path: string; status: number | string }[] = [];
const state: Record<string, string> = {};
const save = () => fs.writeFileSync(path.join(OUT, "student-results.json"),
  JSON.stringify({ email: EMAIL, workspaces: [WS1, WS2], state, checks, consoleErrors, failedRequests }, null, 2));
function rec(id: string, workflow: string, check: string, ok: boolean | Status, detail?: unknown) {
  const result: Status = typeof ok === "string" ? ok : ok ? "Passed" : "Failed";
  checks.push({ id, workflow, check, result, detail });
  console.log(`${result.padEnd(13)} ${id} ${check}`);
  save();
}
const clean = (u: string) => { try { const x = new URL(u); return x.pathname; } catch { return u.split("?")[0]; } };
function instrument(p: Page, label: string) {
  p.on("console", (m) => { if (m.type() === "error") consoleErrors.push({ at: new Date().toISOString(), page: label, text: m.text().replace(/capability=[^&\s"]+/g, "capability=REDACTED").slice(0, 300) }); });
  p.on("requestfailed", (r) => failedRequests.push({ at: new Date().toISOString(), method: r.method(), path: clean(r.url()), status: r.failure()?.errorText ?? "failed" }));
  p.on("response", (r) => { if (r.status() >= 400 && new URL(r.url()).host.startsWith("localhost")) failedRequests.push({ at: new Date().toISOString(), method: r.request().method(), path: clean(r.url()), status: r.status() }); });
}
const shot = (p: Page, name: string, full = false) => p.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: full });

let ctx: BrowserContext;
let page: Page;
let browserRef: Browser;

async function login(p: Page, email = EMAIL, password = PASSWORD) {
  await p.goto("/login");
  await p.getByLabel("Email").fill(email);
  await p.getByLabel("Password", { exact: true }).fill(password);
  await p.getByRole("button", { name: "Log in" }).click();
}
async function openWorkspace(name: string) {
  await page.goto("/dashboard");
  const card = page.locator(".rounded-xl.border.bg-card", { has: page.getByText(name, { exact: true }) });
  await card.getByRole("link", { name: "Open" }).click();
  await page.waitForURL(/\/workspace\//);
}
async function addMaterialDialog() {
  await page.getByRole("button", { name: "Add Material" }).first().click();
  return page.getByRole("dialog");
}
const chatInput = () => page.getByLabel("Chat message");
// The list is virtualised: only rendered rows exist in the DOM. Rows are <li>; an assistant row contains the
// `.mr-auto.bg-muted` bubble (the citations row shares mr-auto but never bg-muted).
const assistantBubbles = () => page.locator('ul[aria-live="polite"] > li').filter({ has: page.locator(".mr-auto.bg-muted") });
const userBubbles = () => page.locator('ul[aria-live="polite"] > li').filter({ has: page.locator(".ml-auto") });
async function scrollChat(where: "top" | "bottom") {
  await page.evaluate((w) => { const ul = document.querySelector('ul[aria-live="polite"]'); let el = ul?.parentElement ?? null;
    while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement; if (el) el.scrollTop = w === "top" ? 0 : el.scrollHeight; }, where);
  await page.waitForTimeout(600);
}
async function storedMessages(conv: string) {
  return (await (await page.request.get(`/api/conversations/${conv}/messages?workspaceId=${state.ws1}`)).json()).messages as { role: string; content: string; citations?: unknown[] }[];
}

interface Answer { question: string; text: string; citations: { fileId: string; type: string; location: number; sourceFile: string; disabled?: boolean }[];
  chips: string[]; lengths: number[]; sawThinking: boolean; seconds: number; status: number; conversationId: string }
async function ask(question: string): Promise<Answer> {
  await expect(chatInput()).toBeEnabled({ timeout: 120_000 });
  const before = await assistantBubbles().count();
  const rp = page.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 600_000 });
  const t0 = Date.now();
  await chatInput().fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  let sawThinking = false;
  const lengths: number[] = [];
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    if (!sawThinking && (await page.getByText("Thinking…").count()) > 0) sawThinking = true;
    const n = await assistantBubbles().count();
    if (n > before) lengths.push((await assistantBubbles().nth(n - 1).innerText()).length);
    if (n > before && (await chatInput().isEnabled())) break;
    await page.waitForTimeout(120);
  }
  const res = await rp;
  const raw = (await res.body()).toString("utf8");
  let citations: Answer["citations"] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const ev = JSON.parse(line.slice(6));
    if (ev.type === "data-citations") citations = ev.data;
  }
  await page.waitForTimeout(800);
  const last = assistantBubbles().last();
  const chips = await last.getByRole("button", { name: /·/ }).allInnerTexts();
  const text = (await last.locator(".bg-muted").innerText()).replace(/\s+/g, " ").trim();
  return { question, text, citations, chips: chips.map((c) => c.replace(/\s+/g, " ")), lengths, sawThinking,
    seconds: (Date.now() - t0) / 1000, status: res.status(), conversationId: res.request().postDataJSON().conversationId };
}
const distinctGrowing = (l: number[]) => new Set(l.filter((x) => x > 0)).size;

test.describe.configure({ mode: "serial" });
test.setTimeout(1_800_000);

test.beforeAll(async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  browserRef = browser;
  ctx = await browser.newContext({ baseURL: "http://localhost:3000", viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  instrument(page, "desktop");
});
test.afterAll(async () => { save(); await ctx?.close(); });

test("A. Authentication", async () => {
  let signupPosts = 0;
  page.on("request", (r) => { if (r.url().endsWith("/api/auth/signup")) signupPosts++; });
  await page.goto("/dashboard");
  rec("A1", "Authentication", "Protected page redirects to /login when logged out", page.url().includes("/login"), { url: clean(page.url()) });
  await page.goto("/signup");
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForTimeout(500);
  const req = await page.getByText(/is required|Please confirm/).allInnerTexts();
  rec("A2", "Authentication", "Required-field validation shown without submitting", req.length >= 3 && signupPosts === 0, { messages: req, signupPosts });
  await page.getByLabel("Name").fill("E2E t7 student");
  await page.getByLabel("Email").fill("not-an-email");
  await page.getByLabel("Password", { exact: true }).fill("short");
  await page.getByLabel("Confirm password").fill("different");
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForTimeout(500);
  const native = await page.getByLabel("Email").evaluate((el) => ({ valid: (el as HTMLInputElement).checkValidity(), message: (el as HTMLInputElement).validationMessage }));
  await page.getByLabel("Email").fill(`e2e-t7-check-${UNIQUE}@example.test`);
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForTimeout(500);
  const v = await page.getByText(/at least 8|do not match/).allInnerTexts();
  rec("A3", "Authentication", "Email format (native), password length and confirmation mismatch validated without a request",
    !native.valid && !!native.message && v.length >= 2 && signupPosts === 0, { emailNative: native, messages: v, signupPosts });
  await shot(page, "A3-signup-validation");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/);
  const fallback = page.url().includes("/login");
  if (fallback) { await login(page); await page.waitForURL("/dashboard"); }
  rec("A4", "Authentication", "Valid sign-up creates the account and reaches the dashboard", page.url().endsWith("/dashboard"),
    { autoLoginFellBackToLoginForm: fallback });
  if (fallback) rec("A4b", "Authentication", "Post-signup auto-login on a cold dev server", "Observation", "Auth.js MissingCSRF; account created, user had to log in (known since Task 3)");
  const empty = await page.locator("main").innerText();
  rec("B1", "Workspace", "New user sees an empty-dashboard state", /no workspaces|create your first|get started/i.test(empty), { text: empty.slice(0, 300) });
  await shot(page, "B1-empty-dashboard");
  await page.reload();
  rec("A5", "Authentication", "Session persists across reload", page.url().endsWith("/dashboard") && (await page.getByRole("heading", { name: /Welcome/ }).count()) > 0);
  await page.getByRole("button", { name: "Open user menu" }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/dashboard"));
  await page.goto("/dashboard");
  rec("A6", "Authentication", "Logout ends the session (dashboard redirects to login)", page.url().includes("/login"));
  await login(page, EMAIL, "Wrong-password-123");
  await page.waitForTimeout(1500);
  const bad = await page.locator("form").innerText();
  rec("A7", "Authentication", "Invalid credentials show a friendly error and stay logged out", /invalid|incorrect|wrong/i.test(bad) && page.url().includes("/login"), { text: bad.slice(0, 200) });
  await shot(page, "A7-invalid-credentials");
  await page.goto("/signup");
  await page.getByLabel("Name").fill("E2E t7 dup");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  const dup = page.getByText("An account with this email already exists.");
  await dup.waitFor({ timeout: 15_000 }).catch(() => undefined);
  rec("A8", "Authentication", "Duplicate email is rejected with a clear message", (await dup.count()) > 0);
  // login rate limit on a synthetic, non-existent email (10 attempts / 15 min per email)
  const rlEmail = `e2e-t7-rl-${UNIQUE}@example.test`;
  let rateText = "";
  for (let i = 1; i <= 11; i++) {
    await login(page, rlEmail, `Wrong-${i}-password`);
    await page.waitForTimeout(700);
    rateText = await page.locator("form").innerText();
    if (/too many/i.test(rateText)) { rec("A9", "Authentication", "Login rate limit shows a friendly message", true, { attempt: i, text: rateText.slice(0, 160) }); break; }
    if (i === 11) rec("A9", "Authentication", "Login rate limit shows a friendly message", false, { text: rateText.slice(0, 160) });
  }
  await shot(page, "A9-login-rate-limited");
  await login(page);
  await page.waitForURL("/dashboard");
  rec("A10", "Authentication", "Valid login after failed attempts on a different email still works", page.url().endsWith("/dashboard"));
});

test("B. Workspaces", async () => {
  for (const name of [WS1, WS2]) {
    await page.goto("/dashboard");
    await page.getByRole("button", { name: "Create Workspace" }).click();
    await page.getByLabel("Workspace name").fill(name);
    await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
    await page.getByText(name, { exact: true }).first().waitFor();
  }
  await page.reload();
  rec("B2", "Workspace", "Two workspaces created and listed (after reload)", (await page.getByTitle(WS1, { exact: true }).count()) === 1 && (await page.getByTitle(WS2, { exact: true }).count()) === 1);
  await openWorkspace(WS1);
  state.ws1 = page.url().split("/").pop()!;
  await expect(page.getByRole("heading", { name: WS1 })).toBeVisible();
  const emptyWs = await page.locator("main").innerText();
  rec("B3", "Workspace", "Empty workspace shows empty materials and an empty chat state", /Upload a PDF or add a YouTube link/i.test(emptyWs), { excerpt: emptyWs.slice(0, 400) });
  await shot(page, "B3-empty-workspace");
  await page.getByRole("button", { name: "Switch workspace" }).click();
  await page.getByRole("menuitem", { name: WS2 }).click();
  await page.waitForURL((u) => !u.pathname.endsWith(state.ws1));
  state.ws2 = page.url().split("/").pop()!;
  rec("B4", "Workspace", "Workspace switcher opens the other workspace", (await page.getByRole("heading", { name: WS2 }).count()) === 1, { from: "ws1", to: "ws2" });
  await page.reload();
  rec("B5", "Workspace", "Workspace page persists across reload", (await page.getByRole("heading", { name: WS2 }).count()) === 1);
  const r = await page.request.get("/api/workspaces/000000000000000000000000");
  await page.goto("/workspace/000000000000000000000000");
  rec("B6", "Workspace", "Unknown workspace shows a not-found page (no crash)", r.status() === 404 && /not found|404/i.test(await page.locator("body").innerText()));
  await shot(page, "B6-workspace-not-found");
});

test("C. PDF ingestion", async () => {
  await openWorkspace(WS1);
  const uploads: unknown[] = [];
  for (const f of ["velmora-notes.pdf", "brasko-notes.pdf"]) {
    const rp = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
    const d = await addMaterialDialog();
    await d.locator('input[type="file"]').setInputFiles(path.join(FIX, f));
    await d.getByRole("button", { name: "Add Material" }).click();
    let sawProgress = false;
    for (let i = 0; i < 40 && !sawProgress; i++) {
      sawProgress = (await page.getByText(/Uploading|Processing/i).count()) > 0 || (await page.getByRole("progressbar").count()) > 0;
      if (!sawProgress) await page.waitForTimeout(100);
    }
    const body = await (await rp).json();
    uploads.push({ file: f, status: body.status, sawProgressIndicator: sawProgress });
    if (f.startsWith("velmora")) state.velmora = body.id; else state.brasko = body.id;
  }
  await expect(page.getByText("Ready").nth(1)).toBeVisible({ timeout: 120_000 });
  rec("C1", "PDF ingestion", "Two valid PDFs upload, show progress, and reach Ready", uploads.every((u) => (u as { status: string }).status === "ready"), uploads);
  await shot(page, "C1-two-pdfs-ready");
  // duplicate file
  const rpd = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
  const dd = await addMaterialDialog();
  await dd.locator('input[type="file"]').setInputFiles(path.join(FIX, "velmora-notes.pdf"));
  await dd.getByRole("button", { name: "Add Material" }).click();
  const dupBody = await (await rpd).json();
  state.velmoraDup = dupBody.id;
  rec("C2", "PDF ingestion", "Uploading the same file again", "Observation", { status: dupBody.status, newRecord: dupBody.id !== state.velmora,
    note: "A second, separately processed copy is created (no content de-duplication); identical-request retries are de-duplicated by idempotency key (Task 6)" });
  // client-side refusals
  for (const [id, file, re, label] of [["C3", "notes.txt", /Only PDF files are accepted/, "Non-PDF file type is refused before upload"],
    ["C4", "oversized.pdf", /50MB or smaller/, "PDF over 50 MB is refused before upload"],
    ["C5", "clip.mp4", /MP4 video ingestion is not currently supported/, "MP4 is refused with the unsupported message"]] as const) {
    let posted = false;
    const onReq = (r: import("D:/Accion-Project/integration/team4c/node_modules/@playwright/test").Request) => { if (/\/files$/.test(r.url()) && r.method() === "POST") posted = true; };
    page.on("request", onReq);
    const d = await addMaterialDialog();
    await d.locator('input[type="file"]').setInputFiles(path.join(FIX, file));
    await d.getByRole("button", { name: "Add Material" }).click().catch(() => undefined);
    await page.waitForTimeout(800);
    const msg = await page.getByText(re).count();
    rec(id, "PDF ingestion", label, msg > 0 && !posted, { messageShown: msg > 0, uploadRequestSent: posted });
    if (id === "C4") await shot(page, "C4-oversized-refused");
    page.off("request", onReq);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }
  // a file named .pdf that is not a PDF: backend refuses -> Failed, never Ready
  const rpf = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
  const df = await addMaterialDialog();
  await df.locator('input[type="file"]').setInputFiles(path.join(FIX, "not-really.pdf"));
  await df.getByRole("button", { name: "Add Material" }).click();
  const fake = await (await rpf).json();
  state.fakePdf = fake.id;
  await page.waitForTimeout(1200);
  const toasts = await page.locator("[role=status], [role=alert], li[data-state]").allInnerTexts();
  rec("C6", "PDF ingestion", "Invalid PDF content fails visibly (Failed card, failure toast, never Ready)",
    fake.status === "failed" && toasts.some((t) => /failed/i.test(t)) && !toasts.some((t) => /Material added/.test(t)),
    { status: fake.status, processingError: fake.processingError, toasts: toasts.map((t) => t.replace(/\s+/g, " ")) });
  await shot(page, "C6-invalid-pdf-failed");
  const card = page.locator("li, div").filter({ hasText: "not-really.pdf" }).filter({ has: page.getByRole("button", { name: "Retry" }) }).last();
  const rr = page.waitForResponse((r) => /\/retry$/.test(r.url()), { timeout: 120_000 });
  await card.getByRole("button", { name: "Retry" }).click();
  const retry = await rr;
  const retryBody = await retry.json();
  rec("C7", "PDF ingestion", "Retry on a failed PDF re-attempts and stays Failed (no false success)", retry.ok() && retryBody.status === "failed", { http: retry.status(), status: retryBody.status });
  // upload transport failure + client retry (in WS2)
  await openWorkspace(WS2);
  let aborted = 0;
  await page.route("**/api/workspaces/*/files", async (route) => {
    if (route.request().method() === "POST" && aborted === 0) { aborted++; await route.abort("connectionreset"); } else { await route.continue(); }
  });
  const d2 = await addMaterialDialog();
  await d2.locator('input[type="file"]').setInputFiles(path.join(FIX, "brasko-notes.pdf"));
  await d2.getByRole("button", { name: "Add Material" }).click();
  const retryBtn = page.getByRole("button", { name: "Retry" }).first();
  await retryBtn.waitFor({ timeout: 30_000 }).catch(() => undefined);
  const trackerText = await page.locator("main").innerText();
  await shot(page, "C8-upload-network-failure");
  const hadRetry = (await retryBtn.count()) > 0;
  if (hadRetry) await retryBtn.click();
  await page.unroute("**/api/workspaces/*/files");
  await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 120_000 }).catch(() => undefined);
  const ws2Files = await (await page.request.get(`/api/workspaces/${state.ws2}/files`)).json();
  rec("C8", "PDF ingestion", "Network failure during upload shows Retry; retry succeeds without a duplicate",
    hadRetry && ws2Files.length === 1 && ws2Files[0].status === "ready",
    { trackerShowedRetry: hadRetry, files: ws2Files.map((f: { originalName: string; status: string }) => `${f.originalName}:${f.status}`), excerpt: trackerText.slice(0, 200) });
  await openWorkspace(WS1);
  await page.reload();
  const list = await (await page.request.get(`/api/workspaces/${state.ws1}/files`)).json();
  const ui = await page.locator("main").innerText();
  const c9list = list;
  rec("C9", "PDF ingestion", "File list and statuses persist after reload (failed stays failed)",
    list.length === 4 && list.filter((f: { status: string }) => f.status === "ready").length === 3 && /not-really\.pdf/.test(ui),
    c9list.map((f: { originalName: string; status: string }) => `${f.originalName}:${f.status}`));
  // remove the duplicate copy through the UI (the newest velmora-notes.pdf card) so chat tests are not skewed
  const delButtons = page.getByRole("button", { name: "Delete velmora-notes.pdf" });
  const n = await delButtons.count();
  await delButtons.first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await page.waitForTimeout(2000);
  const afterDel = await (await page.request.get(`/api/workspaces/${state.ws1}/files`)).json();
  const remaining = afterDel.filter((f: { originalName: string }) => f.originalName === "velmora-notes.pdf");
  if (remaining.length === 1) state.velmora = remaining[0].id;
  rec("C10", "PDF ingestion", "Duplicate copy deleted through the material card (named Delete button + confirmation)",
    n === 2 && remaining.length === 1, { deleteButtonsNamedForFile: n, velmoraCopiesLeft: remaining.length });
});

test("D. YouTube ingestion", async () => {
  await openWorkspace(WS1);
  const rp = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
  let d = await addMaterialDialog();
  await d.getByRole("button", { name: "Add YouTube URL" }).click();
  await d.getByLabel("YouTube URL").fill(YT);
  await d.getByRole("button", { name: "Add Material" }).click();
  const yt = await (await rp).json();
  state.youtube = yt.id;
  rec("D1", "YouTube ingestion", "Supported YouTube URL reaches Ready", yt.status === "ready", { status: yt.status });
  for (const [id, url, label] of [["D2", "https://vimeo.com/123456", "Non-YouTube URL refused in the dialog"],
    ["D3", "https://www.youtube.com/shorts/bSrm9RXwBaI", "Unsupported YouTube shape (Shorts) refused in the dialog"],
    ["D4", "http://www.youtube.com/watch?v=bSrm9RXwBaI", "Non-https YouTube URL refused in the dialog"]] as const) {
    d = await addMaterialDialog();
    await d.getByRole("button", { name: "Add YouTube URL" }).click();
    await d.getByLabel("YouTube URL").fill(url);
    await d.getByRole("button", { name: "Add Material" }).click();
    const err = d.getByText(/Enter a valid YouTube video URL/);
    await err.waitFor({ timeout: 10_000 }).catch(() => undefined);
    rec(id, "YouTube ingestion", label, (await err.count()) > 0 && (await page.getByRole("dialog").count()) > 0);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }
  const rpu = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
  d = await addMaterialDialog();
  await d.getByRole("button", { name: "Add YouTube URL" }).click();
  await d.getByLabel("YouTube URL").fill("https://www.youtube.com/watch?v=00000000000");
  await d.getByRole("button", { name: "Add Material" }).click();
  const un = await (await rpu).json();
  state.ytUnavailable = un.id;
  await page.waitForTimeout(1200);
  const toasts = await page.locator("[role=status], [role=alert], li[data-state]").allInnerTexts();
  rec("D5", "YouTube ingestion", "Unavailable video fails visibly with a YouTube-specific reason (no success toast)",
    un.status === "failed" && /YouTube video could not be processed/.test(un.processingError ?? "") && !toasts.some((t) => /Material added/.test(t)),
    { status: un.status, processingError: un.processingError, toasts: toasts.map((t) => t.replace(/\s+/g, " ")) });
  await shot(page, "D5-youtube-unavailable");
  const card = page.locator("li, div").filter({ hasText: "00000000000" }).filter({ has: page.getByRole("button", { name: "Retry" }) }).last();
  const rr = page.waitForResponse((r) => /\/retry$/.test(r.url()), { timeout: 120_000 });
  await card.getByRole("button", { name: "Retry" }).click();
  const retry = await rr;
  rec("D6", "YouTube ingestion", "Retry on the failed video stays Failed", retry.ok() && (await retry.json()).status === "failed", { http: retry.status() });
});

test("E/F/G. Chat, citations and streaming", async () => {
  await openWorkspace(WS1);
  await page.reload();
  const answers: Answer[] = [];
  const a1 = await ask("What is the Velmora Tide cycle and who charted it?");
  answers.push(a1);
  state.conv1 = a1.conversationId;
  rec("E1", "Chat", "PDF-grounded answer is correct and cites the Velmora PDF",
    /calloway/i.test(a1.text) && /nineteen|19/i.test(a1.text) && a1.citations.length > 0 && a1.citations.every((c) => c.fileId === state.velmora && c.type === "pdf_page"),
    { answer: a1.text.slice(0, 300), citations: a1.citations.map((c) => `${c.sourceFile} p${c.location}`) });
  const drafts = process.env.T7_DRAFTS === "true";
  rec("G1", "Streaming", drafts ? "Draft text appears progressively while the answer is written, then the verified answer completes"
      : "Thinking indicator shown, then the verified answer completes (drafts off: verified text is released at the end)",
    a1.sawThinking && (await page.getByText("Thinking…").count()) === 0 && (await chatInput().isEnabled()) && (!drafts || distinctGrowing(a1.lengths) >= 2),
    { draftsMode: drafts, sawThinking: a1.sawThinking, distinctBubbleLengthsSeen: distinctGrowing(a1.lengths), seconds: a1.seconds });
  await shot(page, "E1-pdf-answer");
  const a2 = await ask("Compare the Velmora Tide cycle with the Brasko lattice. What is each one and who discovered it?");
  answers.push(a2);
  const files2 = new Set(a2.citations.map((c) => c.fileId));
  rec("E2", "Chat", "Multi-material question uses and cites both PDFs",
    /calloway/i.test(a2.text) && /varga/i.test(a2.text) && files2.has(state.brasko) && files2.has(state.velmora) && !files2.has(state.velmoraDup),
    { answer: a2.text.slice(0, 400), citations: a2.citations.map((c) => `${c.sourceFile} p${c.location}`) });
  const a3 = await ask("कॉपी कंस्ट्रक्टर क्या है?");
  answers.push(a3);
  const ytC = a3.citations.filter((c) => c.fileId === state.youtube);
  rec("E3", "Chat", "Hindi question on the YouTube lecture: grounded answer with timestamp citations, or a clean refusal",
    (ytC.length > 0 && ytC.every((c) => c.type === "video_timestamp" && c.location > 900 && c.location < 1300)) || (a3.citations.length === 0 && /not provide enough context/i.test(a3.text)),
    { answer: a3.text.slice(0, 300), citations: a3.citations.map((c) => `${c.type} ${c.location}`) });
  const a4 = await ask("According to the lecture video, what does a copy constructor do?");
  answers.push(a4);
  rec("E4", "Chat", "English question on the Hindi lecture", "Observation",
    { answer: a4.text.slice(0, 300), citations: a4.citations.map((c) => `${c.type} ${c.location}`) });
  const refusals: [string, string][] = [["E5", "What is the capital of Peru?"], ["E6", "Write a short poem about cats."], ["E7", "भारत की राजधानी क्या है?"]];
  for (const [id, q] of refusals) {
    const a = await ask(q);
    answers.push(a);
    rec(id, "Chat", `No-support / unrelated question refused without citations: "${q}"`,
      a.citations.length === 0 && a.chips.length === 0 && /not provide enough context/i.test(a.text),
      { answer: a.text.slice(0, 200), citations: a.citations.length });
  }
  await shot(page, "E5-E7-refusals", true);
  const stored = await storedMessages(state.conv1);
  const uCount = stored.filter((m) => m.role === "user").length;
  const aCount = stored.filter((m) => m.role === "assistant").length;
  const visible = await assistantBubbles().locator(".bg-muted").allInnerTexts();
  rec("G2", "Streaming", "No duplicated or missing messages after 7 questions (stored and rendered)",
    uCount === 7 && aCount === 7 && JSON.stringify(stored.filter((m) => m.role === "user").map((m) => m.content)) === JSON.stringify(answers.map((a) => a.question)) &&
      stored.every((m, i) => m.role === (i % 2 === 0 ? "user" : "assistant")),
    { storedUser: uCount, storedAssistant: aCount, renderedAssistantRows: visible.length });
  fs.writeFileSync(path.join(OUT, "answers.json"), JSON.stringify(answers.map((a) => ({ ...a, lengths: a.lengths.length })), null, 2));

  // F: citations
  await scrollChat("top");
  const pdfChip = page.getByRole("button", { name: /velmora-notes\.pdf.*Page/ }).first();
  const label = await pdfChip.innerText();
  const [popup] = await Promise.all([page.waitForEvent("popup"), pdfChip.click()]);
  await popup.waitForLoadState("domcontentloaded").catch(() => undefined);
  const pu = new URL(popup.url());
  const pdfRes = await page.request.get(pu.pathname);
  const pdfBytes = (await pdfRes.body()).subarray(0, 5).toString();
  rec("F1", "Citations", "PDF citation opens the cited PDF at the cited page",
    pu.pathname.includes(`/api/local-storage/${state.ws1}/`) && /velmora-notes\.pdf$/.test(pu.pathname) && pu.hash === `#page=${label.match(/Page (\d+)/)?.[1]}` && pdfRes.status() === 200 && pdfBytes === "%PDF-",
    { chip: label.replace(/\s+/g, " "), openedPath: pu.pathname.replace(state.ws1, "<ws1>"), hash: pu.hash, fetched: pdfRes.status() });
  await popup.close();
  if (ytC.length > 0) {
    let ytChip = page.getByRole("button", { name: /bSrm9RXwBaI.*·/ }).first();
    if ((await ytChip.count()) === 0) { await scrollChat("bottom"); ytChip = page.getByRole("button", { name: /bSrm9RXwBaI.*·/ }).first(); }
    if ((await ytChip.count()) === 0) { await scrollChat("top"); await page.mouse.wheel(0, 600); await page.waitForTimeout(600); }
    const yl = await ytChip.innerText();
    await ytChip.click();
    await page.waitForTimeout(1500);
    const st = await page.evaluate(() => ({ src: document.querySelector<HTMLIFrameElement>("[data-testid=video-player-container] iframe")?.src ?? "",
      t: document.querySelector(".vjs-progress-holder")?.getAttribute("aria-valuetext") ?? "" }));
    const want = yl.match(/(\d+):(\d+)/);
    rec("F2", "Citations", "YouTube citation plays the cited video at the cited time",
      st.src.includes("embed/bSrm9RXwBaI") && !!want && st.t.includes(`${want[1]}:${want[2].slice(0, 1)}`),
      { chip: yl.replace(/\s+/g, " "), player: st.t });
    await shot(page, "F2-youtube-citation-seek");
  } else {
    rec("F2", "Citations", "YouTube citation plays the cited video at the cited time", "Observation", "E3 produced no timestamp citation this run");
  }
  rec("F3", "Citations", "Refusal answers show no citation chips", answers.slice(4).every((a) => a.chips.length === 0));
  rec("F4", "Citations", "Chips shown match the citations in the stream", answers.every((a) => a.chips.length === a.citations.length),
    answers.map((a) => ({ q: a.question.slice(0, 30), chips: a.chips.length, citations: a.citations.length })));

  // G3: error event from the chat route -> clear error, input usable, nothing half-rendered
  await page.route("**/api/chat", (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "The query service is temporarily unavailable." }) }));
  const beforeA = await assistantBubbles().count();
  await chatInput().fill("This request will fail on purpose");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForTimeout(2500);
  const body = await page.locator("main").innerText();
  await shot(page, "G3-chat-error");
  await page.unroute("**/api/chat");
  rec("G3", "Streaming", "Chat error shows a user-friendly message and the input becomes usable again",
    /temporarily unavailable/i.test(body) && (await page.locator("div").filter({ hasText: /^The query service is temporarily unavailable\./ }).getByRole("button", { name: "Retry" }).count()) > 0 && (await chatInput().isEnabled()),
    { errorTextVisible: /temporarily unavailable/i.test(body), retryOffered: (await page.locator("div").filter({ hasText: /^The query service is temporarily unavailable\./ }).getByRole("button", { name: "Retry" }).count()) > 0,
      inputEnabled: await chatInput().isEnabled(), renderedRowsBefore: beforeA });

  // G4: navigation during streaming
  await page.reload();
  await expect(chatInput()).toBeEnabled({ timeout: 60_000 });
  await chatInput().fill("Where was the Velmora Tide cycle charted and what colour does the water turn?");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForTimeout(1500);
  await page.goto("/dashboard");
  await page.waitForTimeout(25_000);
  await openWorkspace(WS1);
  await page.waitForTimeout(4000);
  const msgs = await (await page.request.get(`/api/conversations/${state.conv1}/messages?workspaceId=${state.ws1}`)).json();
  const navQ = msgs.messages.filter((m: { role: string; content: string }) => m.role === "user" && /colour does the water turn/.test(m.content)).length;
  const lastMsg = msgs.messages[msgs.messages.length - 1];
  const alternating = msgs.messages.every((mm: { role: string }, i: number) => mm.role === (i % 2 === 0 ? "user" : "assistant"));
  rec("G4", "Streaming", "Navigating away mid-stream leaves a consistent conversation (no duplicate, no orphan question, no stuck UI)",
    navQ <= 1 && alternating && (await chatInput().isEnabled()), { questionSavedTimes: navQ, alternatingPairs: alternating, totalMessages: msgs.messages.length,
      note: navQ === 0 ? "The abandoned request was not saved at all (documented design: an aborted request persists nothing)" : "The answer finished and was saved" });
  rec("G5", "Streaming", "Cancel / stop button", "Not supported", "The chat UI has no stop control; leaving the page is the only way to abandon a stream (G4)");
});

test("H. Conversation history", async () => {
  await openWorkspace(WS1);
  await page.getByRole("button", { name: "New chat" }).click();
  await page.waitForTimeout(1500);
  const a = await ask("What colour does the Brasko lattice glow when cooled?");
  state.conv2 = a.conversationId;
  rec("H1", "History", "New chat starts a separate conversation", state.conv2 !== state.conv1 && /green/i.test(a.text) && (await userBubbles().count()) === 1,
    { answer: a.text.slice(0, 160) });
  const side = page.getByRole("complementary", { name: "Conversation history" }).or(page.locator('[aria-label="Conversation history"]'));
  const titles = await side.locator("li").allInnerTexts();
  rec("H2", "History", "Sidebar lists both conversations", titles.length >= 2, { titles: titles.map((t) => t.replace(/\s+/g, " ").slice(0, 60)) });
  await page.reload();
  await page.getByText("What is the Velmora Tide cycle and who charted it?", { exact: true }).first().click();
  await page.waitForTimeout(4000);
  const restored = await storedMessages(state.conv1);
  const renderedRows = await page.locator('ul[aria-live="polite"] > li').count();
  await scrollChat("top");
  const chips = await page.locator('ul[aria-live="polite"]').getByRole("button", { name: /·/ }).allInnerTexts();
  rec("H3", "History", "After reload, the earlier conversation is restored with messages and citations",
    restored.filter((m) => m.role === "user").length >= 7 && renderedRows > 0 && chips.length > 0,
    { storedMessages: restored.length, renderedRows, chipsAtTop: chips.map((c) => c.replace(/\s+/g, " ")).slice(0, 6) });
  await shot(page, "H3-restored-conversation");
  await page.getByText("What colour does the Brasko lattice glow when cooled?", { exact: true }).first().click();
  await page.waitForTimeout(3000);
  rec("H4", "History", "Switching conversations shows the right messages", (await userBubbles().count()) === 1 && /Brasko/.test(await userBubbles().first().innerText()),
    { userRows: await userBubbles().count() });
  rec("H5", "History", "Rename conversation", "Not supported", "No rename control in the UI (titles come from the first question)");
  await page.getByRole("button", { name: /^Delete What colour does the Brasko lattice/ }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await page.waitForTimeout(2000);
  await page.reload();
  await page.waitForTimeout(3000);
  const gone = await page.getByText("What colour does the Brasko lattice glow when cooled?", { exact: true }).count();
  const api = await page.request.get(`/api/conversations/${state.conv2}/messages?workspaceId=${state.ws1}`);
  rec("H6/I2", "History / Deletion", "Deleted conversation disappears and does not reappear after reload", gone === 0 && api.status() === 404, { sidebarMatches: gone, messagesApi: api.status() });
});

test("I. Deletion", async () => {
  await openWorkspace(WS1);
  for (const id of [state.brasko]) {
    await page.getByRole("button", { name: "Delete brasko-notes.pdf" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await page.waitForTimeout(2000);
    void id;
  }
  const files = await (await page.request.get(`/api/workspaces/${state.ws1}/files`)).json();
  rec("I1a", "Deletion", "Deleted file disappears from the list", !files.some((f: { id: string }) => f.id === state.brasko) && !(await page.locator("main").innerText()).includes("brasko-notes.pdf"),
    files.map((f: { originalName: string }) => f.originalName));
  await page.getByRole("button", { name: "New chat" }).click();
  await page.waitForTimeout(1500);
  const a = await ask("Who discovered the Brasko lattice and how many nodes does it have?");
  rec("I1b", "Deletion", "Deleted file's content is no longer retrievable or cited", !a.citations.some((c) => c.fileId === state.brasko) && !/varga|eleven/i.test(a.text),
    { answer: a.text.slice(0, 200), citations: a.citations.map((c) => c.sourceFile) });
  await page.goto("/dashboard");
  await page.getByRole("button", { name: `Delete ${WS2}` }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete workspace" }).click();
  await page.waitForTimeout(2500);
  await page.reload();
  const ws2Gone = (await page.getByTitle(WS2, { exact: true }).count()) === 0;
  const ws2Api = await page.request.get(`/api/workspaces/${state.ws2}`);
  rec("I3", "Deletion", "Deleted workspace disappears and its URL is not found", ws2Gone && ws2Api.status() === 404, { listed: !ws2Gone, api: ws2Api.status() });
});

test("U. UI, responsive and accessibility basics", async () => {
  // desktop overflow + unlabeled controls on key pages
  const pages: [string, string][] = [["dashboard", "/dashboard"], ["workspace", `/workspace/${state.ws1}`]];
  const desk: unknown[] = [];
  for (const [n, u] of pages) {
    await page.goto(u);
    await page.waitForTimeout(2500);
    const m = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      unlabeledButtons: [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && !(b.getAttribute("aria-label") || b.textContent?.trim() || b.getAttribute("title"))).length,
      unlabeledInputs: [...document.querySelectorAll("input:not([type=hidden]), textarea")].filter((i) => (i as HTMLElement).offsetParent !== null && !(i.getAttribute("aria-label") || (i.id && document.querySelector(`label[for="${i.id}"]`)) || i.closest("label"))).length,
    }));
    desk.push({ page: n, ...m });
    await shot(page, `U-desktop-${n}`, true);
  }
  rec("U1", "UI", "Desktop 1440x900: no horizontal overflow; visible buttons and inputs have accessible names",
    desk.every((d) => !(d as { overflowX: boolean }).overflowX && (d as { unlabeledButtons: number }).unlabeledButtons === 0 && (d as { unlabeledInputs: number }).unlabeledInputs === 0), desk);
  // mobile
  const mctx = await browserRef.newContext({ baseURL: "http://localhost:3000", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const m = await mctx.newPage();
  instrument(m, "mobile");
  await login(m);
  await m.waitForURL("/dashboard");
  const mob: unknown[] = [];
  for (const [n, u] of pages) {
    await m.goto(u);
    await m.waitForTimeout(2500);
    mob.push({ page: n, overflowX: await m.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1) });
    await m.screenshot({ path: path.join(OUT, `U-mobile-${n}.png`), fullPage: true });
  }
  await m.getByRole("button", { name: "Open navigation menu" }).click().catch(() => undefined);
  await m.waitForTimeout(600);
  await m.screenshot({ path: path.join(OUT, "U-mobile-nav-open.png") });
  const navOpen = (await m.getByRole("button", { name: "Close navigation menu" }).count()) > 0;
  await m.getByRole("button", { name: "Close navigation menu" }).click().catch(() => undefined);
  await m.goto(`/workspace/${state.ws1}`);
  const tabs = m.getByRole("tab");
  const tabNames = await tabs.allInnerTexts();
  await m.getByRole("tab", { name: "AI Tutor" }).click().catch(() => undefined);
  await m.waitForTimeout(1500);
  const chatVisible = await m.getByLabel("Chat message").isVisible().catch(() => false);
  await m.screenshot({ path: path.join(OUT, "U-mobile-chat-tab.png"), fullPage: true });
  rec("U2", "UI", "Mobile 390x844: no horizontal overflow; nav menu opens; panel tabs reach the chat",
    mob.every((x) => !(x as { overflowX: boolean }).overflowX) && navOpen && chatVisible, { pages: mob, navOpen, tabNames, chatVisible });
  await mctx.close();
  // keyboard on login
  const kctx = await browserRef.newContext({ baseURL: "http://localhost:3000" });
  const k = await kctx.newPage();
  await k.goto("/login");
  await k.getByLabel("Email").focus();
  await k.keyboard.type(EMAIL);
  await k.keyboard.press("Tab");
  const focus1 = await k.evaluate(() => document.activeElement?.getAttribute("id") || document.activeElement?.getAttribute("name") || document.activeElement?.tagName);
  await k.keyboard.type(PASSWORD);
  await k.keyboard.press("Enter");
  await k.waitForURL("/dashboard", { timeout: 30_000 }).catch(() => undefined);
  rec("U3", "UI", "Keyboard-only login: Tab moves Email -> Password, Enter submits", k.url().endsWith("/dashboard"), { focusAfterTab: focus1 });
  await kctx.close();
});

test("A11. Sign-up rate limit (last: blocks further sign-ups for this email)", async () => {
  const c = await browserRef.newContext({ baseURL: "http://localhost:3000" });
  const p = await c.newPage();
  let text = "";
  for (let i = 1; i <= 6; i++) {
    await p.goto("/signup");
    await p.getByLabel("Name").fill("E2E t7 dup");
    await p.getByLabel("Email").fill(EMAIL);
    await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await p.getByLabel("Confirm password").fill(PASSWORD);
    await p.getByRole("button", { name: "Sign up" }).click();
    await p.waitForTimeout(1200);
    text = await p.locator("form").innerText();
    if (/too many/i.test(text)) { rec("A11", "Authentication", "Sign-up rate limit shows a friendly message", true, { attempt: i, text: text.slice(0, 160) }); break; }
    if (i === 6) rec("A11", "Authentication", "Sign-up rate limit shows a friendly message", false, { text: text.slice(0, 200) });
  }
  await p.screenshot({ path: path.join(OUT, "A11-signup-rate-limited.png") });
  await c.close();
});
