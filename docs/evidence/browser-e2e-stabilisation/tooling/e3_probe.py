"""Task 7 — what does the model actually say to E3 ("कॉपी कंस्ट्रक्टर क्या है?") on the final build, and which guard
withholds it? Raw unverified text via ?draft=1; evaluated with the current rules. Nothing secret printed."""
import json, sys, time, uuid
import httpx, jwt
sys.path.insert(0, r"D:\Accion-Project\integration")
from app.api.canonical_query import _declines, _echoes_question  # noqa: E402
WS, YT, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
Q = "कॉपी कंस्ट्रक्टर क्या है?"
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()
def tok():
    n = int(time.time())
    return jwt.encode({"iss": "educopilot-4c-demo", "sub": "task7-e3-probe", "aud": "team4b-query", "scope": "query",
                       "workspace_id": WS, "iat": n, "exp": n + 300, "jti": str(uuid.uuid4())}, KEY, algorithm="ES256",
                      headers={"kid": "educopilot-demo-1"})
res = []
for i in range(3):
    draft, done = "", None
    with httpx.stream("POST", "http://127.0.0.1:8001/api/v1/query/stream?draft=1",
                      json={"query": Q, "retrieval_config": {"document_ids": [YT]}},
                      headers={"Authorization": f"Bearer {tok()}"}, timeout=300) as s:
        for line in s.iter_lines():
            if line.strip():
                ev = json.loads(line)
                if ev.get("type") == "draft": draft += ev.get("text", "")
                elif ev.get("type") in ("done", "error"): done = ev
    raw = draft.strip()
    res.append({"trial": i + 1, "raw_model_text": raw[:400], "is_decline": _declines(raw), "is_echo": _echoes_question(raw, Q),
                "final": (done or {}).get("answer", "")[:200], "citations": len((done or {}).get("source_attributions") or [])})
    print(json.dumps(res[-1], ensure_ascii=False))
json.dump(res, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
