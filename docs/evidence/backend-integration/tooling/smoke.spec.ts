import { expect, test, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 6 — live integration smoke (scratchpad only). PHASE=1: account, workspace, PDF + YouTube ingestion,
 * failed ingestion + retry, idempotent duplicate, streamed answers with citations, reload/restore.
 * PHASE=2 (after the contract script dropped the backend session): follow-up answer (session re-seeded),
 * workspace-scoped deletion and conversation deletion. Records no cookies, headers or tokens.
 */
const OUT = process.env.T6_OUT!;
const PDF = process.env.T6_PDF!;
const PHASE = process.env.PHASE ?? "1";
const PASSWORD = "E2E-test-password-1";
const STATE = path.join(OUT, "state.json");
const YT = "https://www.youtube.com/watch?v=bSrm9RXwBaI";

type Rec = { step: string; result: "Passed" | "Failed"; detail: unknown };
const recs: Rec[] = fs.existsSync(path.join(OUT, "smoke-results.json")) ? JSON.parse(fs.readFileSync(path.join(OUT, "smoke-results.json"), "utf8")) : [];
const rec = (step: string, ok: boolean, detail: unknown) => {
  recs.push({ step, result: ok ? "Passed" : "Failed", detail });
  fs.writeFileSync(path.join(OUT, "smoke-results.json"), JSON.stringify(recs, null, 2));
};

async function ask(page: Page, q: string) {
  const input = page.getByLabel("Chat message");
  await expect(input).toBeEnabled({ timeout: 120_000 });
  const rp = page.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 600_000 });
  const t0 = Date.now();
  await input.fill(q);
  await page.getByRole("button", { name: "Send" }).click();
  const res = await rp;
  const raw = (await res.body()).toString("utf8");
  let answer = "";
  let citations: { fileId: string; type: string; location: number; sourceFile: string; disabled?: boolean }[] = [];
  const types = new Set<string>();
  let deltas = 0;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const ev = JSON.parse(line.slice(6));
    types.add(ev.type);
    if (ev.type === "text-delta") { answer += ev.delta; deltas++; }
    if (ev.type === "data-citations") citations = ev.data;
  }
  await expect(input).toBeEnabled({ timeout: 600_000 });
  return { contentType: res.headers()["content-type"], status: res.status(), conversationId: res.request().postDataJSON().conversationId as string, answer, citations,
    eventTypes: [...types], textDeltas: deltas, seconds: (Date.now() - t0) / 1000 };
}

async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForURL("/dashboard");
}

