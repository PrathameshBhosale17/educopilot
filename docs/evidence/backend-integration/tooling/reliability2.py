"""Task 6 — model-outage behaviour with documents actually indexed (isolated instance on :8002, demo storage).
A local fault-injection proxy on :8003 forwards Ollama embedding/tag calls to the real Ollama and refuses
generation ("gen-down") or refuses everything model-related ("embed-down"). The instance ingests a synthetic
Task 5 PDF through a capability URL minted in-process (AUTH_SECRET loaded the same way as the launcher, never
printed). Usage: python reliability2.py <jwks.json> <workdir> <out.json>
"""
import json, os, subprocess, sys, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote
import httpx, jwt

JWKS, WORK, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
ROOT = r"D:\Accion-Project\integration"
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()
KID, ISS = "educopilot-demo-1", "educopilot-4c-demo"
AUTH_SECRET = None
for line in open(r"D:\Accion-Project\team4c\.env", encoding="utf-8"):
    if line.strip().startswith("AUTH_SECRET") and "=" in line:
        v = line.split("=", 1)[1].strip()
        AUTH_SECRET = v[1:-1] if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'" else v
IDS = json.load(open(r"D:\Accion-Project\integration\docs\evidence\workspace-isolation\live\ids.json"))
STORAGE_PATH = IDS["A"]["storagePath"]          # synthetic Task 5 PDF (isolation-alpha-notes.pdf)
WS_DIR, PUB_ENC = STORAGE_PATH.split("/")[3], STORAGE_PATH.split("/")[4]
MODE = {"value": "gen-down"}
results = []


