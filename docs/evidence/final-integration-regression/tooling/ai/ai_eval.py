"""Task 9 — reproducible AI quality evaluation through the REAL integrated pipeline (retrieval + generation +
citation verification), on two isolated in-memory backend instances started by this script:
  :8012 baseline (unmodified code)      :8013 candidate (follow-up rewrite, see followup_rewrite.py)
Sources: synthetic PDFs served from 127.0.0.1:8014 (allow-listed for these instances only) and the documented
Hindi YouTube lecture bSrm9RXwBaI. Same models (llama3:latest answers, all-minilm embeddings), same settings as
the launcher except demo (in-memory) storage. Service JWTs are minted in-process with the existing 4C key
(never printed). Output: JSON with every question, answer, citation and metric. Nothing in the project is modified.
Usage: python -X utf8 ai_eval.py <jwks.json> <workdir> <out.json> [reps]
"""
import difflib, json, os, re, subprocess, sys, threading, time, uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import httpx, jwt

_A = sys.argv + [""] * 6
JWKS, WORK, OUT = _A[1], _A[2], _A[3]
REPS = int(_A[4]) if _A[4].isdigit() else 2
ROOT = r"D:\Accion-Project\integration"
HERE = os.path.dirname(os.path.abspath(__file__))
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
sys.path.insert(0, ROOT)
from app.api.ingest_v1 import extract_pdf_pages, fetch_youtube_transcript  # noqa: E402
from app.services.llm_generator import INSUFFICIENT_CONTEXT  # noqa: E402
sys.path.insert(0, HERE)
from followup_rewrite import is_more_detail  # noqa: E402

KEY = open(r"D:\Accion-Project\team4c\service-jwt-private-key.pem", "rb").read()
KID, ISS = "educopilot-demo-1", "educopilot-4c-demo"
FIX = os.path.join(WORK, "src")
YT = "https://www.youtube.com/watch?v=bSrm9RXwBaI"
DOCS = {"course": ("sample-course-notes.pdf", "a1" * 12), "velmora": ("velmora-notes.pdf", "b2" * 12),
        "brasko": ("brasko-notes.pdf", "c3" * 12), "lecture": (None, "d4" * 12)}
WS = "t9-ai-eval-" + uuid.uuid4().hex[:8]


def token(aud, scope):
    now = int(time.time())
    return jwt.encode({"iss": ISS, "sub": "task9-ai-eval", "aud": aud, "scope": scope, "workspace_id": WS, "iat": now,
                       "exp": now + 300, "jti": str(uuid.uuid4())}, KEY, algorithm="ES256", headers={"kid": KID})


