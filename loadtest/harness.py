"""EduCopilot concurrent-user load test harness.

Drives the REAL Next.js frontend over HTTP exactly like browsers do (Auth.js login cookie, workspace,
conversation and upload APIs, the streamed /api/chat endpoint), so every request passes through the
frontend, MongoDB, the service-token boundary, the FastAPI backend, embedded Qdrant and Ollama.

Every request is written to a JSONL file with timings and correctness checks. Nothing is aggregated
or edited by hand: summaries are computed later by report_data.py from these raw files.

Commands (run with the project venv, from the repository root):
  python loadtest/harness.py setup   --users 30
  python loadtest/harness.py chat    --levels 1,2,5,10,20 --reps 3 [--mode same|varied]
  python loadtest/harness.py ingest  --levels 1,2,5,10,20 --reps 2
  python loadtest/harness.py mixed   --levels 2,10,20 --reps 2
  python loadtest/harness.py ratelimit
  python loadtest/harness.py isolation
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import secrets
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
BASE = "http://localhost:3100"
OLLAMA = "http://127.0.0.1:11434"
STATE = ROOT / "data" / "loadtest" / "state.json"          # gitignored: holds synthetic passwords
PDF_DIR = ROOT / "data" / "loadtest" / "pdfs"
RAW = ROOT / "loadtest" / "results" / "raw"
CHAT_TIMEOUT = 360.0                                       # client-side ceiling; backend deadline is 120 s
UPLOAD_TIMEOUT = 600.0
DECLINE = "do not provide enough context"

QUESTIONS = {
    "code": "According to my course notes, what is the official project code of the Veltrani River project?",
    "engineer": "According to my course notes, who was the lead engineer of the Veltrani River Hydro Station?",
    "year": "According to my course notes, in which year did the Veltrani River Hydro Station open?",
}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def log_event(name: str, **extra) -> None:
    RAW.mkdir(parents=True, exist_ok=True)
    with open(RAW / "events.jsonl", "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"ts": now_iso(), "t": time.time(), "event": name, **extra}) + "\n")


def append(name: str, record: dict) -> None:
    RAW.mkdir(parents=True, exist_ok=True)
    with open(RAW / f"{name}.jsonl", "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")


def load_state() -> dict:
    return json.loads(STATE.read_text()) if STATE.exists() else {"users": {}}


def save_state(state: dict) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state, indent=2))


def manifest(folder: str) -> dict:
    return json.loads((PDF_DIR / folder / "manifest.json").read_text())


def ollama_ps() -> list:
    try:
        return httpx.get(f"{OLLAMA}/api/ps", timeout=5).json().get("models", [])
    except Exception as exc:  # noqa: BLE001
        return [{"error": type(exc).__name__}]


# --------------------------------------------------------------------------- sessions
class User:
    def __init__(self, k: int, record: dict):
        self.k = k
        self.rec = record
        self.client = httpx.AsyncClient(base_url=BASE, timeout=httpx.Timeout(CHAT_TIMEOUT, connect=15),
                                        follow_redirects=False)

    async def login(self) -> None:
        csrf = (await self.client.get("/api/auth/csrf")).json()["csrfToken"]
        r = await self.client.post("/api/auth/callback/credentials", data={
            "csrfToken": csrf, "email": self.rec["email"], "password": self.rec["password"],
            "callbackUrl": f"{BASE}/dashboard"})
        if r.status_code not in (200, 302):
            raise RuntimeError(f"login failed for user {self.k}: {r.status_code}")
        session = (await self.client.get("/api/auth/session")).json()
        if not session or not session.get("user"):
            raise RuntimeError(f"no session for user {self.k}")

    async def close(self) -> None:
        await self.client.aclose()


async def sign_in_users(state: dict, ks: list[int]) -> dict[int, User]:
    users = {k: User(k, state["users"][str(k)]) for k in ks}
    for user in users.values():          # sequential: login cost is not part of the measurement
        await user.login()
    return users


# --------------------------------------------------------------------------- setup
async def cmd_setup(args) -> None:
    state = load_state()
    base = manifest("base")
    async with httpx.AsyncClient(base_url=BASE, timeout=60) as anon:
        for k in range(1, args.users + 1):
            if str(k) in state["users"] and state["users"][str(k)].get("base_file_id"):
                continue
            rec = state["users"].get(str(k)) or {
                "email": f"loadtest.user{k:03d}@example.test",
                "password": secrets.token_urlsafe(18),
                "name": f"Load Test User {k:03d}",
            }
            if "registered" not in rec:
                r = await anon.post("/api/auth/signup", json={"name": rec["name"], "email": rec["email"],
                                                              "password": rec["password"],
                                                              "confirmPassword": rec["password"]})
                if r.status_code not in (201, 409):
                    raise RuntimeError(f"signup {k}: {r.status_code} {r.text[:200]}")
                rec["registered"] = True
            state["users"][str(k)] = rec
            save_state(state)
            user = User(k, rec)
            await user.login()
            if "workspace_id" not in rec:
                r = await user.client.post("/api/workspaces", json={"name": f"Load test {k:03d}"})
                r.raise_for_status()
                rec["workspace_id"] = r.json()["id"]
            pdf = PDF_DIR / "base" / base[str(k)]["file"]
            t0 = time.perf_counter()
            r = await user.client.post(f"/api/workspaces/{rec['workspace_id']}/files",
                                       data={"type": "pdf", "uploadIdempotencyKey": str(uuid.uuid4())},
                                       files={"file": (pdf.name, pdf.read_bytes(), "application/pdf")},
                                       timeout=UPLOAD_TIMEOUT)
            body = r.json()
            print(f"user {k:03d}: upload {r.status_code} status={body.get('status')} "
                  f"in {time.perf_counter() - t0:.1f}s")
            if body.get("status") != "ready":
                raise RuntimeError(f"base upload not ready for user {k}: {body}")
            rec["base_file_id"] = body["id"]
            rec["facts"] = base[str(k)]
            save_state(state)
            await user.close()
    print(f"setup complete: {len(state['users'])} users")


# --------------------------------------------------------------------------- chat
def parse_sse(line: str):
    if not line.startswith("data:"):
        return None
    payload = line[5:].strip()
    if payload == "[DONE]":
        return {"type": "__done__"}
    try:
        return json.loads(payload)
    except json.JSONDecodeError:
        return {"type": "__unparsed__", "raw": payload[:200]}


def correctness(answer: str, citations: list, own: dict, everyone: dict, own_file_ids: set, field: str) -> dict:
    others_codes = [u["code"] for kk, u in everyone.items() if int(kk) != own["user"]]
    others_names = [u["engineer"] for kk, u in everyone.items() if int(kk) != own["user"]]
    leak_terms = [c for c in others_codes if c in answer] + [n for n in others_names if n in answer]
    # any project-code-shaped token that is not this user's own code is also a leak
    for code in re.findall(r"VX-\d{3}-[A-Z]+", answer):
        if code != own["code"] and code not in leak_terms:
            leak_terms.append(code)
    cited = [c for c in citations if isinstance(c, dict)]
    cited_ids = [c.get("fileId") for c in cited]
    foreign = [c for c in cited_ids if c not in own_file_ids]
    expected = {"code": own["code"], "engineer": own["engineer"], "year": str(own["year"])}[field]
    declined = DECLINE in answer
    pages = [c.get("location") for c in cited]
    return {
        "declined": declined,
        "correct_fact": expected in answer,
        "leak_terms": leak_terms,
        "citations": len(cited_ids),
        "foreign_citations": foreign,
        "citation_pages": pages,
        "citation_files": [c.get("sourceFile") for c in cited],
        # the asked fact is printed on page 1 of the user's own PDF
        "citations_point_to_fact_page": bool(cited) and all(p == 1 for p in pages),
    }


async def ask(user: User, question: str, field: str, conversation_id: str, everyone: dict,
              label: dict, start_at: float) -> dict:
    rec = user.rec
    message_id = f"lt-{uuid.uuid4()}"
    body = {"messages": [{"id": message_id, "role": "user", "parts": [{"type": "text", "text": question}]}],
            "workspaceId": rec["workspace_id"], "conversationId": conversation_id}
    delay = start_at - time.perf_counter()
    if delay > 0:
        await asyncio.sleep(delay)
    t0 = time.perf_counter()
    out = {**label, "user": user.k, "field": field, "conversation_id": conversation_id,
           "client_message_id": message_id, "start_wall": time.time(), "status": None, "ttfb_s": None,
           "ttft_s": None, "total_s": None, "outcome": None, "error": None, "answer": "", "citations": []}
    text_parts, citations, error_text = [], [], None
    try:
        async with user.client.stream("POST", "/api/chat", json=body) as r:
            out["status"] = r.status_code
            out["ttfb_s"] = time.perf_counter() - t0
            if r.status_code != 200:
                out["error"] = (await r.aread()).decode("utf-8", "replace")[:300]
                out["outcome"] = f"http_{r.status_code}"
            else:
                async for line in r.aiter_lines():
                    event = parse_sse(line)
                    if not event:
                        continue
                    kind = event.get("type")
                    if kind == "text-delta":
                        if out["ttft_s"] is None:
                            out["ttft_s"] = time.perf_counter() - t0
                        text_parts.append(event.get("delta", ""))
                    elif kind == "data-citations":
                        citations = event.get("data") or []
                    elif kind == "error":
                        error_text = event.get("errorText")
    except httpx.TimeoutException:
        out["outcome"] = "client_timeout"
    except httpx.HTTPError as exc:
        out["outcome"] = "transport_error"
        out["error"] = type(exc).__name__
    out["total_s"] = time.perf_counter() - t0
    answer = "".join(text_parts)
    out["answer"] = answer
    out["citations"] = citations
    if out["outcome"] is None:
        if error_text:
            out["outcome"], out["error"] = "stream_error", error_text[:300]
        elif not answer.strip():
            out["outcome"] = "empty_answer"
        else:
            out["outcome"] = "declined" if DECLINE in answer else "answered"
    own = rec["facts"]
    own_ids = {rec["base_file_id"], *rec.get("extra_file_ids", [])}
    out["check"] = correctness(answer, citations, own, everyone, own_ids, field)
    return out


async def new_conversations(users: dict[int, User]) -> dict[int, str]:
    convs = {}
    for k, user in users.items():
        r = await user.client.post(f"/api/workspaces/{user.rec['workspace_id']}/conversations", json={})
        r.raise_for_status()
        convs[k] = r.json()["id"]
    return convs


async def verify_history(user: User, result: dict) -> dict:
    """Stored conversation must hold exactly this user's question and (if answered) this answer."""
    r = await user.client.get(f"/api/conversations/{result['conversation_id']}/messages",
                              params={"workspaceId": user.rec["workspace_id"]})
    if r.status_code != 200:
        return {"history_ok": False, "history_note": f"http {r.status_code}"}
    data = r.json()
    messages = data if isinstance(data, list) else data.get("messages", [])
    users_msgs = [m for m in messages if m.get("role") == "user"]
    asst = [m for m in messages if m.get("role") == "assistant"]
    note = []
    ok = len(users_msgs) == 1
    if not ok:
        note.append(f"{len(users_msgs)} user messages")
    if result["outcome"] in ("answered", "declined"):
        stored = (asst[-1].get("content") if asst else "") or ""
        if not asst or stored.strip() != result["answer"].strip():
            ok = False
            note.append("stored answer differs from streamed answer")
    return {"history_ok": ok, "history_note": "; ".join(note), "history_counts": [len(users_msgs), len(asst)]}