class Proxy(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _handle(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        model_call = self.path.startswith(("/api/chat", "/api/generate"))
        embed_call = self.path.startswith(("/api/embed", "/api/embeddings"))
        if model_call or (embed_call and MODE["value"] == "embed-down"):
            self.send_response(503); self.send_header("Content-Type", "application/json"); self.end_headers()
            self.wfile.write(b'{"error":"injected outage"}'); return
        r = httpx.request(self.command, "http://127.0.0.1:11434" + self.path, content=body,
                          headers={"Content-Type": self.headers.get("Content-Type", "application/json")}, timeout=120)
        self.send_response(r.status_code)
        self.send_header("Content-Type", r.headers.get("content-type", "application/json"))
        self.send_header("Content-Length", str(len(r.content))); self.end_headers(); self.wfile.write(r.content)

    do_GET = do_POST = do_DELETE = _handle


def token(aud, scope, ws):
    now = int(time.time())
    return jwt.encode({"iss": ISS, "sub": "task6-reliability", "aud": aud, "scope": scope, "workspace_id": ws,
                       "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())}, KEY, algorithm="ES256", headers={"kid": KID})


def capability_url():
    from urllib.parse import unquote
    now = int(time.time())
    cap = jwt.encode({"workspaceId": WS_DIR, "publicId": unquote(PUB_ENC), "iss": "edu-copilot-team-c-local-storage",
                      "aud": "local-storage-capability", "iat": now, "exp": now + 600}, AUTH_SECRET, algorithm="HS256")
    return f"http://localhost:3000{STORAGE_PATH}?capability={quote(cap)}"


def rec(scenario, check, ok, detail):
    results.append({"scenario": scenario, "check": check, "result": "Passed" if ok else "Failed", "detail": detail})
    print(("PASS " if ok else "FAIL ") + f"[{scenario}] {check}: {json.dumps(detail)[:300]}")


def envelope(r):
    try:
        b = r.json()
    except ValueError:
        return False, None
    return isinstance(b, dict) and set(b) == {"error"} and isinstance(b["error"].get("code"), str), b


def start_instance(name):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("STORAGE_", "QDRANT", "REDIS", "OLLAMA_", "INGEST", "SERVICE_JWT"))}
    env.update({"STORAGE_MODE": "demo", "EMBEDDING_MODEL": "all-minilm", "VECTOR_SIZE": "384", "DISTANCE_METRIC": "Cosine",
                "EMBED_API_URL": "", "OLLAMA_URL": "http://127.0.0.1:8003", "OLLAMA_MODEL": "llama3:latest",
                "OLLAMA_ENABLED": "true", "OLLAMA_AUTO_START": "false", "OLLAMA_AUTO_PULL": "false",
                "OLLAMA_TIMEOUT_SECONDS": "30", "RAG_GENERATION_TIMEOUT_SECONDS": "30", "SCORE_THRESHOLD_DEFAULT": "0.25",
                "LAYA_ENABLED": "false", "SERVICE_JWT_JWKS_FILE": JWKS, "SERVICE_JWT_ISSUER": ISS,
                "INGEST_ALLOWED_ORIGINS": "http://localhost:3000", "INGEST_DATA_DIR": os.path.join(WORK, name, "ingest"),
                "INGEST_YOUTUBE_ENABLED": "false"})
    os.makedirs(os.path.join(WORK, name), exist_ok=True)
    log = open(os.path.join(WORK, name, "backend.log"), "w", encoding="utf-8")
    proc = subprocess.Popen([PY, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8002"],
                            cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(90):
        try:
            if httpx.get("http://127.0.0.1:8002/api/v1/foundation", timeout=5).status_code == 200:
                return proc, log
        except httpx.HTTPError:
            time.sleep(1)
    return proc, log


def stop(proc, log):
    proc.terminate()
    try:
        proc.wait(15)
    except subprocess.TimeoutExpired:
        proc.kill()
    log.close()


server = ThreadingHTTPServer(("127.0.0.1", 8003), Proxy)
threading.Thread(target=server.serve_forever, daemon=True).start()
WS = "ws-reliability-1"
try:
    # ---------- generation down, embeddings up
    MODE["value"] = "gen-down"
    proc, log = start_instance("gen-down")
    try:
        r = httpx.post("http://127.0.0.1:8002/v1/ingest", json={"document_id": "rel-doc-1", "file_type": "pdf", "file_url": capability_url()},
                       headers={"Authorization": f"Bearer {token('team4a-ingestion', 'ingest', WS)}"}, timeout=180)
        body = r.json()
        rec("gen-down", "ingest succeeds while only generation is down (embeddings work)", r.status_code == 200 and body.get("state") == "ready",
            {"status": r.status_code, "state": body.get("state"), "chunks_indexed": body.get("chunks_indexed")})
        t0 = time.time()
        r = httpx.post("http://127.0.0.1:8002/api/v1/query", json={"query": "What is the Zephyrin Kestrel protocol?"},
                       headers={"Authorization": f"Bearer {token('team4b-query', 'query', WS)}"}, timeout=120)
        ok, b = envelope(r)
        rec("gen-down", "query with generation down -> 503-class error envelope, no fabricated answer, no internals",
            ok and r.status_code in (502, 503, 504) and "8003" not in r.text and "Traceback" not in r.text,
            {"status": r.status_code, "body": b, "seconds": round(time.time() - t0, 1)})
        t0 = time.time()
        with httpx.stream("POST", "http://127.0.0.1:8002/api/v1/query/stream", json={"query": "What is the Zephyrin Kestrel protocol?"},
                          headers={"Authorization": f"Bearer {token('team4b-query', 'query', WS)}"}, timeout=120) as s:
            lines = [l for l in s.iter_lines() if l.strip()]; sc = s.status_code
        last = json.loads(lines[-1]) if lines else None
        rec("gen-down", "stream with generation down -> terminal {type:error, detail} event (or HTTP error), no done",
            (sc == 200 and bool(last) and last.get("type") == "error" and isinstance(last.get("detail"), str) and not any('"type": "done"' in l or '"type":"done"' in l for l in lines))
            or sc >= 500, {"status": sc, "lines": len(lines), "last": last, "seconds": round(time.time() - t0, 1)})
    finally:
        stop(proc, log)

    # ---------- embeddings down too: ingestion must fail cleanly and index nothing
    MODE["value"] = "embed-down"
    proc, log = start_instance("embed-down")
    try:
        r = httpx.post("http://127.0.0.1:8002/v1/ingest", json={"document_id": "rel-doc-2", "file_type": "pdf", "file_url": capability_url()},
                       headers={"Authorization": f"Bearer {token('team4a-ingestion', 'ingest', WS)}"}, timeout=180)
        ok, b = envelope(r)
        rec("embed-down", "ingest with embeddings down -> 502 envelope (Team 4C maps 502 to 'try again later')",
            ok and r.status_code == 502, {"status": r.status_code, "body": b})
        MODE["value"] = "gen-down"   # embeddings back so the query can run; the failed document must not be retrievable
        r = httpx.post("http://127.0.0.1:8002/api/v1/query", json={"query": "What is the Zephyrin Kestrel protocol?", "retrieval_config": {"document_ids": ["rel-doc-2"]}},
                       headers={"Authorization": f"Bearer {token('team4b-query', 'query', WS)}"}, timeout=120)
        body = r.json()
        rec("embed-down", "failed ingestion leaves nothing retrievable (no partial chunks)",
            r.status_code == 200 and body.get("source_attributions") == [] and (body.get("retrieval_metadata") or {}).get("chunks_retrieved") == 0,
            {"status": r.status_code, "chunks_retrieved": (body.get("retrieval_metadata") or {}).get("chunks_retrieved")})
    finally:
        stop(proc, log)
finally:
    server.shutdown()
json.dump(results, open(OUT, "w", encoding="utf-8"), indent=2)
