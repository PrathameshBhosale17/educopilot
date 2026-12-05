import { expect, test, type BrowserContext, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 9 — one complete end-to-end student journey (steps 1–16) against the PRODUCTION server.
 * Synthetic account, fictional PDFs, the documented YouTube lecture. Records statuses, text excerpts and citation
 * labels only — never cookies, tokens or signed URLs (the pre-logout cookie copy is kept in memory only).
 */
const OUT = process.env.T9_OUT!;
const FIX = process.env.T9_FIX!;
const PASSWORD = "E2E-test-password-1";
const YT = "https://www.youtube.com/watch?v=bSrm9RXwBaI";
const U = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `e2e-t9journey-${U}@example.test`;
const WS1 = `T9 Journey ${U}`;
const WS2 = `T9 Journey other ${U}`;
type S = "Passed" | "Failed" | "Observation";
const steps: { step: string; check: string; result: S; detail?: unknown }[] = [];
const state: Record<string, string> = {};
const consoleErrors: string[] = [];
const save = () => fs.writeFileSync(path.join(OUT, "journey-results.json"), JSON.stringify({ email: EMAIL, workspaces: [WS1, WS2], steps, consoleErrors }, null, 2));
function rec(step: string, check: string, ok: boolean | S, detail?: unknown) {
  const result: S = typeof ok === "string" ? ok : ok ? "Passed" : "Failed";
  steps.push({ step, check, result, detail });
  console.log(`${result.padEnd(11)} ${step} ${check}`);
  save();
}
let ctx: BrowserContext;
let page: Page;
const shot = (name: string, full = false) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: full });
const chatInput = () => page.getByLabel("Chat message");
const assistantBubbles = () => page.locator('ul[aria-live="polite"] > li').filter({ has: page.locator(".mr-auto.bg-muted") });
async function scrollChat(where: "top" | "bottom") {
  await page.evaluate((w) => { const ul = document.querySelector('ul[aria-live="polite"]'); let el = ul?.parentElement ?? null;
    while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement; if (el) el.scrollTop = w === "top" ? 0 : el.scrollHeight; }, where);
  await page.waitForTimeout(600);
}
interface Answer { question: string; text: string; citations: { fileId: string; type: string; location: number; sourceFile: string }[]; chips: string[]; seconds: number; conversationId: string }
async function ask(question: string): Promise<Answer> {
  await expect(chatInput()).toBeEnabled({ timeout: 120_000 });
  const before = await assistantBubbles().count();
  const rp = page.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 600_000 });
  const t0 = Date.now();
  await chatInput().fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    if ((await assistantBubbles().count()) > before && (await chatInput().isEnabled())) break;
    await page.waitForTimeout(150);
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
  const chips = (await last.getByRole("button", { name: /·/ }).allInnerTexts()).map((c) => c.replace(/\s+/g, " "));
  const text = (await last.locator(".bg-muted").innerText()).replace(/\s+/g, " ").trim();
  return { question, text, citations, chips, seconds: (Date.now() - t0) / 1000, conversationId: res.request().postDataJSON().conversationId };
}
const cit = (a: Answer) => a.citations.map((c) => `${c.sourceFile} ${c.type === "pdf_page" ? "p" : "t="}${c.location}`);
async function openWorkspace(name: string) {
  await page.goto("/dashboard");
  const card = page.locator(".rounded-xl.border.bg-card", { has: page.getByText(name, { exact: true }) });
  await card.getByRole("link", { name: "Open" }).click();
  await page.waitForURL(/\/workspace\//);
}
async function uploadPdf(name: string) {
  const rp = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
  await page.getByRole("button", { name: "Add Material" }).first().click();
  await page.getByRole("dialog").locator('input[type="file"]').setInputFiles(path.join(FIX, name));
  await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  return (await rp).json();
}

test.describe.configure({ mode: "serial" });
test.setTimeout(3_600_000);
test.beforeAll(async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  ctx = await browser.newContext({ baseURL: "http://localhost:3000", viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().replace(/capability=[^&\s"]+/g, "capability=REDACTED").slice(0, 200)); });
});
test.afterAll(async () => { save(); await ctx?.close(); });

test("student journey", async ({ browser }) => {
  // 1 open
  await page.goto("/");
  rec("1", "Open EduCopilot (landing page renders)", (await page.locator("body").innerText()).length > 20, { path: new URL(page.url()).pathname });
  await shot("01-landing");
  // 2 sign up
  await page.goto("/signup");
  await page.getByLabel("Name").fill("T9 Journey Student");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.waitForURL(/\/(dashboard|login)/, { timeout: 60_000 });
  rec("2", "Sign up with a synthetic account -> dashboard", page.url().endsWith("/dashboard"));
  // 3 create workspace
  await page.getByRole("button", { name: "Create Workspace" }).click();
  await page.getByLabel("Workspace name").fill(WS1);
  await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
  await page.getByText(WS1, { exact: true }).first().waitFor();
  await openWorkspace(WS1);
  state.ws1 = page.url().split("/").pop()!;
  rec("3", "Create a workspace and open it", (await page.getByRole("heading", { name: WS1 }).count()) === 1);
  // 4 two PDFs
  const v = await uploadPdf("velmora-notes.pdf");
  const b = await uploadPdf("brasko-notes.pdf");
  state.velmora = v.id; state.brasko = b.id;
  rec("4", "Upload two PDFs", [v.status, b.status].every((s) => ["ready", "processing", "uploading"].includes(s)), { velmora: v.status, brasko: b.status });
  // 5 YouTube
  const rp = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
  await page.getByRole("button", { name: "Add Material" }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Add YouTube URL" }).click();
  await page.getByRole("dialog").getByLabel("YouTube URL").fill(YT);
  await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  const y = await (await rp).json();
  state.youtube = y.id;
  rec("5", "Add a YouTube lecture", ["ready", "processing", "uploading"].includes(y.status), { status: y.status });
  // 6 all ready
  let files: { id: string; status: string; originalName: string }[] = [];
  for (let i = 0; i < 120; i++) {
    files = await (await page.request.get(`/api/workspaces/${state.ws1}/files`)).json();
    if (files.length === 3 && files.every((f) => f.status === "ready" || f.status === "failed")) break;
    await page.waitForTimeout(2000);
  }
  await page.reload();
  await expect(page.getByText("Ready").nth(2)).toBeVisible({ timeout: 60_000 });
  rec("6", "All three materials become Ready (API and UI)", files.length === 3 && files.every((f) => f.status === "ready"), files.map((f) => `${f.originalName.slice(0, 40)}: ${f.status}`));
  await shot("06-materials-ready");
  // 7 PDF question
  const a7 = await ask("What is the Velmora Tide cycle and who charted it?");
  state.conv = a7.conversationId;
  rec("7", "PDF question answered correctly with a citation to that PDF", /calloway/i.test(a7.text) && /nineteen|19/i.test(a7.text) && a7.citations.length > 0 && a7.citations.every((c) => c.fileId === state.velmora),
    { answer: a7.text.slice(0, 300), citations: cit(a7), seconds: a7.seconds });
  // 8 YouTube question
  const a8 = await ask("According to the lecture video, what does a copy constructor do?");
  const yt8 = a8.citations.filter((c) => c.fileId === state.youtube);
  rec("8", "YouTube question answered with timestamp citations to the lecture", yt8.length > 0 && yt8.every((c) => c.type === "video_timestamp"),
    { answer: a8.text.slice(0, 300), citations: cit(a8), seconds: a8.seconds });
  // 9 multi-material question
  const a9 = await ask("Compare the Velmora Tide cycle with the Brasko lattice. What is each one and who discovered it?");
  const f9 = new Set(a9.citations.map((c) => c.fileId));
  rec("9", "Multi-material question uses and cites both PDFs", /calloway/i.test(a9.text) && /varga/i.test(a9.text) && f9.has(state.velmora) && f9.has(state.brasko),
    { answer: a9.text.slice(0, 400), citations: cit(a9), seconds: a9.seconds });
  await shot("09-answers");
  // 10 open citations
  await scrollChat("top");
  const pdfChip = page.getByRole("button", { name: /velmora-notes\.pdf.*Page/ }).first();
  const label = await pdfChip.innerText();
  const [popup] = await Promise.all([page.waitForEvent("popup"), pdfChip.click()]);
  await popup.waitForLoadState("domcontentloaded").catch(() => undefined);
  const pu = new URL(popup.url());
  const pdfRes = await page.request.get(pu.pathname);
  const pdfOk = pu.pathname.includes(`/api/local-storage/${state.ws1}/`) && pu.hash === `#page=${label.match(/Page (\d+)/)?.[1]}` && pdfRes.status() === 200 && (await pdfRes.body()).subarray(0, 5).toString() === "%PDF-" && !pu.search.includes("capability");
  await popup.close();
  let ytOk: boolean | S = "Observation";
  let ytDetail: unknown = "no YouTube chip in this run";
  if (yt8.length > 0) {
    let ytChip = page.getByRole("button", { name: /bSrm9RXwBaI.*·/ }).first();
    if ((await ytChip.count()) === 0) { await scrollChat("bottom"); ytChip = page.getByRole("button", { name: /bSrm9RXwBaI.*·/ }).first(); }
    const yl = await ytChip.innerText();
    await ytChip.click();
    await page.waitForTimeout(2000);
    const st = await page.evaluate(() => ({ src: document.querySelector<HTMLIFrameElement>("[data-testid=video-player-container] iframe")?.src ?? "",
      t: document.querySelector(".vjs-progress-holder")?.getAttribute("aria-valuetext") ?? "" }));
    const want = yl.match(/(\d+):(\d+)/);
    ytOk = st.src.includes("embed/bSrm9RXwBaI") && !!want && st.t.includes(`${want[1]}:${want[2].slice(0, 1)}`);
    ytDetail = { chip: yl.replace(/\s+/g, " "), player: st.t };
    await shot("10-youtube-citation-seek");
  }
  rec("10a", "PDF citation opens the cited PDF at the cited page (browser-session URL, no capability in the link)", pdfOk, { chip: label.replace(/\s+/g, " "), hash: pu.hash, fetched: pdfRes.status() });
  rec("10b", "YouTube citation plays the lecture at the cited time", ytOk, ytDetail);
  rec("10c", "Chips shown match the streamed citations for every answer", [a7, a8, a9].every((a) => a.chips.length === a.citations.length),
    [a7, a8, a9].map((a) => ({ chips: a.chips.length, citations: a.citations.length })));
  // 11 follow-up
  const a11 = await ask("Can you say more about that?");
  rec("11", "Follow-up question answered (grounded, cited or a clean refusal; not an error)", a11.text.length > 0 && (a11.citations.length > 0 || /not provide enough context/i.test(a11.text)),
    { answer: a11.text.slice(0, 300), citations: cit(a11), identicalToPrevious: a11.text === a9.text, seconds: a11.seconds });
  // 12 reload + restore
  await page.reload();
  await page.getByText("What is the Velmora Tide cycle and who charted it?", { exact: true }).first().click();
  await page.waitForTimeout(4000);
  const stored = (await (await page.request.get(`/api/conversations/${state.conv}/messages?workspaceId=${state.ws1}`)).json()).messages as { role: string; citations?: unknown[] }[];
  await scrollChat("top");
  const chipsTop = await page.locator('ul[aria-live="polite"]').getByRole("button", { name: /·/ }).allInnerTexts();
  rec("12", "Reload restores the conversation (4 questions + 4 answers, citations preserved and shown)",
    stored.filter((m) => m.role === "user").length === 4 && stored.filter((m) => m.role === "assistant").length === 4 && chipsTop.length > 0 &&
      stored.filter((m) => m.role === "assistant").slice(0, 3).every((m) => (m.citations?.length ?? 0) > 0),
    { stored: stored.length, chipsVisibleAtTop: chipsTop.length });
  await shot("12-restored");
  // 13 second workspace + isolation
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Create Workspace" }).click();
  await page.getByLabel("Workspace name").fill(WS2);
  await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
  await page.getByText(WS2, { exact: true }).first().waitFor();
  await openWorkspace(WS2);
  state.ws2 = page.url().split("/").pop()!;
  const o = await uploadPdf("orrin-notes.pdf");
  for (let i = 0; i < 60 && o.status !== "ready"; i++) { const l = await (await page.request.get(`/api/workspaces/${state.ws2}/files`)).json(); if (l[0]?.status === "ready") break; await page.waitForTimeout(2000); }
  const iso1 = await ask("What is the Velmora Tide cycle and who charted it?");
  const ws2Files = await (await page.request.get(`/api/workspaces/${state.ws2}/files`)).json();
  rec("13a", "In the other workspace, the first workspace's materials are not listed, retrieved or cited",
    ws2Files.length === 1 && !iso1.citations.some((c) => [state.velmora, state.brasko, state.youtube].includes(c.fileId)) && !/calloway/i.test(iso1.text),
    { filesListed: ws2Files.map((f: { originalName: string }) => f.originalName), answer: iso1.text.slice(0, 200), citations: cit(iso1) });
  const cross = await page.request.get(`/api/conversations/${state.conv}/messages?workspaceId=${state.ws2}`);
  rec("13b", "The first workspace's conversation cannot be read through the other workspace", cross.status() === 404, { status: cross.status() });
  await page.getByRole("button", { name: "Switch workspace" }).click();
  await page.getByRole("menuitem", { name: WS1 }).click();
  await page.waitForURL((u) => u.pathname.endsWith(state.ws1));
  await page.getByRole("button", { name: "New chat" }).click();
  await page.waitForTimeout(1500);
  const iso2 = await ask("What is the Orrin material about?");
  rec("13c", "Back in the first workspace (via the switcher), the other workspace's PDF is not cited", !iso2.citations.some((c) => c.fileId === o.id), { answer: iso2.text.slice(0, 200), citations: cit(iso2) });
  // 14 delete a material
  await page.getByRole("button", { name: "Delete brasko-notes.pdf" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await page.waitForTimeout(2500);
  const after = await (await page.request.get(`/api/workspaces/${state.ws1}/files`)).json();
  await page.getByRole("button", { name: "New chat" }).click();
  await page.waitForTimeout(1500);
  const a14 = await ask("Who discovered the Brasko lattice and how many nodes does it have?");
  rec("14", "Deleted material leaves the list and is no longer retrieved or cited",
    !after.some((f: { id: string }) => f.id === state.brasko) && !a14.citations.some((c) => c.fileId === state.brasko) && !/varga|eleven/i.test(a14.text),
    { remaining: after.map((f: { originalName: string }) => f.originalName.slice(0, 40)), answer: a14.text.slice(0, 200), citations: cit(a14) });
  const oldCite = await page.request.get(`/api/conversations/${state.conv}/messages?workspaceId=${state.ws1}`);
  const msgs = (await oldCite.json()).messages as { role: string; citations?: { fileId: string }[] }[];
  rec("14b", "Restored history after deletion: citations to the deleted file are still listed but the file is gone (observation)", "Observation",
    { storedCitationsToDeletedFile: msgs.flatMap((m) => m.citations ?? []).filter((c) => c.fileId === state.brasko).length });
  // 15 delete workspaces (both synthetic)
  await page.goto("/dashboard");
  for (const [name, id] of [[WS1, state.ws1], [WS2, state.ws2]] as const) {
    await page.getByRole("button", { name: `Delete ${name}` }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete workspace" }).click();
    await page.waitForTimeout(2500);
    void id;
  }
  await page.reload();
  const g1 = await page.request.get(`/api/workspaces/${state.ws1}`);
  const g2 = await page.request.get(`/api/workspaces/${state.ws2}`);
  const convGone = await page.request.get(`/api/conversations/${state.conv}/messages?workspaceId=${state.ws1}`);
  rec("15", "Delete the synthetic workspaces: gone from the dashboard, API 404, conversations gone",
    g1.status() === 404 && g2.status() === 404 && convGone.status() === 404 && (await page.getByTitle(WS1, { exact: true }).count()) === 0,
    { ws1: g1.status(), ws2: g2.status(), conversation: convGone.status() });
  // 16 logout + protected pages reject, including a copy of the pre-logout session
  const copy = await ctx.cookies();                          // in memory only
  await page.getByRole("button", { name: "Open user menu" }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/dashboard"), { timeout: 30_000 });
  const dash = await ctx.request.get("/dashboard", { maxRedirects: 0 });
  const api = await ctx.request.get("/api/workspaces");
  const stale = await browser.newContext({ baseURL: "http://localhost:3000" });
  await stale.addCookies(copy);
  const sDash = await stale.request.get("/dashboard", { maxRedirects: 0 });
  const sApi = await stale.request.get("/api/workspaces");
  const sSess = await (await stale.request.get("/api/auth/session")).json().catch(() => null);
  await stale.close();
  rec("16", "Log out: protected page -> 307 /login, API 401; a copy of the pre-logout session cookie is also rejected (server-side revocation)",
    dash.status() === 307 && api.status() === 401 && sDash.status() === 307 && sApi.status() === 401 && !sSess?.user,
    { dashboard: dash.status(), api: api.status(), staleCopy: { dashboard: sDash.status(), api: sApi.status(), sessionUser: !!sSess?.user } });
});