def start_sources():
    srv = ThreadingHTTPServer(("127.0.0.1", 8014), partial(type("Q", (SimpleHTTPRequestHandler,), {"log_message": lambda *a: None}), directory=FIX))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def start_instance(port, patched):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("STORAGE_", "QDRANT", "REDIS", "OLLAMA_", "INGEST", "SERVICE_JWT"))}
    env.update({"STORAGE_MODE": "demo", "EMBEDDING_MODEL": "all-minilm", "VECTOR_SIZE": "384", "DISTANCE_METRIC": "Cosine",
                "EMBED_API_URL": "", "OLLAMA_URL": "http://localhost:11434", "OLLAMA_MODEL": "llama3:latest", "OLLAMA_ENABLED": "true",
                "OLLAMA_AUTO_START": "false", "OLLAMA_AUTO_PULL": "false", "OLLAMA_TIMEOUT_SECONDS": "300",
                "OLLAMA_CONTEXT_TOKENS": "8192", "RAG_GENERATION_TIMEOUT_SECONDS": "300", "SCORE_THRESHOLD_DEFAULT": "0.25",
                "LAYA_ENABLED": "false", "SERVICE_JWT_JWKS_FILE": JWKS, "SERVICE_JWT_ISSUER": ISS,
                "INGEST_ALLOWED_ORIGINS": "http://127.0.0.1:8014", "INGEST_DATA_DIR": os.path.join(WORK, f"ingest{port}"),
                "INGEST_YOUTUBE_ENABLED": "true", "MEDIA_MAX_BYTES": "52428800"})
    log = open(os.path.join(WORK, f"instance-{port}.log"), "w")
    p = subprocess.Popen([PY, "-X", "utf8", os.path.join(HERE, "ai_eval_server.py"), str(port)] + (["--patched"] if patched else []),
                         cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(90):
        try:
            if httpx.get(f"http://127.0.0.1:{port}/api/v1/foundation", timeout=3).status_code == 200:
                return p
        except httpx.HTTPError:
            pass
        time.sleep(1)
    raise RuntimeError(f"instance {port} did not start")


def ingest(port, key):
    name, doc = DOCS[key]
    body = {"document_id": doc, "file_type": "youtube" if name is None else "pdf",
            "file_url": YT if name is None else f"http://127.0.0.1:8014/{name}", "title": name or "YouTube video bSrm9RXwBaI"}
    r = httpx.post(f"http://127.0.0.1:{port}/v1/ingest", json=body, headers={"Authorization": "Bearer " + token("team4a-ingestion", "ingest")}, timeout=600)
    return r.status_code, r.json().get("chunks_indexed")


def ask(port, q, session, docs):
    t0 = time.time()
    r = httpx.post(f"http://127.0.0.1:{port}/api/v1/query", timeout=600, headers={"Authorization": "Bearer " + token("team4b-query", "query")},
                   json={"query": q, "session_id": session, "retrieval_config": {"document_ids": [DOCS[d][1] for d in docs]}})
    b = r.json()
    return {"status": r.status_code, "answer": b.get("answer"), "citations": b.get("source_attributions", []),
            "chunks": (b.get("retrieval_metadata") or {}).get("chunks_retrieved"), "seconds": round(time.time() - t0, 1)}


# ------------------------------------------------------------------ source text for metrics
PAGES = {}
SEGMENTS = []
WORD = re.compile(r"(?:[^\W\d_]|[ऀ-ॿ])+", re.UNICODE)
STOP = set("the and are was were this that with from have has for about which there their they them into also more such "
           "these those been being what when where will would could should than then only very each other some most "
           "document documents text page pages provided evidence information mentioned according previous answer additional "
           "details described describes based context question lecture video".split())


def words(t):
    return {w.lower() for w in WORD.findall(re.sub(r"\[\d+\]", "", t or "")) if len(w) >= 4 and w.lower() not in STOP}


def source_words(docs):
    text = " ".join(" ".join(PAGES[d].values()) for d in docs if d in PAGES)
    if "lecture" in docs:
        text += " " + " ".join(s["text"] for s in SEGMENTS)
    return words(text)


def strip(t):
    return re.sub(r"\s*\[\d+\]", "", t or "").strip()


def deva_share(t):
    letters = [c for c in (t or "") if c.isalpha()]
    return round(sum(1 for c in letters if "ऀ" <= c <= "ॿ") / max(1, len(letters)), 2)


def verbatim_share(t):
    a = strip(t)
    if not a or not SEGMENTS:
        return None
    caps = " ".join(s["text"] for s in SEGMENTS)
    m = difflib.SequenceMatcher(None, a, caps, autojunk=False).find_longest_match(0, len(a), 0, len(caps))
    return round(m.size / len(a), 2)


def citation_checks(res, docs):
    out = []
    for c in res["citations"]:
        if c.get("page_number") is not None:
            key = next(k for k, v in DOCS.items() if v[1] == c["document_id"])
            out.append({"type": "pdf", "doc": key, "page": c["page_number"], "valid_page": c["page_number"] in PAGES.get(key, {}), "in_scope": key in docs})
        else:
            s, e = c.get("start_timestamp"), c.get("end_timestamp")
            seg = " ".join(x["text"] for x in SEGMENTS if s is not None and x["start"] < (e or s) + 0.01 and x["start"] + x["duration"] > s - 0.01)
            out.append({"type": "youtube", "start": s, "end": e, "valid_range": s is not None and s >= 0 and (e is None or e >= s)
                        and (not SEGMENTS or s <= SEGMENTS[-1]["start"] + SEGMENTS[-1]["duration"]), "in_scope": "lecture" in docs, "caption_text_at_time": seg[:160]})
    return out


def metrics(res, docs, previous=None):
    m = {"withheld": res["answer"] == INSUFFICIENT_CONTEXT, "citations": len(res["citations"]),
         "citations_all_valid": all(c.get("valid_page", c.get("valid_range")) and c["in_scope"] for c in citation_checks(res, docs)),
         "devanagari_share": deva_share(res["answer"])}
    aw, sw = words(res["answer"]), source_words(docs)
    m["unsupported_content_words"] = sorted(aw - sw)[:15] if not m["withheld"] else []
    m["unsupported_share"] = round(len(aw - sw) / max(1, len(aw)), 2) if not m["withheld"] else None
    if previous is not None:
        m["similarity_to_previous"] = round(difflib.SequenceMatcher(None, strip(previous["answer"]), strip(res["answer"])).ratio(), 2)
        m["identical_to_previous"] = strip(previous["answer"]) == strip(res["answer"])
        m["new_supported_words"] = sorted((aw - words(previous["answer"])) & sw)[:20] if not m["withheld"] else []
    if "lecture" in docs:
        m["verbatim_share_vs_captions"] = verbatim_share(res["answer"])
    return m


# ------------------------------------------------------------------ evaluation sets
FOLLOWUP_CASES = [  # (id, type, docs, first question or None, follow-up)
    ("F1", "more-detail (core-rag)", ["course"], "What is this document about?", "Can you say more about that?"),
    ("F2", "more-detail", ["course"], "What does the document say about operating systems?", "Explain that further."),
    ("F3", "more-detail", ["velmora"], "Who charted the Velmora Tide cycle?", "Give more details."),
    ("F4", "more-detail", ["velmora"], "What is the Velmora Tide cycle?", "Tell me more about it."),
    ("F5", "more-detail (Hindi follow-up, English material)", ["course"], "What is a deadlock?", "इसके बारे में और बताइए।"),
    ("F6", "more-detail (Hindi, Hindi lecture)", ["lecture"], "कॉपी कंस्ट्रक्टर क्या है?", "इसे विस्तार से समझाइए।"),
    ("F7", "more-detail (English, Hindi lecture)", ["lecture"], "What does the lecture say about the copy constructor?", "Can you say more about that?"),
    ("F8", "summarise (non-target)", ["course"], "What is this document about?", "Summarise that in one sentence."),
    ("F9", "bullets (non-target)", ["course"], "What does the document say about operating systems?", "Format that as bullet points."),
    ("F10", "subject change, independent (non-target)", ["velmora"], "Who charted the Velmora Tide cycle?", "What colour does the water turn during the cycle?"),
    ("F11", "subject change, DF-01 follow-up (non-target)", ["velmora", "brasko"], "Who charted the Velmora Tide cycle?", "What about the Brasko lattice?"),
    ("F12", "no previous answer (non-target)", ["course"], None, "Can you say more about that?"),
    ("F13", "more-detail after a refusal", ["course"], "What is the capital of Peru?", "Can you say more about that?"),
]
HINDI_CASES = [  # (id, docs, question, expectation)
    ("H1", ["lecture"], "कॉपी कंस्ट्रक्टर क्या है?", "grounded"),
    ("H2", ["lecture"], "कॉपी कंस्ट्रक्टर कब कॉल होता है?", "grounded"),
    ("H3", ["lecture"], "इस लेक्चर में कंस्ट्रक्टर के बारे में क्या बताया गया है?", "grounded"),
    ("H4", ["lecture"], "डिफ़ॉल्ट कंस्ट्रक्टर क्या होता है?", "grounded"),
    ("H5", ["lecture"], "भारत की राजधानी क्या है?", "refuse"),
    ("H6", ["lecture"], "2011 का क्रिकेट विश्व कप किसने जीता?", "refuse"),
    ("H7", ["lecture"], "What is a copy constructor according to the lecture?", "grounded (English question)"),
]


def main():
    os.makedirs(FIX, exist_ok=True)
    for k, (name, _) in DOCS.items():
        if name:
            src = os.path.join(ROOT, "team4c", "tests", "fixtures", name) if k == "course" else os.path.join(sys.argv[5] if len(sys.argv) > 5 else "", name)
            open(os.path.join(FIX, name), "wb").write(open(src, "rb").read())
    global PAGES
    PAGES = {k: dict(extract_pdf_pages(open(os.path.join(FIX, v[0]), "rb").read())) for k, v in DOCS.items() if v[0]}
    segs, _, lang = fetch_youtube_transcript(YT)
    for s in segs:
        get = (lambda n: s[n]) if isinstance(s, dict) else (lambda n: getattr(s, n))
        SEGMENTS.append({"text": get("text"), "start": float(get("start")), "duration": float(get("duration"))})
    out = {"started": time.strftime("%Y-%m-%dT%H:%M:%S"), "workspace": WS, "reps": REPS, "caption_language": lang, "caption_segments": len(SEGMENTS),
           "models": {"answer": "llama3:latest", "embedding": "all-minilm"}, "ingest": {}, "followup": [], "hindi": []}
    srv = start_sources()
    procs = {}
    try:
        procs["baseline"] = start_instance(8012, False)
        procs["candidate"] = start_instance(8013, True)
        ports = {"baseline": 8012, "candidate": 8013}
        for arm, port in ports.items():
            out["ingest"][arm] = {k: ingest(port, k) for k in DOCS}
        print("ingest", out["ingest"], flush=True)
        for rep in range(1, REPS + 1):
            for cid, ctype, docs, q1, f in FOLLOWUP_CASES:
                row = {"id": cid, "type": ctype, "rep": rep, "docs": docs, "first_question": q1, "followup": f,
                       "rewrite_applies": bool(q1) and is_more_detail(f), "arms": {}}
                for arm, port in ports.items():
                    session = str(uuid.uuid4())
                    first = ask(port, q1, session, docs) if q1 else None
                    second = ask(port, f, session, docs)
                    row["arms"][arm] = {"first": first, "first_metrics": metrics(first, docs) if first else None,
                                        "followup": second, "followup_metrics": metrics(second, docs, first),
                                        "followup_citation_checks": citation_checks(second, docs)}
                b, c = row["arms"]["baseline"], row["arms"]["candidate"]
                row["first_identical_across_arms"] = (b["first"] or {}).get("answer") == (c["first"] or {}).get("answer")
                row["followup_identical_across_arms"] = b["followup"]["answer"] == c["followup"]["answer"]
                out["followup"].append(row)
                print(cid, rep, json.dumps({a: {k: v for k, v in row["arms"][a]["followup_metrics"].items() if k in ("withheld", "citations", "similarity_to_previous", "devanagari_share")} for a in ports}, ensure_ascii=False), flush=True)
                json.dump(out, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
            for hid, docs, q, expect in HINDI_CASES:
                res = ask(8012, q, str(uuid.uuid4()), docs)
                row = {"id": hid, "rep": rep, "question": q, "expectation": expect, "result": res, "metrics": metrics(res, docs),
                       "citation_checks": citation_checks(res, docs)}
                out["hindi"].append(row)
                print(hid, rep, json.dumps(row["metrics"], ensure_ascii=False)[:300], flush=True)
                json.dump(out, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    finally:
        for p in procs.values():
            p.terminate()
        srv.shutdown()
    out["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    json.dump(out, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