async def run_chat_batch(users: dict[int, User], everyone: dict, scenario: str, level: int, rep: int,
                         mode: str) -> list[dict]:
    convs = await new_conversations(users)
    fields = list(QUESTIONS)
    start_at = time.perf_counter() + 1.0          # common start instant for all virtual users
    log_event("batch_start", scenario=scenario, level=level, rep=rep, ollama=ollama_ps())
    wall0 = time.time()
    tasks = []
    for i, (k, user) in enumerate(users.items()):
        field = "code" if mode == "same" else fields[i % len(fields)]
        label = {"scenario": scenario, "level": level, "rep": rep, "mode": mode}
        tasks.append(ask(user, QUESTIONS[field], field, convs[k], everyone, label, start_at))
    results = await asyncio.gather(*tasks)
    wall = time.time() - wall0 - 1.0
    for res in results:
        res.update(await verify_history(users[res["user"]], res))
        res["batch_wall_s"] = wall
        append(scenario, res)
    log_event("batch_end", scenario=scenario, level=level, rep=rep, wall_s=wall)
    return results


def short(results: list[dict]) -> str:
    outcomes = {}
    for r in results:
        outcomes[r["outcome"]] = outcomes.get(r["outcome"], 0) + 1
    totals = sorted(r["total_s"] for r in results)
    leaks = sum(1 for r in results if r["check"]["leak_terms"] or r["check"]["foreign_citations"])
    return (f"outcomes={outcomes} max={totals[-1]:.1f}s min={totals[0]:.1f}s leaks={leaks} "
            f"history_bad={sum(1 for r in results if not r.get('history_ok', True))}")


