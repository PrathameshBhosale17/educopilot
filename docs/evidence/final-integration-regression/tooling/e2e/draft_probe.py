"""Task 7 — is the youtube-rag refusal caused by the new decline patterns?

Asks the live backend the spec's question for the spec's workspace through /api/v1/query/stream?draft=1, which
exposes the model's raw, UNVERIFIED text as draft events. Then evaluates that raw text with the decline logic
before the Task 7 change (saved copy of canonical_query.py) and after it (current file), and runs the support
check. Token minted in-process exactly like Team 4C (same key/kid/issuer as the launcher); nothing secret printed.
Usage: python draft_probe.py <workspace_id> <before_copy.py> <runs> <out.json>
"""
import importlib.util, json, sys, time, uuid
import httpx, jwt

WS, BEFORE, RUNS, OUT = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
sys.path.insert(0, r"D:\Accion-Project\integration")
import app.api.canonical_query as after  # noqa: E402

spec = importlib.util.spec_from_file_location("canonical_query_before", BEFORE)
before = importlib.util.module_from_spec(spec)
spec.loader.exec_module(before)
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()


def token():
    now = int(time.time())
    return jwt.encode({"iss": "educopilot-4c-demo", "sub": "task7-draft-probe", "aud": "team4b-query", "scope": "query",
                       "workspace_id": WS, "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())},
                      KEY, algorithm="ES256", headers={"kid": "educopilot-demo-1"})


results = []
for i in range(RUNS):
    draft, done = "", None
    with httpx.stream("POST", "http://127.0.0.1:8001/api/v1/query/stream?draft=1", json={"query": "What is this video about?"},
                      headers={"Authorization": f"Bearer {token()}"}, timeout=300) as s:
        for line in s.iter_lines():
            if not line.strip():
                continue
            ev = json.loads(line)
            if ev.get("type") == "draft":
                draft += ev.get("text", "")
            elif ev.get("type") in ("done", "error"):
                done = ev
    raw = draft.strip()
    results.append({"run": i + 1, "raw_model_text": raw[:600], "declines_before_change": before._declines(raw),
                    "declines_after_change": after._declines(raw), "final_answer": (done or {}).get("answer", "")[:300],
                    "final_citations": len((done or {}).get("source_attributions") or []),
                    "chunks_retrieved": ((done or {}).get("retrieval_metadata") or {}).get("chunks_retrieved")})
    print(json.dumps(results[-1], ensure_ascii=False)[:700])
json.dump(results, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