test("integration smoke", async ({ page }) => {
  test.setTimeout(2_400_000);
  fs.mkdirSync(OUT, { recursive: true });

  if (PHASE === "1") {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const email = `e2e-t6-${unique}@example.test`;
    await page.goto("/signup");
    await page.getByLabel("Name").fill("E2E t6 smoke");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Confirm password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign up" }).click();
    await page.waitForURL(/\/(dashboard|login)/);
    const csrfFallback = page.url().includes("/login");
    if (csrfFallback) await login(page, email);
    rec("1 sign-up + authenticated session", page.url().endsWith("/dashboard"), { csrfFallbackUsed: csrfFallback });

    const wsName = `T6-SMOKE-${unique}`;
    await page.getByRole("button", { name: "Create Workspace" }).click();
    await page.getByLabel("Workspace name").fill(wsName);
    await page.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
    const card = page.locator(".rounded-xl.border.bg-card", { has: page.getByText(wsName, { exact: true }) });
    const href = (await card.getByRole("link", { name: "Open" }).getAttribute("href"))!;
    const wsId = href.split("/").pop()!;
    const wsGet = await page.request.get(`/api/workspaces/${wsId}`);
    rec("2 workspace created and persisted (MongoDB)", wsGet.status() === 200 && (await wsGet.json()).name === wsName, { wsId, status: wsGet.status() });
    await page.goto(href);

    // PDF ingestion through the UI (uses realTeamA -> POST /v1/ingest with a capability file_url)
    const pdfResp = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
    await page.getByRole("button", { name: "Add Material" }).click();
    await page.locator('input[type="file"]').setInputFiles(PDF);
    await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
    const pdfBody = await (await pdfResp).json();
    await expect(page.getByText("Ready").first()).toBeVisible({ timeout: 600_000 });
    rec("3 PDF ingestion (workspace-scoped) -> status ready", pdfBody.status === "ready" && pdfBody.processingError === null,
      { fileId: pdfBody.id, status: pdfBody.status, type: pdfBody.type, sizeBytes: pdfBody.sizeBytes });

    // YouTube ingestion (documented fixture)
    const ytResp = page.waitForResponse((r) => /\/files$/.test(r.url()) && r.request().method() === "POST", { timeout: 600_000 });
    await page.getByRole("button", { name: "Add Material" }).click();
    await page.getByRole("button", { name: "Add YouTube URL" }).click();
    await page.getByLabel("YouTube URL").fill(YT);
    await page.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
    const ytBody = await (await ytResp).json();
    rec("4 YouTube ingestion (documented fixture) -> status ready", ytBody.status === "ready", { fileId: ytBody.id, status: ytBody.status });

    // failed ingestion + retry (unavailable video, one request each)
    const bad = await page.request.post(`/api/workspaces/${wsId}/files`, { multipart: { type: "youtube_url",
      youtubeUrl: "https://www.youtube.com/watch?v=00000000000", uploadIdempotencyKey: `t6-bad-${unique}` } });
    const badBody = await bad.json();
    const retry = await page.request.post(`/api/workspaces/${wsId}/files/${badBody.id}/retry`);
    const retryBody = await retry.json().catch(() => ({}));
    rec("5 processing status: failed ingestion reported, retry re-attempts and stays failed (no false ready)",
      badBody.status === "failed" && retry.ok() && retryBody.status === "failed",
      { create: { http: bad.status(), status: badBody.status, processingError: badBody.processingError }, retry: { http: retry.status(), status: retryBody.status } });

    // idempotent duplicate submission
    const dupKey = `t6-dup-${unique}`;
    const mp = { type: "pdf", uploadIdempotencyKey: dupKey, file: { name: "task6-duplicate.pdf", mimeType: "application/pdf", buffer: fs.readFileSync(PDF) } };
    const d1 = await page.request.post(`/api/workspaces/${wsId}/files`, { multipart: mp });
    const d1b = await d1.json();
    const d2 = await page.request.post(`/api/workspaces/${wsId}/files`, { multipart: mp });
    const d2b = await d2.json();
    const filesAfterDup = await (await page.request.get(`/api/workspaces/${wsId}/files`)).json();
    rec("6 duplicate submission (same idempotency key) reuses the same file",
      d1.status() === 201 && d2.status() === 200 && d1b.id === d2b.id && filesAfterDup.filter((f: { originalName: string }) => f.originalName === "task6-duplicate.pdf").length === 1,
      { first: d1.status(), second: d2.status(), sameId: d1b.id === d2b.id, dupFileId: d1b.id });

    await page.reload();
    // streamed answers with citations
    const a1 = await ask(page, "What is the Halvern Opal method and who described it?");
    const pdfCites = a1.citations.filter((c) => c.fileId === pdfBody.id || c.fileId === d1b.id);
    rec("7-8 hybrid retrieval + streamed answer + PDF page citations",
      a1.status === 200 && a1.textDeltas > 0 && /cassaro|prism/i.test(a1.answer) && pdfCites.length > 0 && a1.citations.every((c) => c.type === "pdf_page" && c.location >= 1 && !c.disabled),
      { answer: a1.answer.slice(0, 300), textDeltas: a1.textDeltas, eventTypes: a1.eventTypes, seconds: a1.seconds,
        citations: a1.citations.map((c) => ({ file: c.sourceFile, type: c.type, page: c.location })) });
    const a2 = await ask(page, "कॉपी कंस्ट्रक्टर क्या है?");
    rec("8 YouTube timestamp citation", a2.citations.some((c) => c.fileId === ytBody.id && c.type === "video_timestamp" && c.location > 1000 && c.location < 1200),
      { answer: a2.answer.slice(0, 200), citations: a2.citations.map((c) => ({ file: c.sourceFile, type: c.type, location: c.location })) });

    // persistence + restoration
    await page.reload();
    await page.getByText("What is the Halvern Opal method and who described it?", { exact: true }).first().click();
    await page.waitForTimeout(4000);
    const chips = await page.getByRole("button", { name: /(notes|duplicate)\.pdf.*Page|bSrm9RXwBaI.*·/ }).allInnerTexts();
    const msgs = await (await page.request.get(`/api/conversations/${a1.conversationId}/messages?workspaceId=${wsId}`)).json();
    rec("9 conversation persistence and restoration after reload", msgs.messages.length === 4 && chips.length > 0 &&
      msgs.messages.filter((m: { role: string; citations?: unknown[] }) => m.role === "assistant").every((m: { citations?: unknown[] }) => (m.citations ?? []).length > 0),
      { messages: msgs.messages.length, restoredChips: chips.map((c) => c.replace(/\s+/g, " ")) });
    await page.screenshot({ path: path.join(OUT, "phase1-restored.png") });

    fs.writeFileSync(STATE, JSON.stringify({ email, wsId, pdfFileId: pdfBody.id, dupFileId: d1b.id, ytFileId: ytBody.id,
      badFileId: badBody.id, conversationId: a1.conversationId }, null, 2));
  } else if (PHASE === "3") {
    // workspace deletion cascade (own synthetic workspace, supported route)
    const st = JSON.parse(fs.readFileSync(STATE, "utf8"));
    await login(page, st.email);
    const before = await (await page.request.get(`/api/workspaces/${st.wsId}/files`)).json();
    const del = await page.request.delete(`/api/workspaces/${st.wsId}`);
    const ws = await page.request.get(`/api/workspaces/${st.wsId}`);
    const files = await page.request.get(`/api/workspaces/${st.wsId}/files`);
    const list = await (await page.request.get("/api/workspaces")).json();
    rec("10c workspace deletion cascade (Team 4C side)", del.ok() && ws.status() === 404 && files.status() === 404 && list.length === 0,
      { filesBefore: before.map((f: { originalName: string; status: string }) => `${f.originalName}:${f.status}`), delete: del.status(), wsAfter: ws.status(), filesAfter: files.status(), workspacesLeft: list.length });
  } else {
    const st = JSON.parse(fs.readFileSync(STATE, "utf8"));
    await login(page, st.email);
    await page.goto(`/workspace/${st.wsId}`);
    await page.getByText("What is the Halvern Opal method and who described it?", { exact: true }).first().click();
    await page.waitForTimeout(3000);
    // the contract script deleted the backend session; the next turn must re-seed it from MongoDB
    const f = await ask(page, "Summarise that method in one sentence.");
    rec("9b history restoration after backend session loss (follow-up answered, session re-seeded)",
      f.status === 200 && f.answer.length > 0 && !/temporarily unavailable/i.test(f.answer),
      { contentType: f.contentType, answer: f.answer.slice(0, 300), citations: f.citations.map((c) => ({ file: c.sourceFile, page: c.location })) });

    // workspace-scoped deletion of both PDFs, then the same question must not cite them
    const del1 = await page.request.delete(`/api/workspaces/${st.wsId}/files/${st.pdfFileId}`);
    const del2 = await page.request.delete(`/api/workspaces/${st.wsId}/files/${st.dupFileId}`);
    const files = await (await page.request.get(`/api/workspaces/${st.wsId}/files`)).json();
    const g = await ask(page, "What is the Halvern Opal method and who described it?");
    rec("10 workspace-scoped deletion propagates to retrieval",
      del1.ok() && del2.ok() && !files.some((x: { id: string }) => x.id === st.pdfFileId || x.id === st.dupFileId) &&
        !g.citations.some((c) => c.fileId === st.pdfFileId || c.fileId === st.dupFileId) && !/cassaro|prism/i.test(g.answer),
      { delete: [del1.status(), del2.status()], remaining: files.map((x: { originalName: string; status: string }) => `${x.originalName}:${x.status}`),
        answerAfterDelete: g.answer.slice(0, 200), citationsAfterDelete: g.citations.length });

    // conversation deletion
    const dc = await page.request.delete(`/api/conversations/${st.conversationId}?workspaceId=${st.wsId}`);
    const after = await page.request.get(`/api/conversations/${st.conversationId}/messages?workspaceId=${st.wsId}`);
    rec("10b conversation deletion (messages gone)", dc.ok() && after.status() === 404, { delete: dc.status(), messagesAfter: after.status() });
  }
});
