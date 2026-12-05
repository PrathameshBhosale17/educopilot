"""Task 9 — youtube-rag root cause: isolated traced instance (:8015, demo storage, real models), ingest the spec's
video wdaBwIv7Jso, ask the spec's question N times, and report the TRACE lines (raw model JSON + _finalize decision)
and canonical-layer log lines (decline / support / verification). Usage: python -X utf8 yt_trace.py <jwks> <workdir> <runs> <out.json>"""
import json, os, re, sys, time, uuid
import httpx
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ai_eval as E  # reuse token/instance helpers

JWKS, WORK, RUNS, OUT = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
E.JWKS, E.WORK = JWKS, WORK
os.makedirs(WORK, exist_ok=True)
URL = "https://youtu.be/wdaBwIv7Jso"
DOC = "e5" * 12
orig = E.subprocess.Popen


def popen(args, **kw):  # add --trace to the instance command
    return orig(args + ["--trace"], **kw)


E.subprocess.Popen = popen
p = E.start_instance(8015, False)
try:
    r = httpx.post("http://127.0.0.1:8015/v1/ingest", timeout=600, headers={"Authorization": "Bearer " + E.token("team4a-ingestion", "ingest")},
                   json={"document_id": DOC, "file_type": "youtube", "file_url": URL, "title": URL})
    ingest = {"status": r.status_code, "chunks": r.json().get("chunks_indexed")}
    runs = []
    for i in range(RUNS):
        for mode, path in (("query", "/api/v1/query"), ("stream", "/api/v1/query/stream"), ("stream-draft", "/api/v1/query/stream?draft=1")):
            body = {"query": "What is this video about?", "session_id": str(uuid.uuid4()), "retrieval_config": {"document_ids": [DOC]}}
            hdr = {"Authorization": "Bearer " + E.token("team4b-query", "query")}
            if mode == "query":
                q = httpx.post("http://127.0.0.1:8015" + path, timeout=600, headers=hdr, json=body).json()
            else:
                q = {}
                with httpx.stream("POST", "http://127.0.0.1:8015" + path, timeout=600, headers=hdr, json=body) as rs:
                    for line in rs.iter_lines():
                        if line.strip():
                            ev = json.loads(line)
                            if ev.get("type") in ("done", "error"):
                                q = ev
            runs.append({"mode": mode, "answer": q.get("answer", "")[:200], "citations": len(q.get("source_attributions", [])), "chunks": (q.get("retrieval_metadata") or {}).get("chunks_retrieved")})
        print(runs[-1], flush=True)
    time.sleep(1)
finally:
    p.terminate()
    time.sleep(1)
log = open(os.path.join(WORK, "instance-8015.log"), encoding="utf-8", errors="replace").read()
traces = [json.loads(l[6:]) for l in log.splitlines() if l.startswith("TRACE ")]
canon = [l for l in log.splitlines() if re.search(r"declines|not supported|could not be verified|withheld", l)]
json.dump({"video": URL, "ingest": ingest, "runs": runs, "traces": traces, "canonical_log": canon}, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps({"traces": traces, "canonical_log": canon}, ensure_ascii=False)[:2500])