async def cooldown(seconds: float = 12.0) -> None:
    # lets in-flight backend work finish and the generator's 5 s failure breaker reset
    await asyncio.sleep(seconds)


async def cmd_chat(args) -> None:
    state = load_state()
    everyone = {k: v["facts"] for k, v in state["users"].items()}
    levels = [int(x) for x in args.levels.split(",")]
    users = await sign_in_users(state, list(range(1, max(levels) + 1)))
    try:
        for rep in range(1, args.reps + 1):
            for level in levels:
                subset = {k: users[k] for k in range(1, level + 1)}
                results = await run_chat_batch(subset, everyone, args.scenario, level, rep, args.mode)
                print(f"[{args.scenario}] rep {rep} level {level:>2}: {short(results)}", flush=True)
                await cooldown()
    finally:
        for user in users.values():
            await user.close()


# --------------------------------------------------------------------------- ingestion
async def upload(user: User, pdf: Path, label: dict, start_at: float) -> dict:
    delay = start_at - time.perf_counter()
    if delay > 0:
        await asyncio.sleep(delay)
    out = {**label, "user": user.k, "file": pdf.name, "start_wall": time.time(), "status": None,
           "total_s": None, "outcome": None, "error": None, "file_id": None, "file_status": None}
    t0 = time.perf_counter()
    try:
        r = await user.client.post(f"/api/workspaces/{user.rec['workspace_id']}/files",
                                   data={"type": "pdf", "uploadIdempotencyKey": str(uuid.uuid4())},
                                   files={"file": (pdf.name, pdf.read_bytes(), "application/pdf")},
                                   timeout=UPLOAD_TIMEOUT)
        out["status"] = r.status_code
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        out["file_id"] = body.get("id")
        out["file_status"] = body.get("status")
        out["error"] = body.get("processingError") or body.get("error")
        out["outcome"] = "ready" if body.get("status") == "ready" else (
            f"failed:{body.get('status')}" if r.status_code < 300 else f"http_{r.status_code}")
    except httpx.TimeoutException:
        out["outcome"] = "client_timeout"
    except httpx.HTTPError as exc:
        out["outcome"], out["error"] = "transport_error", type(exc).__name__
    out["total_s"] = time.perf_counter() - t0
    return out


