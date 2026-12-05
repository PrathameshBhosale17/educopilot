"""In-process repro of an isolated demo-mode /v1/ingest with app logging on (no persistent storage)."""
import logging, os, sys, time, uuid, json
sys.path.insert(0, r"D:\Accion-Project\integration")
logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
import jwt
from urllib.parse import quote, unquote
from fastapi.testclient import TestClient
from app.core.config import Settings
from app.main import create_app
JWKS, WORK = sys.argv[1], sys.argv[2]
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()
SECRET = None
for line in open(r"D:\Accion-Project\team4c\.env", encoding="utf-8"):
    if line.strip().startswith("AUTH_SECRET") and "=" in line:
        v = line.split("=", 1)[1].strip(); SECRET = v[1:-1] if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'" else v
ids = json.load(open(r"D:\Accion-Project\integration\docs\evidence\workspace-isolation\live\ids.json"))
sp = ids["A"]["storagePath"]; ws_dir, pub = sp.split("/")[3], unquote(sp.split("/")[4])
now = int(time.time())
cap = jwt.encode({"workspaceId": ws_dir, "publicId": pub, "iss": "edu-copilot-team-c-local-storage",
                  "aud": "local-storage-capability", "iat": now, "exp": now + 600}, SECRET, algorithm="HS256")
tok = jwt.encode({"iss": "educopilot-4c-demo", "sub": "repro", "aud": "team4a-ingestion", "scope": "ingest",
                  "workspace_id": "ws-repro", "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())},
                 KEY, algorithm="ES256", headers={"kid": "educopilot-demo-1"})
s = Settings(_env_file=None, storage_mode="demo", embedding_model="all-minilm", vector_size=384, ollama_url="http://localhost:11434",
             ollama_auto_start=False, ollama_auto_pull=False, service_jwt_jwks_file=JWKS, service_jwt_issuer="educopilot-4c-demo",
             ingest_allowed_origins="http://localhost:3000", ingest_data_dir=os.path.join(WORK, "repro-ingest"), laya_enabled=False)
with TestClient(create_app(s)) as c:
    r = c.post("/v1/ingest", json={"document_id": "repro-doc-1", "file_type": "pdf", "file_url": f"http://localhost:3000{sp.rsplit('/',1)[0]}/{quote(pub)}?capability={quote(cap)}"},
               headers={"Authorization": f"Bearer {tok}"})
    print("STATUS", r.status_code, r.text[:300])
