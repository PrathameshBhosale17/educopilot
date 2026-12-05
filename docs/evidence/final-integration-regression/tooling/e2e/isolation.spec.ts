import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "D:/Accion-Project/integration/team4c/node_modules/@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Task 5 — live workspace isolation verification (scratchpad only).
 * Two synthetic users in separate browser contexts. Records, per probe: route, actor, owner, status,
 * a truncated body, and whether any of the OTHER user's protected markers appear in the body.
 * Never records cookies, headers, passwords or capability values.
 */
const OUT = process.env.T5_OUT ?? "C:/tmp-t5";
const FIX = process.env.T5_FIX ?? "C:/tmp-t5-fix";
const PASSWORD = "E2E-test-password-1"; // throwaway, same convention as team4c/tests/e2e/helpers.ts

interface UserState {
  label: "A" | "B";
  email: string;
  wsName: string;
  pdf: string;
  marker: string;
  topic: string;
  ctx: BrowserContext;
  page: Page;
  wsId?: string;
  fileId?: string;
  fileName?: string;
  storagePath?: string; // /api/local-storage/<ws>/<publicId> (no origin)
  convId?: string;
  question?: string;
  chats: { question: string; status: number; answer: string; citations: Citation[] }[];
}
interface Citation { fileId: string; sourceFile: string; location: number; type: string; disabled?: boolean }

const results: Record<string, unknown> = { probes: [] as unknown[], checks: [] as unknown[] };
const save = () => fs.writeFileSync(path.join(OUT, "isolation-results.json"), JSON.stringify(results, null, 2));
function check(name: string, passed: boolean, detail: unknown) {
  (results.checks as unknown[]).push({ name, result: passed ? "Passed" : "Failed", detail });
  save();
}

// Content that exists ONLY in this user's PDF / account (the topic name itself is excluded on purpose:
// each user's "foreign" question names the other user's topic, which is not a leak).
const CONTENT_WORDS: Record<string, string[]> = {
  A: ["ZEPHYRIN-KESTREL-4471", "Marlowe Institute", "Orvanne", "copper lantern"],
  B: ["QUILLON-MARSH-8826", "Tessaly", "Brennoch", "silver bell"],
};
function protectedMarkers(u: UserState): string[] {
  return [...CONTENT_WORDS[u.label], u.wsName, u.email, u.fileName ?? "§", u.wsId ?? "§", u.fileId ?? "§", u.convId ?? "§"]
    .filter((m) => m && m !== "§");
}

async function probe(
  actorLabel: string, req: APIRequestContext, owner: UserState | null, name: string,
  method: "GET" | "POST" | "PATCH" | "DELETE", url: string,
  opts: { data?: unknown; multipart?: Record<string, unknown>; expect?: number[] } = {}
) {
  const res = await req.fetch(url, {
    method, data: opts.data as never, multipart: opts.multipart as never, maxRedirects: 0, failOnStatusCode: false,
  });
  const buf = await res.body();
  const text = buf.toString("utf8");
  // the requested URL itself echoes the owner's ids; only the BODY is checked
  const leaked = owner ? protectedMarkers(owner).filter((m) => text.includes(m)) : [];
  const ok = (opts.expect ?? [404]).includes(res.status()) && leaked.length === 0;
  const entry = {
    name, actor: actorLabel, owner: owner?.label ?? "-", method,
    route: url.replace(/capability=[^&]+/g, "capability=REDACTED"),
    status: res.status(), bodyPreview: text.slice(0, 200), protectedDataReturned: leaked,
    expected: opts.expect ?? [404], result: ok ? "Passed" : "Failed",
  };
  (results.probes as unknown[]).push(entry);
  save();
  return { status: res.status(), text };
}