async def delete_file(user: User, file_id: str) -> int:
    r = await user.client.delete(f"/api/workspaces/{user.rec['workspace_id']}/files/{file_id}", timeout=120)
    return r.status_code


def make_pdf_set(tag: str, count: int) -> dict:
    folder = PDF_DIR / tag.lower()
    if not (folder / "manifest.json").exists():
        subprocess.run([sys.executable, str(ROOT / "loadtest" / "make_pdfs.py"), str(folder), str(count), tag],
                       check=True, capture_output=True)
    return manifest(tag.lower())


async def run_ingest_batch(users: dict[int, User], scenario: str, level: int, rep: int, tag: str,
                           start_at: float) -> list[dict]:
    files = make_pdf_set(tag, 50)
    label = {"scenario": scenario, "level": level, "rep": rep, "tag": tag}
    tasks = [upload(u, PDF_DIR / tag.lower() / files[str(k)]["file"], label, start_at) for k, u in users.items()]
    return await asyncio.gather(*tasks)


async def cmd_ingest(args) -> None:
    state = load_state()
    levels = [int(x) for x in args.levels.split(",")]
    users = await sign_in_users(state, list(range(1, max(levels) + 1)))
    try:
        for rep in range(1, args.reps + 1):
            for level in levels:
                tag = f"I{level}R{rep}{secrets.token_hex(2).upper()}"
                subset = {k: users[k] for k in range(1, level + 1)}
                log_event("batch_start", scenario="ingest", level=level, rep=rep, ollama=ollama_ps())
                wall0 = time.time()
                results = await run_ingest_batch(subset, "ingest", level, rep, tag, time.perf_counter() + 1.0)
                wall = time.time() - wall0 - 1.0
                deletes = {}
                for res in results:                       # clean up: keep only each user's base document
                    if res["file_id"]:
                        deletes[res["user"]] = await delete_file(users[res["user"]], res["file_id"])
                for res in results:
                    res["batch_wall_s"] = wall
                    res["cleanup_delete_status"] = deletes.get(res["user"])
                    append("ingest", res)
                log_event("batch_end", scenario="ingest", level=level, rep=rep, wall_s=wall)
                outcomes = {}
                for r in results:
                    outcomes[r["outcome"]] = outcomes.get(r["outcome"], 0) + 1
                tt = sorted(r["total_s"] for r in results)
                print(f"[ingest] rep {rep} level {level:>2}: outcomes={outcomes} min={tt[0]:.1f}s max={tt[-1]:.1f}s "
                      f"wall={wall:.1f}s", flush=True)
                await cooldown(8)
    finally:
        for user in users.values():
            await user.close()


