"""Task 7 — is the identical follow-up answer produced by the backend or by the UI? Two turns in one backend
session (question, then 'Can you say more about that?'), 3 trials. Token minted in-process; nothing secret printed."""
import json, sys, time, uuid
import httpx, jwt
WS, OUT = sys.argv[1], sys.argv[2]
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()
def tok():
    n = int(time.time())
    return jwt.encode({"iss": "educopilot-4c-demo", "sub": "task7-followup-probe", "aud": "team4b-query", "scope": "query",
                       "workspace_id": WS, "iat": n, "exp": n + 300, "jti": str(uuid.uuid4())}, KEY, algorithm="ES256",
                      headers={"kid": "educopilot-demo-1"})
def ask(q, sid):
    r = httpx.post("http://127.0.0.1:8001/api/v1/query", json={"query": q, "session_id": sid, "retrieval_config": None},
                   headers={"Authorization": f"Bearer {tok()}"}, timeout=300).json()
    return r
out = []
for i in range(3):
    a = ask("What is this document about?", None)
    b = ask("Can you say more about that?", a["session_id"])
    out.append({"trial": i + 1, "first": a["answer"][:300], "followup": b["answer"][:300], "identical": a["answer"] == b["answer"],
                "first_citations": len(a["source_attributions"]), "followup_citations": len(b["source_attributions"])})
    print(json.dumps(out[-1])[:500])
json.dump(out, open(OUT, "w"), indent=1)