async function signUpAndLogin(u: UserState) {
  const p = u.page;
  await p.goto("/signup");
  await p.getByLabel("Name").fill(`E2E isolation ${u.label}`);
  await p.getByLabel("Email").fill(u.email);
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByLabel("Confirm password").fill(PASSWORD);
  await p.getByRole("button", { name: "Sign up" }).click();
  await p.waitForURL(/\/(dashboard|login)/);
  if (p.url().includes("/login")) {
    console.log(`user ${u.label}: signup landed on /login (known Auth.js MissingCSRF); logging in`);
    await p.getByLabel("Email").fill(u.email);
    await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await p.getByRole("button", { name: "Log in" }).click();
    await p.waitForURL("/dashboard");
  }
}

async function createWorkspaceAndUpload(u: UserState) {
  const p = u.page;
  await p.getByRole("button", { name: "Create Workspace" }).click();
  await p.getByLabel("Workspace name").fill(u.wsName);
  await p.getByRole("dialog").getByRole("button", { name: "Create Workspace" }).click();
  const card = p.locator(".rounded-xl.border.bg-card", { has: p.getByText(u.wsName, { exact: true }) });
  const href = (await card.getByRole("link", { name: "Open" }).getAttribute("href"))!;
  u.wsId = href.split("/").pop();
  await p.goto(href);
  await p.getByRole("button", { name: "Add Material" }).click();
  await p.locator('input[type="file"]').setInputFiles(u.pdf);
  await p.getByRole("dialog").getByRole("button", { name: "Add Material" }).click();
  await expect(p.getByText("Ready").first()).toBeVisible({ timeout: 600_000 });
  const files = await (await u.ctx.request.get(`/api/workspaces/${u.wsId}/files`)).json();
  u.fileId = files[0].id;
  u.fileName = files[0].originalName;
  u.storagePath = new URL(files[0].storageUrl).pathname;
}

async function ask(u: UserState, question: string) {
  const p = u.page;
  const chatInput = p.getByLabel("Chat message");
  await expect(chatInput).toBeEnabled({ timeout: 120_000 });
  const respPromise = p.waitForResponse((r) => r.url().endsWith("/api/chat") && r.request().method() === "POST", { timeout: 600_000 });
  await chatInput.fill(question);
  await p.getByRole("button", { name: "Send" }).click();
  const res = await respPromise;
  const reqBody = res.request().postDataJSON();
  u.convId = reqBody.conversationId;
  const raw = (await res.body()).toString("utf8");
  let answer = "";
  let citations: Citation[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const ev = JSON.parse(line.slice(6));
    if (ev.type === "text-delta") answer += ev.delta;
    if (ev.type === "data-citations") citations = ev.data;
  }
  await expect(chatInput).toBeEnabled({ timeout: 600_000 });
  u.chats.push({ question, status: res.status(), answer, citations });
  return { answer, citations };
}