# --------------------------------------------------------------------------- mixed
async def cmd_mixed(args) -> None:
    """Half of the users ask questions while the other half upload new PDFs at the same instant."""
    state = load_state()
    everyone = {k: v["facts"] for k, v in state["users"].items()}
    levels = [int(x) for x in args.levels.split(",")]
    users = await sign_in_users(state, list(range(1, max(levels) + 1)))
    try:
        for rep in range(1, args.reps + 1):
            for level in levels:
                half = level // 2
                chatters = {k: users[k] for k in range(1, half + 1)}
                uploaders = {k: users[k] for k in range(half + 1, level + 1)}
                convs = await new_conversations(chatters)
                tag = f"M{level}R{rep}{secrets.token_hex(2).upper()}"
                start_at = time.perf_counter() + 1.0
                log_event("batch_start", scenario="mixed", level=level, rep=rep, ollama=ollama_ps())
                wall0 = time.time()
                label = {"scenario": "mixed", "level": level, "rep": rep, "mode": "same", "role": "chat"}
                chat_tasks = [ask(u, QUESTIONS["code"], "code", convs[k], everyone, label, start_at)
                              for k, u in chatters.items()]
                upload_task = run_ingest_batch(uploaders, "mixed", level, rep, tag, start_at)
                chat_results, upload_results = await asyncio.gather(asyncio.gather(*chat_tasks), upload_task)
                wall = time.time() - wall0 - 1.0
                for res in chat_results:
                    res.update(await verify_history(chatters[res["user"]], res))
                    res["batch_wall_s"] = wall
                    append("mixed", res)
                for res in upload_results:
                    res["role"] = "upload"
                    res["batch_wall_s"] = wall
                    if res["file_id"]:
                        res["cleanup_delete_status"] = await delete_file(users[res["user"]], res["file_id"])
                    append("mixed", res)
                log_event("batch_end", scenario="mixed", level=level, rep=rep, wall_s=wall)
                ups = {}
                for r in upload_results:
                    ups[r["outcome"]] = ups.get(r["outcome"], 0) + 1
                print(f"[mixed] rep {rep} level {level:>2}: chat {short(list(chat_results))} | uploads={ups}",
                      flush=True)
                await cooldown()
    finally:
        for user in users.values():
            await user.close()


