"""Task 9 — youtube-rag reproduction: ask the live backend the spec's exact question N times (fresh sessions) via
/api/v1/query/stream?draft=1 (draft events expose the model's raw, unverified text), and classify why each final answer
was or was not withheld. Token minted in-process like Team 4C (never printed).
Usage: python -X utf8 yt_withheld_probe.py <workspace_id> <file_id> <runs> <question> <out.json>"""
import json, re, sys, time, uuid
import httpx, jwt
sys.path.insert(0, r"D:\Accion-Project\integration")
from app.api.canonical_query import _declines  # noqa: E402
from app.services.llm_generator import INSUFFICIENT_CONTEXT  # noqa: E402

WS, FILE, RUNS, Q, OUT = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()


def token():
    now = int(time.time())
    return jwt.encode({"iss": "educopilot-4c-demo", "sub": "task9-yt-probe", "aud": "team4b-query", "scope": "query", "workspace_id": WS,
                       "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())}, KEY, algorithm="ES256", headers={"kid": "educopilot-demo-1"})


runs = []
for i in range(RUNS):
    t0 = time.time()
    draft, final = "", None
    with httpx.stream("POST", "http://127.0.0.1:8001/api/v1/query/stream?draft=1", timeout=600,
                      headers={"Authorization": "Bearer " + token()},
                      json={"query": Q, "session_id": str(uuid.uuid4()), "retrieval_config": {"document_ids": [FILE]}}) as r:
        for line in r.iter_lines():
            if not line.strip():
                continue
            ev = json.loads(line)
            if ev.get("type") == "draft":
                draft += ev.get("text", "")
            elif ev.get("type") in ("done", "error"):
                final = ev
    raw = draft.strip()
    answer = (final or {}).get("answer")
    withheld = answer == INSUFFICIENT_CONTEXT
    reason = None
    if withheld:
        if not raw:
            reason = "no draft text"
        elif not re.search(r"\[C?\d+\]", raw):
            reason = "model answered without any citation label (generator _finalize grounding rule: uncited -> withheld)"
        elif _declines(raw):
            reason = "raw text is a decline"
        else:
            reason = "labels present but withheld (support/verification check)"
    runs.append({"run": i + 1, "seconds": round(time.time() - t0, 1), "withheld": withheld, "reason": reason,
                 "raw_draft_excerpt": raw[:300], "raw_has_labels": bool(re.search(r"\[C?\d+\]", raw)),
                 "final_answer_excerpt": (answer or "")[:200], "citations": len((final or {}).get("source_attributions") or []),
                 "chunks_retrieved": ((final or {}).get("retrieval_metadata") or {}).get("chunks_retrieved")})
    print(json.dumps(runs[-1], ensure_ascii=False)[:400], flush=True)
json.dump({"question": Q, "runs": runs, "withheld": sum(r["withheld"] for r in runs), "of": RUNS}, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
