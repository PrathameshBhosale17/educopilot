"""Task 10: start the real backend under uvicorn with ENVIRONMENT=production and probe it.
Throwaway key and scratch data directories only; nothing in the repository's data/ is used."""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import jwt
from cryptography.hazmat.primitives.asymmetric import ec

ROOT = Path(r"D:\Accion-Project\integration")
PY = ROOT / ".venv" / "Scripts" / "python.exe"
SCRATCH = Path(sys.argv[1])
SCRATCH.mkdir(parents=True, exist_ok=True)
PORT = 8191

key = ec.generate_private_key(ec.SECP256R1())
jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(key.public_key()))
jwk.update(kid="t10", use="sig", alg="ES256")
(SCRATCH / "jwks.json").write_text(json.dumps({"keys": [jwk]}), encoding="utf-8")

base_env = {k: v for k, v in os.environ.items() if not k.startswith(("SERVICE_JWT_", "ENVIRONMENT", "LEGACY_"))}
base_env.update(STORAGE_MODE="local", QDRANT_LOCAL_PATH=str(SCRATCH / "qdrant"), INGEST_DATA_DIR=str(SCRATCH / "ingest"),
                OLLAMA_ENABLED="false", OLLAMA_AUTO_START="false", OLLAMA_AUTO_PULL="false", VECTOR_SIZE="4",
                ENVIRONMENT="production")


def start(env):
    log = open(SCRATCH / f"uvicorn-{int(time.time()*1000)}.log", "w")
    return subprocess.Popen([str(PY), "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(PORT)],
                            cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT), log


def call(method, host, path, headers=None, timeout=5):
    req = urllib.request.Request(f"http://{host}:{PORT}{path}", method=method, headers=headers or {},
                                 data=b"{}" if method in ("POST", "PUT") else None)
    if method in ("POST", "PUT"):
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode()[:200]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]
    except Exception:
        return None, "unreachable"


report = {}
# 1) refuses to start without service keys
proc, log = start(base_env)
try:
    code = proc.wait(timeout=60)
except subprocess.TimeoutExpired:
    proc.kill(); code = "still running (FAIL)"
log.close()
text = Path(log.name).read_text(errors="replace")
report["no_keys"] = {"exit_code": code, "message_line": next((l for l in text.splitlines() if "unsafe production configuration" in l), None)}

# 2) starts with keys; probe
env = dict(base_env, SERVICE_JWT_JWKS_FILE=str(SCRATCH / "jwks.json"), SERVICE_JWT_ISSUER="t10-issuer")
proc, log = start(env)
for _ in range(120):
    if call("GET", "127.0.0.1", "/healthz")[0] == 200:
        break
    time.sleep(0.5)
lan = sorted({ai[4][0] for ai in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)} - {"127.0.0.1"})
report["reachability"] = {"loopback": call("GET", "127.0.0.1", "/healthz")[0] is not None,
                          **{f"lan_{i+1}": call("GET", ip, "/healthz", timeout=3)[0] is not None for i, ip in enumerate(lan)}}
probes = [("GET", "/healthz"), ("GET", "/api/v1/foundation"), ("GET", "/docs"), ("GET", "/openapi.json"), ("GET", "/"),
          ("POST", "/api/v1/chat"), ("GET", "/api/v1/documents/storage"), ("POST", "/api/v1/sessions"),
          ("POST", "/api/v1/query"), ("POST", "/v1/ingest")]
report["routes"] = {f"{m} {p}": call(m, "127.0.0.1", p) for m, p in probes}
proc.terminate()
try:
    proc.wait(timeout=20)
except subprocess.TimeoutExpired:
    proc.kill()
log.close()
print(json.dumps(report, indent=2))