# --------------------------------------------------------------------------- rate limit and isolation
async def cmd_ratelimit(args) -> None:
    """One user sends 25 chat requests within a few seconds. The limit is checked BEFORE the body is
    parsed, so an empty JSON body (400) consumes the budget without asking the model anything."""
    state = load_state()
    users = await sign_in_users(state, [1])
    user = users[1]
    log_event("batch_start", scenario="ratelimit", level=1, rep=1)
    rows = []
    for i in range(25):
        t0 = time.perf_counter()
        r = await user.client.post("/api/chat", content=b"{}", headers={"content-type": "application/json"})
        rows.append({"scenario": "ratelimit", "i": i + 1, "status": r.status_code,
                     "retry_after": r.headers.get("retry-after"), "total_s": time.perf_counter() - t0,
                     "body": r.text[:120]})
    for row in rows:
        append("ratelimit", row)
    log_event("batch_end", scenario="ratelimit", level=1, rep=1)
    counts = {}
    for row in rows:
        counts[row["status"]] = counts.get(row["status"], 0) + 1
    print(f"[ratelimit] statuses={counts}; first 429 at request "
          f"{next((r['i'] for r in rows if r['status'] == 429), None)}")
    await user.close()


async def cmd_isolation(args) -> None:
    """Each of 10 users tries to read, list and use another user's workspace, files and conversation."""
    state = load_state()
    ks = list(range(1, 11))
    users = await sign_in_users(state, ks)
    convs = await new_conversations(users)
    rows = []
    for k in ks:
        victim = state["users"][str(k % 10 + 1)]
        attacker = users[k]
        probes = [
            ("GET workspace", "GET", f"/api/workspaces/{victim['workspace_id']}", None),
            ("GET files", "GET", f"/api/workspaces/{victim['workspace_id']}/files", None),
            ("GET conversations", "GET", f"/api/workspaces/{victim['workspace_id']}/conversations", None),
            ("GET messages", "GET", f"/api/conversations/{convs[k % 10 + 1]}/messages?workspaceId={victim['workspace_id']}", None),
            ("DELETE file", "DELETE", f"/api/workspaces/{victim['workspace_id']}/files/{victim['base_file_id']}", None),
            ("POST chat into victim conversation", "POST", "/api/chat", {
                "messages": [{"id": f"lt-{uuid.uuid4()}", "role": "user",
                              "parts": [{"type": "text", "text": QUESTIONS['code']}]}],
                "workspaceId": victim["workspace_id"], "conversationId": convs[k % 10 + 1]}),
        ]
        for name, method, path, body in probes:
            r = await attacker.client.request(method, path, json=body)
            rows.append({"scenario": "isolation", "attacker": k, "victim": k % 10 + 1, "probe": name,
                         "status": r.status_code, "blocked": r.status_code in (401, 403, 404)})
    # the victim's document must still be there and ready after the DELETE attempts
    for k in ks:
        r = await users[k].client.get(f"/api/workspaces/{state['users'][str(k)]['workspace_id']}/files")
        files = r.json() if isinstance(r.json(), list) else r.json().get("files", [])
        own = [f for f in files if f.get("id") == state["users"][str(k)]["base_file_id"]]
        rows.append({"scenario": "isolation", "attacker": None, "victim": k, "probe": "victim file intact",
                     "status": r.status_code, "blocked": bool(own) and own[0].get("status") == "ready"})
    for row in rows:
        append("isolation", row)
    blocked = sum(1 for r in rows if r["blocked"])
    print(f"[isolation] {blocked}/{len(rows)} checks passed")
    for user in users.values():
        await user.close()


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup"); s.add_argument("--users", type=int, default=30)
    c = sub.add_parser("chat"); c.add_argument("--levels", default="1,2,5,10,20"); c.add_argument("--reps", type=int, default=3)
    c.add_argument("--mode", default="same", choices=["same", "varied"]); c.add_argument("--scenario", default="chat")
    i = sub.add_parser("ingest"); i.add_argument("--levels", default="1,2,5,10,20"); i.add_argument("--reps", type=int, default=2)
    m = sub.add_parser("mixed"); m.add_argument("--levels", default="2,10,20"); m.add_argument("--reps", type=int, default=2)
    sub.add_parser("ratelimit"); sub.add_parser("isolation")
    args = p.parse_args()
    fn = {"setup": cmd_setup, "chat": cmd_chat, "ingest": cmd_ingest, "mixed": cmd_mixed,
          "ratelimit": cmd_ratelimit, "isolation": cmd_isolation}[args.cmd]
    log_event("command_start", command=args.cmd, argv=sys.argv[1:])
    asyncio.run(fn(args))
    log_event("command_end", command=args.cmd)


if __name__ == "__main__":
    main()
