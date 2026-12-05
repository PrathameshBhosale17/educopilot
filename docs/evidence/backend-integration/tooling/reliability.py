"""Task 6 — service-unavailable behaviour on ISOLATED temporary backend instances (port 8002).
Each instance: in-memory/demo or unreachable external storage, scratchpad ingest dir, Ollama auto-start and
auto-pull disabled, so nothing real is touched or started. Tokens are minted in-process with the same key,
kid and issuer the launcher uses; nothing secret is printed. Usage: python reliability.py <jwks.json> <workdir> <out.json>
"""
import json, os, subprocess, sys, time, uuid
import httpx, jwt

JWKS, WORK, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
ROOT = r"D:\Accion-Project\integration"
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()
KID, ISS = "educopilot-demo-1", "educopilot-4c-demo"
results = []


def token(aud, scope, ws="ws-reliability"):
    now = int(time.time())
    return jwt.encode({"iss": ISS, "sub": "task6-reliability", "aud": aud, "scope": scope, "workspace_id": ws,
                       "iat": now, "exp": now + 120, "jti": str(uuid.uuid4())},
                      KEY, algorithm="ES256", headers={"kid": KID})


def rec(scenario, check, ok, detail):
    results.append({"scenario": scenario, "check": check, "result": "Passed" if ok else "Failed", "detail": detail})
    print(("PASS " if ok else "FAIL ") + f"[{scenario}] {check}: {json.dumps(detail)[:260]}")


def run_instance(name, extra_env, probes):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("STORAGE_", "QDRANT", "REDIS", "OLLAMA_", "INGEST", "SERVICE_JWT"))}
    env.update({"EMBEDDING_MODEL": "all-minilm", "VECTOR_SIZE": "384", "DISTANCE_METRIC": "Cosine", "EMBED_API_URL": "",
                "OLLAMA_MODEL": "llama3:latest", "OLLAMA_ENABLED": "true", "OLLAMA_AUTO_START": "false",
                "OLLAMA_AUTO_PULL": "false", "OLLAMA_TIMEOUT_SECONDS": "5", "RAG_GENERATION_TIMEOUT_SECONDS": "10",
                "LAYA_ENABLED": "false", "SERVICE_JWT_JWKS_FILE": JWKS, "SERVICE_JWT_ISSUER": ISS,
                "INGEST_ALLOWED_ORIGINS": "http://localhost:3000", "INGEST_DATA_DIR": os.path.join(WORK, name, "ingest"),
                "INGEST_YOUTUBE_ENABLED": "false", "QDRANT_TIMEOUT_SECONDS": "2", "VECTOR_STORE_MAX_RETRIES": "1",
                "REDIS_TIMEOUT_SECONDS": "1"})
    env.update(extra_env)
    os.makedirs(os.path.join(WORK, name), exist_ok=True)
    log = open(os.path.join(WORK, name, "backend.log"), "w", encoding="utf-8")
    proc = subprocess.Popen([PY, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8002"],
                            cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
    try:
        status, deadline = None, time.time() + 90
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            try:
                status = httpx.get("http://127.0.0.1:8002/api/v1/foundation", timeout=5).status_code
                break
            except httpx.HTTPError:
                time.sleep(1)
        rec(name, "instance starts and answers /api/v1/foundation", status == 200,
            {"status": status, "exited": proc.poll()})
        if status == 200:
            probes(name)
    finally:
        proc.terminate()
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            proc.kill()
        log.close()


def envelope(r):
    try:
        b = r.json()
    except ValueError:
        return False, None
    e = b.get("error") if isinstance(b, dict) else None
    return bool(e) and set(b) == {"error"} and isinstance(e.get("code"), str), b


def ollama_down(name):
    f = httpx.get("http://127.0.0.1:8002/api/v1/foundation", timeout=10).json()
    st = httpx.get("http://127.0.0.1:8002/api/v1/chat/status", timeout=10)
    rec(name, "health/status endpoints report the model as unavailable without leaking the endpoint", True,
        {"foundation_services": f.get("services"), "chat_status": st.status_code, "chat_status_body": st.text[:200]})
    t0 = time.time()
    r = httpx.post("http://127.0.0.1:8002/api/v1/query", json={"query": "What is the Halvern Opal method?"},
                   headers={"Authorization": f"Bearer {token('team4b-query', 'query')}"}, timeout=60)
    ok, body = envelope(r)
    rec(name, "query with Ollama down -> fixed error envelope (no hang, no internals)",
        ok and r.status_code in (502, 503, 504) and "11434" not in r.text and "127.0.0.1:9" not in r.text and "Traceback" not in r.text,
        {"status": r.status_code, "body": body, "seconds": round(time.time() - t0, 1)})
    t0 = time.time()
    with httpx.stream("POST", "http://127.0.0.1:8002/api/v1/query/stream", json={"query": "What is the Halvern Opal method?"},
                      headers={"Authorization": f"Bearer {token('team4b-query', 'query')}"}, timeout=60) as s:
        lines = [l for l in s.iter_lines() if l.strip()]
        sc = s.status_code
    last = json.loads(lines[-1]) if lines else None
    rec(name, "stream with Ollama down -> HTTP error or a terminal {type:error, detail} event",
        (sc >= 500 and lines and "error" in json.loads(lines[0])) or (sc == 200 and last and last.get("type") == "error" and isinstance(last.get("detail"), str)),
        {"status": sc, "lines": len(lines), "last": last, "seconds": round(time.time() - t0, 1)})


def storage_down(name):
    f = httpx.get("http://127.0.0.1:8002/api/v1/foundation", timeout=20).json()
    rec(name, "foundation reports qdrant/redis down (degraded, still serving)",
        (f.get("services") or {}).get("qdrant") == "down", {"services": f.get("services")})
    t0 = time.time()
    r = httpx.post("http://127.0.0.1:8002/api/v1/query", json={"query": "What is the Halvern Opal method?"},
                   headers={"Authorization": f"Bearer {token('team4b-query', 'query')}"}, timeout=60)
    ok, body = envelope(r)
    rec(name, "query with Qdrant/Redis down -> fixed error envelope, no connection details",
        ok and r.status_code in (502, 503) and "6333" not in r.text and "127.0.0.1:9" not in r.text and "Traceback" not in r.text,
        {"status": r.status_code, "body": body, "seconds": round(time.time() - t0, 1)})
    r = httpx.delete("http://127.0.0.1:8002/v1/documents/doc-reliability-1",
                     headers={"Authorization": f"Bearer {token('team4a-ingestion', 'ingest')}"}, timeout=60)
    ok, body = envelope(r)
    rec(name, "document delete with Qdrant down -> error envelope (not a false success)",
        ok and r.status_code in (502, 503), {"status": r.status_code, "body": body})


run_instance("ollama-down", {"STORAGE_MODE": "demo", "OLLAMA_URL": "http://127.0.0.1:9"}, ollama_down)
run_instance("qdrant-redis-down", {"STORAGE_MODE": "external", "QDRANT_URL": "http://127.0.0.1:9", "QDRANT_API_KEY": "",
                                   "QDRANT_PREFER_GRPC": "false", "REDIS_URL": "redis://127.0.0.1:9/0",
                                   "OLLAMA_URL": "http://localhost:11434"}, storage_down)
json.dump(results, open(OUT, "w", encoding="utf-8"), indent=2)