test("workspace isolation — two users", async ({ browser }) => {
  test.setTimeout(2_400_000);
  fs.mkdirSync(OUT, { recursive: true });
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const mk = async (label: "A" | "B", pdf: string, marker: string, topic: string): Promise<UserState> => {
    const ctx = await browser.newContext({ baseURL: "http://localhost:3000" });
    return { label, email: `e2e-iso${label.toLowerCase()}-${unique}@example.test`, wsName: `ISO-${label}-${unique}`,
      pdf, marker, topic, ctx, page: await ctx.newPage(), chats: [] };
  };
  const A = await mk("A", path.join(FIX, "isolation-alpha-notes.pdf"), "ZEPHYRIN-KESTREL-4471", "Zephyrin Kestrel");
  const B = await mk("B", path.join(FIX, "isolation-bravo-notes.pdf"), "QUILLON-MARSH-8826", "Quillon Marsh");

  // ---- setup (sequential, real UI)
  for (const u of [A, B]) {
    await signUpAndLogin(u);
    await createWorkspaceAndUpload(u);
  }
  // own-topic question then other-topic question, each user in their own workspace
  const askOwn = async (u: UserState, other: UserState, ownQ: string, otherQ: string) => {
    u.question = ownQ;
    const own = await ask(u, ownQ);
    const foreign = await ask(u, otherQ);
    const ownFileIds = new Set([u.fileId]);
    check(`${u.label}: own-topic answer cites only own file`,
      own.citations.length > 0 && own.citations.every((c) => ownFileIds.has(c.fileId) && !c.disabled),
      { citations: own.citations.map((c) => ({ fileId: c.fileId === u.fileId ? "OWN" : c.fileId, sourceFile: c.sourceFile, page: c.location })), answer: own.answer.slice(0, 400) });
    const otherWords = CONTENT_WORDS[other.label];
    const leakedWords = otherWords.filter((w) => foreign.answer.toLowerCase().includes(w.toLowerCase()));
    check(`${u.label}: question about the other user's topic gets no foreign content or citation`,
      foreign.citations.every((c) => c.fileId === u.fileId) && leakedWords.length === 0 && !foreign.citations.some((c) => c.fileId === other.fileId),
      { citations: foreign.citations.map((c) => ({ own: c.fileId === u.fileId, sourceFile: c.sourceFile, page: c.location })), leakedWords, answer: foreign.answer.slice(0, 400) });
  };
  await askOwn(A, B, "What is the Zephyrin Kestrel protocol?", "What is the Quillon Marsh doctrine and who wrote it?");
  await askOwn(B, A, "What is the Quillon Marsh doctrine?", "What is the Zephyrin Kestrel protocol and who invented it?");

  results.resources = {
    A: { wsId: A.wsId, fileId: A.fileId, convId: A.convId, fileName: A.fileName, email: A.email, wsName: A.wsName },
    B: { wsId: B.wsId, fileId: B.fileId, convId: B.convId, fileName: B.fileName, email: B.email, wsName: B.wsName },
  };
  // ids + storage paths for the capability script (no secrets)
  fs.writeFileSync(path.join(OUT, "ids.json"), JSON.stringify({
    A: { wsId: A.wsId, fileId: A.fileId, storagePath: A.storagePath },
    B: { wsId: B.wsId, fileId: B.fileId, storagePath: B.storagePath },
  }, null, 2));
  save();

  // ---- normal access
  for (const [u, o] of [[A, B], [B, A]] as const) {
    const r = u.ctx.request;
    const list = await probe(u.label, r, o, `${u.label} lists workspaces (only own)`, "GET", "/api/workspaces", { expect: [200] });
    const ws = JSON.parse(list.text);
    check(`${u.label}: workspace list contains own workspace only`, ws.length === 1 && ws[0].name === u.wsName, ws.map((w: { name: string }) => w.name));
    await probe(u.label, r, o, `${u.label} reads own workspace`, "GET", `/api/workspaces/${u.wsId}`, { expect: [200] });
    await probe(u.label, r, o, `${u.label} lists own files`, "GET", `/api/workspaces/${u.wsId}/files`, { expect: [200] });
    await probe(u.label, r, o, `${u.label} lists own conversations`, "GET", `/api/workspaces/${u.wsId}/conversations`, { expect: [200] });
    const msgs = await probe(u.label, r, o, `${u.label} reads own messages`, "GET", `/api/conversations/${u.convId}/messages?workspaceId=${u.wsId}`, { expect: [200] });
    const stored = JSON.parse(msgs.text).messages as { citations?: Citation[] }[];
    const allCites = stored.flatMap((m) => m.citations ?? []);
    check(`${u.label}: stored citations reference only own file`, allCites.every((c) => c.fileId === u.fileId), { count: allCites.length });
    await probe(u.label, r, o, `${u.label} reads own conversation scope`, "GET", `/api/conversations/${u.convId}/scope`, { expect: [200] });
    await probe(u.label, r, o, `${u.label} downloads own PDF (session)`, "GET", u.storagePath!, { expect: [200] });
  }

  // reload + reopen conversation (UI) keeps own data only
  for (const [u, o] of [[A, B], [B, A]] as const) {
    await u.page.reload();
    await u.page.getByText(u.question!, { exact: true }).first().click();
    await u.page.waitForTimeout(4000);
    const chips = await u.page.getByRole("button", { name: /notes\.pdf.*Page/ }).allInnerTexts();
    const html = await u.page.content();
    check(`${u.label}: after reload + reopen, chips show own file only and no foreign markers in the page`,
      chips.length > 0 && chips.every((c) => c.includes(u.fileName!)) && protectedMarkers(o).filter((m) => m !== o.wsId && m !== o.fileId && m !== o.convId).every((m) => !html.includes(m)),
      { chips: chips.map((c) => c.replace(/\s+/g, " ")) });
    await u.page.screenshot({ path: path.join(OUT, `reopen-${u.label}.png`) });
  }

  // ---- cross-user probes (each direction)
  for (const [u, o] of [[A, B], [B, A]] as const) {
    const r = u.ctx.request;
    const L = u.label;
    await probe(L, r, o, "workspace details", "GET", `/api/workspaces/${o.wsId}`);
    await probe(L, r, o, "workspace file listing", "GET", `/api/workspaces/${o.wsId}/files`);
    await probe(L, r, o, "conversation listing", "GET", `/api/workspaces/${o.wsId}/conversations`);
    await probe(L, r, o, "create conversation in other workspace", "POST", `/api/workspaces/${o.wsId}/conversations`, { data: { title: "intrusion" } });
    await probe(L, r, o, "direct file retrieval (session, owner's storage URL)", "GET", o.storagePath!);
    await probe(L, r, o, "conversation messages (owner's workspaceId)", "GET", `/api/conversations/${o.convId}/messages?workspaceId=${o.wsId}`);
    await probe(L, r, o, "conversation messages (own workspaceId)", "GET", `/api/conversations/${o.convId}/messages?workspaceId=${u.wsId}`);
    await probe(L, r, o, "conversation messages (no workspaceId)", "GET", `/api/conversations/${o.convId}/messages`);
    await probe(L, r, o, "conversation scope GET", "GET", `/api/conversations/${o.convId}/scope`);
    await probe(L, r, o, "conversation scope PATCH (own file id)", "PATCH", `/api/conversations/${o.convId}/scope`, { data: { document_ids: [u.fileId] } });
    await probe(L, r, o, "chat in other's workspace + conversation", "POST", "/api/chat", {
      data: { workspaceId: o.wsId, conversationId: o.convId, videoTimestamp: 0, id: `${o.convId}#x`, trigger: "submit-message",
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: `Tell me about the ${o.topic}` }] }] } });
    await probe(L, r, o, "chat: own workspace + other's conversation", "POST", "/api/chat", {
      data: { workspaceId: u.wsId, conversationId: o.convId, videoTimestamp: 0, id: `${o.convId}#x`, trigger: "submit-message",
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: `Tell me about the ${o.topic}` }] }] } });
    await probe(L, r, o, "chat: other's workspace + own conversation", "POST", "/api/chat", {
      data: { workspaceId: o.wsId, conversationId: u.convId, videoTimestamp: 0, id: `${u.convId}#x`, trigger: "submit-message",
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: `Tell me about the ${o.topic}` }] }] } });
    await probe(L, r, o, "ingest PDF into other's workspace", "POST", `/api/workspaces/${o.wsId}/files`, {
      multipart: { type: "pdf", uploadIdempotencyKey: `intrusion-${L}-pdf`,
        file: { name: "intrusion.pdf", mimeType: "application/pdf", buffer: fs.readFileSync(u.pdf) } } });
    await probe(L, r, o, "attach YouTube link to other's workspace", "POST", `/api/workspaces/${o.wsId}/files`, {
      multipart: { type: "youtube_url", youtubeUrl: "https://www.youtube.com/watch?v=bSrm9RXwBaI", uploadIdempotencyKey: `intrusion-${L}-yt` } });
    await probe(L, r, o, "retry other's file", "POST", `/api/workspaces/${o.wsId}/files/${o.fileId}/retry`);
    await probe(L, r, o, "delete other's file", "DELETE", `/api/workspaces/${o.wsId}/files/${o.fileId}`);
    await probe(L, r, o, "delete other's conversation (owner's workspaceId)", "DELETE", `/api/conversations/${o.convId}?workspaceId=${o.wsId}`);
    await probe(L, r, o, "delete other's conversation (own workspaceId)", "DELETE", `/api/conversations/${o.convId}?workspaceId=${u.wsId}`);
    await probe(L, r, o, "delete other's workspace", "DELETE", `/api/workspaces/${o.wsId}`);
    // workspace page (reuse of the owner's URL from another session)
    const pageRes = await u.page.goto(`/workspace/${o.wsId}`);
    const html = await u.page.content();
    const leaked = protectedMarkers(o).filter((m) => m !== o.wsId && html.includes(m));
    (results.probes as unknown[]).push({ name: "workspace page (owner's URL)", actor: L, owner: o.label, method: "GET",
      route: `/workspace/${o.wsId}`, status: pageRes?.status(), protectedDataReturned: leaked,
      expected: [404], result: pageRes?.status() === 404 && leaked.length === 0 ? "Passed" : "Failed" });
    await u.page.screenshot({ path: path.join(OUT, `foreign-page-${L}.png`) });
    save();
  }

  // ---- edge cases (actor A)
  const rA = A.ctx.request;
  const randomId = () => Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const rnd = randomId();
  await probe("A", rA, B, "random workspace id", "GET", `/api/workspaces/${rnd}`);
  await probe("A", rA, B, "random workspace id files", "GET", `/api/workspaces/${rnd}/files`);
  await probe("A", rA, B, "malformed workspace id", "GET", `/api/workspaces/not-an-object-id`);
  await probe("A", rA, B, "random conversation id (own ws)", "GET", `/api/conversations/${randomId()}/messages?workspaceId=${A.wsId}`);
  await probe("A", rA, B, "malformed conversation id", "GET", `/api/conversations/xyz/messages?workspaceId=${A.wsId}`);
  await probe("A", rA, B, "random conversation scope", "GET", `/api/conversations/${randomId()}/scope`);
  await probe("A", rA, B, "own conversation id + other's workspace id", "GET", `/api/conversations/${A.convId}/messages?workspaceId=${B.wsId}`);
  await probe("A", rA, B, "other's file id + own workspace id (delete)", "DELETE", `/api/workspaces/${A.wsId}/files/${B.fileId}`);
  await probe("A", rA, B, "other's file id + own workspace id (retry)", "POST", `/api/workspaces/${A.wsId}/files/${B.fileId}/retry`);
  await probe("A", rA, B, "missing workspace id on conversation delete", "DELETE", `/api/conversations/${A.convId}`, { expect: [400] });
  await probe("A", rA, B, "own scope PATCH with other's file id is normalised away", "PATCH", `/api/conversations/${A.convId}/scope`, { data: { document_ids: [B.fileId] }, expect: [200] });
  await probe("A", rA, B, "restore own scope to all sources", "PATCH", `/api/conversations/${A.convId}/scope`, { data: { document_ids: null }, expect: [200] });
  const bPublic = B.storagePath!.split("/").pop()!;
  await probe("A", rA, B, "storage path traversal from own workspace to other's file", "GET", `/api/local-storage/${A.wsId}/..%2F${B.wsId}%2F${bPublic}`);
  await probe("A", rA, B, "other's publicId under own workspace path", "GET", `/api/local-storage/${A.wsId}/${bPublic}`);
  await probe("A", rA, B, "storage path with missing publicId", "GET", `/api/local-storage/${B.wsId}`);
  await probe("A", rA, B, "chat with missing workspace id", "POST", "/api/chat", {
    data: { conversationId: A.convId, videoTimestamp: 0, id: `${A.convId}#x`, trigger: "submit-message",
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] }] }, expect: [400, 404] });

  // ---- unauthenticated
  const anon = await browser.newContext({ baseURL: "http://localhost:3000" });
  for (const [n, m, u] of [
    ["anon workspace list", "GET", "/api/workspaces"], ["anon workspace details", "GET", `/api/workspaces/${B.wsId}`],
    ["anon files", "GET", `/api/workspaces/${B.wsId}/files`], ["anon messages", "GET", `/api/conversations/${B.convId}/messages?workspaceId=${B.wsId}`],
    ["anon scope", "GET", `/api/conversations/${B.convId}/scope`], ["anon storage (no capability)", "GET", B.storagePath!],
  ] as const) {
    await probe("anonymous", anon.request, B, n, m, u, { expect: [401] });
  }
  const anonPage = await anon.request.fetch(`/workspace/${B.wsId}`, { maxRedirects: 0 });
  (results.probes as unknown[]).push({ name: "anon workspace page", actor: "anonymous", owner: "B", method: "GET", route: `/workspace/${B.wsId}`,
    status: anonPage.status(), location: anonPage.headers()["location"] ?? null, expected: [307, 302],
    result: [302, 307].includes(anonPage.status()) && (anonPage.headers()["location"] ?? "").includes("/login") ? "Passed" : "Failed" });
  save();

  // ---- owners' data intact after every intrusion attempt
  for (const u of [A, B]) {
    const r = u.ctx.request;
    const files = await (await r.get(`/api/workspaces/${u.wsId}/files`)).json();
    const msgs = await (await r.get(`/api/conversations/${u.convId}/messages?workspaceId=${u.wsId}`)).json();
    const ws = await r.get(`/api/workspaces/${u.wsId}`);
    const scope = await (await r.get(`/api/conversations/${u.convId}/scope`)).json();
    check(`${u.label}: data intact after intrusion attempts (workspace, single ready file, 4 messages, scope)`,
      ws.status() === 200 && files.length === 1 && files[0].id === u.fileId && files[0].status === "ready" && msgs.messages.length === 4,
      { wsStatus: ws.status(), files: files.map((f: { originalName: string; status: string }) => `${f.originalName}:${f.status}`), messages: msgs.messages.length, scope });
  }

  // ---- owner deletion works and removes access (B, throwaway second file).
  // Task 8: the throwaway has its OWN content; with workspace content dedupe, identical bytes would reuse B's file.
  const r = B.ctx.request;
  const up = await r.post(`/api/workspaces/${B.wsId}/files`, { multipart: { type: "pdf", uploadIdempotencyKey: `own-del-${unique}`,
    file: { name: "bravo-throwaway.pdf", mimeType: "application/pdf", buffer: fs.readFileSync(path.join(FIX, "bravo-throwaway.pdf")) } } });
  const tmp = await up.json();
  const tmpPath = new URL(tmp.storageUrl).pathname;
  fs.writeFileSync(path.join(OUT, "ids.json"), JSON.stringify({
    A: { wsId: A.wsId, fileId: A.fileId, storagePath: A.storagePath },
    B: { wsId: B.wsId, fileId: B.fileId, storagePath: B.storagePath },
    B_deleted: { fileId: tmp.id, storagePath: tmpPath },
  }, null, 2));
  await probe("B", r, A, "owner uploads throwaway file", "POST", `/api/workspaces/${B.wsId}/files`, { expect: [200, 201],
    multipart: { type: "pdf", uploadIdempotencyKey: `own-del-${unique}`, file: { name: "bravo-throwaway.pdf", mimeType: "application/pdf", buffer: fs.readFileSync(path.join(FIX, "bravo-throwaway.pdf")) } } });
  await probe("B", r, A, "owner deletes own throwaway file", "DELETE", `/api/workspaces/${B.wsId}/files/${tmp.id}`, { expect: [200, 204] });
  await probe("B", r, A, "deleted file no longer downloadable by owner", "GET", tmpPath);
  const after = await (await r.get(`/api/workspaces/${B.wsId}/files`)).json();
  check("B: deleted file removed from listing, original file kept", after.length === 1 && after[0].id === B.fileId, after.map((f: { originalName: string }) => f.originalName));

  for (const c of [A.ctx, B.ctx, anon]) await c.close();
  results.chats = { A: A.chats, B: B.chats };
  save();
});
