"""EduCopilot AI answer-quality benchmark runner (Phase 1, Task 1). Evaluation only: the product is not modified.

What it does, in order (all output under --out; nothing secret is written):
  1. environment.json   git HEAD, hashes of the AI pipeline files, Ollama model digests, settings used
  2. sources            PDFs: canonical text (fixtures/sources.json) + text recovered by the PRODUCTION extractor;
                        YouTube: caption track chosen by the PRODUCTION fetcher (language, segments, sha256)
  3. ground_truth_validation.json   every case's ground-truth strings looked up in the original source
  4. probes.json        deterministic offline probes: extraction fidelity per language, BM25 tokenisation,
                        embedding ranking per language, citation-guard cases against the production functions
  5. starts an isolated backend (eval_server.py: real app, in-memory storage, observe-only tracing), ingests
     every source through POST /v1/ingest exactly as Team 4C does, then asks every case (and its earlier turns)
     through POST /api/v1/query (+ /api/v1/query/stream?draft=1 for cases marked stream) --reps times
  6. results.json / summary.json   per-case metrics, verdicts, root-cause hints; traces.jsonl

Usage (repository root, Ollama running with llama3:latest + all-minilm):
  .venv\\Scripts\\python.exe -X utf8 -m tests.ai_quality.run_benchmark --reps 2
Options: --out DIR  --cases A01,B02  --categories A_pdf,D_hindi  --port 8021  --no-stream  --offline-only
The service-JWT private key is read from $EVAL_SERVICE_JWT_PRIVATE_KEY_FILE (default: the Team 4C demo key path
used by the documented launcher). It is never printed or copied; tokens live only in memory.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import jwt

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from tests.ai_quality import scoring as S  # noqa: E402
from tests.ai_quality.dataset import CASES, GUARD_CASES, GUARD_EVIDENCE, SOURCES  # noqa: E402

PY = sys.executable
KID, ISS = "educopilot-demo-1", "educopilot-4c-demo"          # same identifiers as the documented launcher
DEFAULT_KEY = r"D:\Accion-Project\team4c\service-jwt-private-key.pem"
# Settings = the documented launcher (.work/demo/start-demo.ps1) except STORAGE_MODE=demo (in-memory, isolated).
SETTINGS = {"STORAGE_MODE": "demo", "EMBEDDING_MODEL": "all-minilm", "VECTOR_SIZE": "384", "DISTANCE_METRIC": "Cosine",
            "EMBED_API_URL": "", "OLLAMA_URL": "http://localhost:11434", "OLLAMA_MODEL": "llama3:latest",
            "OLLAMA_ENABLED": "true", "OLLAMA_AUTO_START": "false", "OLLAMA_AUTO_PULL": "false",
            "OLLAMA_TIMEOUT_SECONDS": "300", "OLLAMA_CONTEXT_TOKENS": "8192", "RAG_GENERATION_TIMEOUT_SECONDS": "300",
            "SCORE_THRESHOLD_DEFAULT": "0.25", "LAYA_ENABLED": "false", "INGEST_YOUTUBE_ENABLED": "true",
            "MEDIA_MAX_BYTES": "52428800"}
PIPELINE_FILES = ["app/services/llm_generator.py", "app/api/canonical_query.py", "app/services/hybrid_retriever.py",
                  "app/services/bm25_index.py", "app/api/ingest_v1.py", "app/services/chunking.py", "app/services/ollama.py",
                  "app/api/ingestion.py", "app/core/config.py", "app/services/conversation.py", "app/services/vector_store.py"]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def doc_id(src: str) -> str:
    return "aiq-" + src.replace("_", "-")


def norm(t: str) -> str:
    return " ".join((t or "").split()).casefold()


# ------------------------------------------------------------------------------------------- sources
def load_pdf_sources():
    from app.api.ingest_v1 import extract_pdf_pages
    spec = json.loads((HERE / "fixtures" / "sources.json").read_text(encoding="utf-8"))
    by_doc = {d["id"]: d for d in spec["documents"]}
    canonical, extracted, info = {}, {}, {}
    for src, s in SOURCES.items():
        if s["type"] != "pdf":
            continue
        d = by_doc[s["doc"]]
        path = HERE / "fixtures" / "pdf" / d["file"]
        data = path.read_bytes()
        canonical[src] = {i: " ".join(lines) for i, lines in enumerate(d["pages"], 1)}
        try:
            extracted[src] = {n: t for n, t in extract_pdf_pages(data)}
            err = None
        except Exception as exc:  # noqa: BLE001 - _JobFailed carries the production error code
            extracted[src], err = {}, getattr(exc, "code", type(exc).__name__)
        info[src] = {"file": d["file"], "title": d["title"], "lang": d["lang"], "scanned": d["scanned"],
                     "sha256": sha256(data), "bytes": len(data), "pages": len(d["pages"]), "extract_error": err}
    return canonical, extracted, info


def load_youtube_sources(cache: Path | None, capture: bool):
    """Caption track per video as the PRODUCTION fetcher chooses it. With a cache: replay recorded captures
    (capture=True refreshes them live first). Without: live fetch."""
    from app.api.ingest_v1 import fetch_youtube_transcript
    segments, info = {}, {}
    for src, s in SOURCES.items():
        if s["type"] != "youtube":
            continue
        t0 = time.time()
        path = cache / f"{s['video']}.json" if cache else None
        try:
            if path and path.exists() and not capture:
                rec = json.loads(path.read_text(encoding="utf-8"))
                if rec.get("error"):
                    raise type("Recorded", (Exception,), {})(rec["error"])
                lang, rows, mode = rec["language"], rec["segments"], "replay"
            else:
                segs, meta, lang = fetch_youtube_transcript("https://www.youtube.com/watch?v=" + s["video"])
                rows, mode = [{"start": float(x.start), "duration": float(x.duration), "text": x.text} for x in segs], "live"
                if path is not None:
                    blob = "\n".join(f"{r['start']:.3f} {r['text']}" for r in rows).encode()
                    path.write_text(json.dumps({"video_id": s["video"], "language": lang, "title": meta.title, "segments": rows,
                                                "captured_with": "app.api.ingest_v1.fetch_youtube_transcript (production fetcher)",
                                                "captured_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sha256": sha256(blob)},
                                               ensure_ascii=False), encoding="utf-8")
            segments[src] = rows
            blob = "\n".join(f"{r['start']:.3f} {r['text']}" for r in rows).encode()
            info[src] = {"video": s["video"], "chosen_track": lang, "segments": len(rows), "sha256": sha256(blob),
                         "duration_s": round(rows[-1]["start"] + rows[-1]["duration"], 1), "error": None,
                         "declared_captions": s.get("captions"), "fetch_s": round(time.time() - t0, 1), "mode": mode}
        except Exception as exc:  # noqa: BLE001
            segments[src] = []
            code = getattr(exc, "code", None) or (str(exc) if type(exc).__name__ == "Recorded" else type(exc).__name__)
            info[src] = {"video": s["video"], "error": code, "declared_captions": s.get("captions"),
                         "mode": "replay" if path and path.exists() and not capture else "live"}
    return segments, info


def captions_in(segments, a, b):
    return " ".join(x["text"] for x in segments if x["start"] < b and x["start"] + x["duration"] > a)


def validate_ground_truth(canonical, extracted, segments):
    rows = []
    for c in CASES:
        for g in c["gt"]:
            if "page" in g:
                text = canonical.get(g["src"], {}).get(g["page"], "")
                got = extracted.get(g["src"], {}).get(g["page"], "")
                missing = [s for s in g["contains"] if norm(s) not in norm(text)]
                lost = [s for s in g["contains"] if norm(s) not in norm(got)]
                rows.append({"case": c["id"], "src": g["src"], "page": g["page"], "ok": not missing, "missing_in_source": missing,
                             "survives_production_extraction": not lost, "lost_in_extraction": lost})
            else:
                a, b = g["t"]
                text = captions_in(segments.get(g["src"], []), a, b)
                missing = [s for s in g["contains"] if norm(s) not in norm(text)]
                rows.append({"case": c["id"], "src": g["src"], "t": g["t"], "ok": not missing, "missing_in_source": missing,
                             "caption_excerpt": text[:200]})
    return rows


# ------------------------------------------------------------------------------------------- offline probes
def probes(canonical, extracted, segments):
    import difflib
    from app.services.bm25_index import tokenize
    out = {"extraction_fidelity": {}, "bm25_tokenisation": {}, "embedding_rank": [], "guard": []}
    for src, pages in canonical.items():
        for n, text in pages.items():
            got = " ".join(extracted.get(src, {}).get(n, "").split())
            ow = text.split()
            out["extraction_fidelity"][f"{src}#p{n}"] = {
                "lang": SOURCES[src]["lang"], "char_ratio": round(difflib.SequenceMatcher(None, text, got, autojunk=False).ratio(), 3),
                "word_recall": round(sum(w in set(got.split()) for w in ow) / len(ow), 3),
                "excerpt_original": text[:90], "excerpt_extracted": got[:90]}
    for label, text in {"hi": "कॉपी कंस्ट्रक्टर क्या है?", "mr": "मधमाशी पालन केंद्राची स्थापना", "bn": "সমবায়ের প্রতিষ্ঠাতা",
                        "ta": "தேயிலைத் தோட்டம்", "gu": "સ્થાપના ક્યારે થઈ", "ur": "اتھارٹی کب قائم ہوئی", "es": "fermentación de los granos",
                        "en": "percolation pond"}.items():
        toks = tokenize(text)
        out["bm25_tokenisation"][label] = {"text": text, "tokens": toks, "single_char_tokens": sum(len(t) == 1 for t in toks)}
    # Embedding ranking with the production embedding model (clean canonical text = best case for retrieval).
    try:
        keys = [f"{s}#p{n}" for s, p in canonical.items() for n in p]
        texts = [canonical[k.split("#p")[0]][int(k.split("#p")[1])] for k in keys]
        emb = lambda xs: httpx.post(SETTINGS["OLLAMA_URL"] + "/api/embed", json={"model": "all-minilm", "input": xs}, timeout=120).json()["embeddings"]
        vec = dict(zip(keys, emb(texts)))
        cos = lambda a, b: sum(x * y for x, y in zip(a, b)) / math.sqrt(sum(x * x for x in a) * sum(y * y for y in b))
        qs = [(c["id"], c["question"], f"{c['support'][0]['src']}#p{c['support'][0]['page']}") for c in CASES
              if not c["prior_turns"] and c["support"] and "page" in c["support"][0] and c["expect"] != "refuse"]
        for (cid, q, gold), v in zip(qs, emb([q for _, q, _ in qs])):
            ranked = sorted(keys, key=lambda k: -cos(v, vec[k]))
            out["embedding_rank"].append({"case": cid, "question": q, "gold": gold, "rank": ranked.index(gold) + 1,
                                          "of": len(keys), "top1": ranked[0], "gold_cosine": round(cos(v, vec[gold]), 3)})
    except Exception as exc:  # noqa: BLE001
        out["embedding_rank_error"] = type(exc).__name__
    out["guard"] = guard_suite()
    return out


def guard_suite():
    """Citation-guard behaviour of the PRODUCTION functions on fabricated model outputs (no model call)."""
    from types import SimpleNamespace

    from app.api.canonical_query import _build_response
    from app.services.llm_generator import INSUFFICIENT_CONTEXT, LLMGenerator
    from app.services.vector_store import RetrievalScope

    settings = SimpleNamespace(max_answer_length=20000, ollama_model="llama3:latest")
    chunk = SimpleNamespace(document_id="aiq-guard", chunk_id="aiq-guard-1", score=0.9, text=GUARD_EVIDENCE,
                            metadata={"source_type": "pdf", "title": "Guard evidence", "page_number": 2, "workspace_id": "aiq"})
    gen = LLMGenerator(chat=None, settings=settings)
    rows = []
    for g in GUARD_CASES:
        answer, cited = gen._finalize(g["raw"], [chunk])
        scope = SimpleNamespace(allows=lambda c: True)
        ctx = SimpleNamespace(query=g.get("question", "When was the Korrin Dam completed?"), hits=[chunk], scope=scope,
                              config=SimpleNamespace(search_mode=SimpleNamespace(value="hybrid")),
                              history=SimpleNamespace(session_id=uuid.uuid4()))
        try:
            body, final, _ = _build_response(ctx, answer, cited, settings)
            kept = final != INSUFFICIENT_CONTEXT and bool(body["source_attributions"])
            result = "kept" if kept else "withheld"
            cites = len(body["source_attributions"])
        except Exception as exc:  # noqa: BLE001
            result, cites = "error:" + type(exc).__name__, None
        rows.append({**{k: g[k] for k in ("id", "what", "expect")}, "result": result, "citations": cites, "pass": result == g["expect"]})
    _ = RetrievalScope  # imported to fail loudly if the production module layout changes
    return rows


# ------------------------------------------------------------------------------------------- live backend
class Live:
    def __init__(self, args, work: Path, out: Path):
        self.args, self.work, self.out = args, work, out
        self.key = Path(os.environ.get("EVAL_SERVICE_JWT_PRIVATE_KEY_FILE", DEFAULT_KEY)).read_bytes()
        self.workspace = "aiq-" + uuid.uuid4().hex[:10]
        self.base = f"http://127.0.0.1:{args.port}"
        self.pdf_base = f"http://127.0.0.1:{args.pdf_port}"
        self.trace_file = out / "traces.jsonl"
        self.proc = self.srv = None

    def token(self, aud, scope):
        now = int(time.time())
        return jwt.encode({"iss": ISS, "sub": "aiq-benchmark", "aud": aud, "scope": scope, "workspace_id": self.workspace,
                           "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())}, self.key, algorithm="ES256", headers={"kid": KID})

    def jwks(self) -> Path:
        from cryptography.hazmat.primitives.serialization import load_pem_private_key
        pub = load_pem_private_key(self.key, password=None).public_key().public_numbers()
        b64 = lambda n: base64.urlsafe_b64encode(n.to_bytes(32, "big")).rstrip(b"=").decode()
        path = self.work / "jwks.json"                       # PUBLIC key only, in the temp work dir
        path.write_text(json.dumps({"keys": [{"kty": "EC", "crv": "P-256", "x": b64(pub.x), "y": b64(pub.y), "kid": KID,
                                              "use": "sig", "alg": "ES256"}]}))
        return path

    def start(self):
        handler = type("Q", (SimpleHTTPRequestHandler,), {"log_message": lambda *a: None})
        self.srv = ThreadingHTTPServer(("127.0.0.1", self.args.pdf_port), partial(handler, directory=str(HERE / "fixtures" / "pdf")))
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        env = {k: v for k, v in os.environ.items() if not k.startswith(("STORAGE_", "QDRANT", "REDIS", "OLLAMA_", "INGEST",
                                                                         "SERVICE_JWT", "EMBED", "VECTOR"))}
        env.update(SETTINGS)
        env.update({"SERVICE_JWT_JWKS_FILE": str(self.jwks()), "SERVICE_JWT_ISSUER": ISS, "INGEST_ALLOWED_ORIGINS": self.pdf_base,
                    "INGEST_DATA_DIR": str(self.work / "ingest"), "EVAL_TRACE_FILE": str(self.trace_file)})
        if self.args.youtube_cache:
            env["EVAL_YOUTUBE_CACHE"] = self.args.youtube_cache
        log = open(self.out / "backend.log", "w", encoding="utf-8")
        self.proc = subprocess.Popen([PY, "-u", "-X", "utf8", str(HERE / "eval_server.py"), str(self.args.port)], cwd=str(ROOT),
                                     env=env, stdout=log, stderr=subprocess.STDOUT)
        for _ in range(120):
            try:
                if httpx.get(self.base + "/api/v1/foundation", timeout=3).status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            if self.proc.poll() is not None:
                break
            time.sleep(1)
        raise RuntimeError("evaluation backend did not start (see backend.log)")

    def stop(self):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(20)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        if self.srv:
            self.srv.shutdown()

    def ingest(self, src, pdf_info):
        s = SOURCES[src]
        if s["type"] == "pdf":
            body = {"document_id": doc_id(src), "file_type": "pdf", "file_url": f"{self.pdf_base}/{pdf_info[src]['file']}",
                    "title": pdf_info[src]["title"]}
        else:
            body = {"document_id": doc_id(src), "file_type": "youtube", "file_url": "https://www.youtube.com/watch?v=" + s["video"]}
        t0 = time.time()
        log_path = self.out / "backend.log"
        before = log_path.stat().st_size if log_path.exists() else 0
        r = httpx.post(self.base + "/v1/ingest", json=body, timeout=900,
                       headers={"Authorization": "Bearer " + self.token("team4a-ingestion", "ingest")})
        b = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        err = b.get("error") if isinstance(b.get("error"), (str, type(None))) else (b.get("error") or {}).get("code")
        # The HTTP envelope collapses job codes (no_text -> 422 invalid_request); the job code is only in the log.
        time.sleep(0.3)
        tail = log_path.read_bytes()[before:].decode("utf-8", "replace") if log_path.exists() else ""
        job = re.findall(r"ingest job failed: (\w+)", tail)
        return {"status": r.status_code, "state": b.get("state"), "chunks": b.get("chunks_indexed"),
                "error": err or b.get("code") or (b.get("detail") if r.status_code >= 400 else None),
                "job_code": job[-1] if job else None, "seconds": round(time.time() - t0, 1)}

    def ask(self, q, session, scope, trace):
        t0 = time.time()
        ids = [doc_id(s) for s in scope]
        r = httpx.post(self.base + "/api/v1/query", timeout=900, json={"query": q, "session_id": session, "retrieval_config": {"document_ids": ids}},
                       headers={"Authorization": "Bearer " + self.token("team4b-query", "query"), "X-Eval-Trace": trace})
        b = r.json()
        return {"status": r.status_code, "answer": b.get("answer"), "citations": b.get("source_attributions", []),
                "retrieval_metadata": b.get("retrieval_metadata"), "error": None if r.status_code == 200 else b,
                "seconds": round(time.time() - t0, 2), "trace": trace}

    def ask_stream(self, q, session, scope, trace):
        t0, first, events = time.time(), None, {"draft": 0, "delta": 0, "done": 0, "error": 0}
        deltas, drafts, done = [], [], None
        with httpx.stream("POST", self.base + "/api/v1/query/stream?draft=1", timeout=900,
                          json={"query": q, "session_id": session, "retrieval_config": {"document_ids": [doc_id(s) for s in scope]}},
                          headers={"Authorization": "Bearer " + self.token("team4b-query", "query"), "X-Eval-Trace": trace}) as r:
            for line in r.iter_lines():
                if not line.strip():
                    continue
                ev = json.loads(line)
                first = first or round(time.time() - t0, 2)
                events[ev.get("type", "?")] = events.get(ev.get("type", "?"), 0) + 1
                if ev.get("type") == "delta":
                    deltas.append(ev["text"])
                elif ev.get("type") == "draft":
                    drafts.append(ev["text"])
                elif ev.get("type") == "done":
                    done = ev
        answer = (done or {}).get("answer")
        return {"status": r.status_code, "events": events, "first_event_s": first, "total_s": round(time.time() - t0, 2),
                "answer": answer, "citations": (done or {}).get("source_attributions", []),
                "deltas_equal_done": "".join(deltas) == (answer or "") if events["delta"] else None,
                "draft_chars": sum(map(len, drafts)), "draft_differs_from_final": "".join(drafts).strip() != (answer or "").strip() if drafts else None,
                "trace": trace}


# ------------------------------------------------------------------------------------------- scoring + root cause
def load_traces(path: Path):
    out = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            ev = json.loads(line)
            out.setdefault(ev["trace"], []).append(ev)
    return out


def covers_support(refs, support, doc_map, tol=15.0):
    for r in refs:
        src = doc_map.get(r["document_id"])
        for s in support:
            if s["src"] != src:
                continue
            if "page" in s and r.get("page") == s["page"]:
                return True
            if "t" in s and r.get("start") is not None and r["start"] <= s["t"][1] + tol and (r.get("end") or r["start"]) >= s["t"][0] - tol:
                return True
    return False


def root_cause(case, m, events, doc_map, gt_ok, src_status, lost_in_extraction=()):
    """Automatic first-pass classification; the report's error analysis reviews each one by hand."""
    ev = {e["kind"]: e for e in events or []}
    retr, fin, build = ev.get("retrieval"), ev.get("finalize"), ev.get("build_response")
    ctx = (retr or {}).get("context", [])
    covered = covers_support(ctx, case["support"], doc_map) if case["support"] else None
    gen_text = (build or {}).get("generated") or (fin or {}).get("answer_after_finalize") or ""
    gen_recall = S.fact_recall(gen_text, case["facts"]) if case["facts"] else None
    out = {"support_in_retrieved_context": covered, "retrieved_chunks": len(ctx),
           "generated_before_validation": gen_text[:600], "generated_fact_recall": gen_recall,
           "finalize_withheld": (fin or {}).get("withheld"), "declined_by_rule": (build or {}).get("declines"),
           "echo": (build or {}).get("echoes_question"), "support_score": (build or {}).get("support"),
           "searched_query": (ev.get("retrieval_query") or {}).get("searched"),
           "treated_as_followup": (ev.get("retrieval_query") or {}).get("is_followup")}
    if not gt_ok:
        return {**out, "stage": "ground truth needs review", "owner": "Evaluation limitation"}
    bad_sources = [s for s in case["scope"] if src_status.get(s) not in (None, "ok")]
    # Extraction is blamed only when the model never had the facts (its pre-validation answer lacks them too);
    # a correct generated answer that was then withheld is a validation problem (handled below).
    extraction_loss = (case["expect"] != "refuse" and lost_in_extraction and (m["refused"] or (m["fact_recall"] or 0) < 1)
                       and (gen_recall is None or gen_recall < 0.5 or not m["refused"]))
    if extraction_loss:
        return {**out, "stage": "ingestion: supporting text corrupted by PDF text extraction (" + "; ".join(lost_in_extraction) + ")",
                "owner": "Shared integration (ingest_v1 PDF extraction; no OCR / Unicode repair)"}
    if case["expect"] == "refuse":
        if m["refused"]:
            return {**out, "stage": None, "owner": None}
        stage = "generation answered without support; validation did not withhold"
        return {**out, "stage": stage, "owner": "Team 4AB (generation) + Shared integration (support check)"}
    if m["refused"]:
        if bad_sources and not ctx:
            return {**out, "stage": f"ingestion: source(s) not usable ({', '.join(bad_sources)})", "owner": "Shared integration / Infrastructure"}
        if not ctx:
            return {**out, "stage": "retrieval returned nothing", "owner": "Shared integration (retrieval)"}
        if covered is False:
            return {**out, "stage": "retrieval failed (supporting chunk not retrieved)", "owner": "Team 4AB retrieval / Infrastructure (embedding model)"}
        if fin and fin.get("withheld"):
            return {**out, "stage": "citation assignment failed (invalid/missing labels or malformed output)", "owner": "Team 4AB (generation)"}
        if build and build.get("declines"):
            return {**out, "stage": "model declined although the evidence was retrieved", "owner": "Team 4AB (generation)"}
        if build and build.get("support") is not None and build["support"] < build.get("min_support", 0.25):
            valid = gen_recall is not None and gen_recall >= 0.5
            return {**out, "stage": "support validation rejected a " + ("VALID answer" if valid else "weak/unsupported answer"),
                    "owner": "Shared integration (support check)" if valid else "Team 4AB (generation)"}
        return {**out, "stage": "withheld (other)", "owner": "Shared integration"}
    reasons = " ".join(m.get("reasons", []))
    if "language" in reasons:
        stage = "generation: answer not in the student's language"
    elif "repeated" in reasons or "bullets" in reasons:
        stage = "generation: follow-up instruction not followed / repetition"
    elif "false premise" in reasons:
        stage = "generation: false premise accepted"
    elif covered is False and m["fact_recall"] is not None and m["fact_recall"] < 1:
        stage = "retrieval: supporting chunk missing; answer incomplete"
        return {**out, "stage": stage, "owner": "Team 4AB retrieval / Infrastructure (embedding model)"}
    elif m["fact_recall"] is not None and m["fact_recall"] < 1:
        stage = "generation: key facts missing although evidence retrieved"
    elif "citation" in reasons:
        stage = "citation assignment: cited chunk is not the supporting page/time"
    else:
        stage = None
    return {**out, "stage": stage, "owner": "Team 4AB (generation)" if stage else None}


def score(case, res, prev, canonical, extracted, segments, doc_map, pdf_pages_valid):
    scope_text = " ".join(" ".join(canonical.get(s, {}).values()) + " " + " ".join(x["text"] for x in segments.get(s, []))
                          for s in case["scope"])
    cited_text = " ".join(" ".join(canonical.get(s, {}).values()) + " " + " ".join(x["text"] for x in segments.get(s, []))
                          for s in {doc_map.get(c["document_id"]) for c in res["citations"]} if s)
    yt_scope = [s for s in case["scope"] if SOURCES.get(s, {}).get("type") == "youtube"]
    caption_text = " ".join(x["text"] for s in yt_scope for x in segments.get(s, []))
    checks = S.citation_checks(res["citations"], doc_map, pdf_pages_valid, segments, case["scope"], case["support"])
    m = {"status": res["status"], "error": None if res["status"] == 200 else f"HTTP {res['status']}",
         "refused": S.is_refusal(res["answer"]), "citations": len(res["citations"]),
         "citations_valid": all(c["valid"] for c in checks), "citation_checks": checks,
         "citations_topical_share": round(sum(c["topical"] for c in checks) / len(checks), 3) if checks else None,
         "citations_topical_any": any(c["topical"] for c in checks) if checks else None,
         "fact_hits": S.fact_hits(res["answer"], case["facts"]) if not S.is_refusal(res["answer"]) else [False] * len(case["facts"]),
         "fact_recall": (S.fact_recall(res["answer"], case["facts"]) if not S.is_refusal(res["answer"]) else 0.0) if case["facts"] else None,
         "forbidden": S.forbidden_hits(res["answer"], case["forbid"]),
         "answer_language": S.detect_language(res["answer"]), "language_ok": S.language_ok(res["answer"], case["lang"]),
         "script_shares": S.script_shares(S.strip_citations(res["answer"])),
         "unsupported_share": S.unsupported_share(res["answer"], scope_text),
         "verbatim_share_vs_cited_source": None if S.is_refusal(res["answer"]) else S.verbatim_share(res["answer"], cited_text),
         "ngram6_copy_rate_vs_cited_source": None if S.is_refusal(res["answer"]) else S.ngram_copy_rate(res["answer"], cited_text),
         "verbatim_share_vs_captions": None if S.is_refusal(res["answer"]) or not caption_text else S.verbatim_share(res["answer"], caption_text),
         "bullet_count": S.bullet_count(res["answer"]), "latency_s": res["seconds"],
         "chunks_retrieved": (res.get("retrieval_metadata") or {}).get("chunks_retrieved"),
         "grounded_flag": (res.get("retrieval_metadata") or {}).get("grounded")}
    if prev is not None:
        m["similarity_to_previous"] = S.similarity(prev["answer"], res["answer"])
        m["identical_to_previous"] = (S.strip_citations(prev["answer"]) == S.strip_citations(res["answer"])
                                      and not S.is_refusal(res["answer"]))
        m["new_supported_words"] = sorted((S.content_words(res["answer"]) - S.content_words(prev["answer"])) & S.content_words(scope_text))[:25] \
            if not S.is_refusal(res["answer"]) else []
    m["verdict"], m["reasons"] = S.verdict(case, m)
    return m


# ------------------------------------------------------------------------------------------- environment
def environment():
    def git(*a):
        try:
            return subprocess.run(["git", *a], cwd=ROOT, capture_output=True, text=True, timeout=30).stdout.strip()
        except Exception:  # noqa: BLE001
            return None
    models = {}
    try:
        for m in httpx.get(SETTINGS["OLLAMA_URL"] + "/api/tags", timeout=10).json()["models"]:
            if m["name"] in ("llama3:latest", "all-minilm:latest"):
                models[m["name"]] = {"digest": m.get("digest"), "parameter_size": m.get("details", {}).get("parameter_size"),
                                     "quantization": m.get("details", {}).get("quantization_level")}
        models["ollama_version"] = httpx.get(SETTINGS["OLLAMA_URL"] + "/api/version", timeout=10).json().get("version")
    except Exception as exc:  # noqa: BLE001
        models["error"] = type(exc).__name__
    libs = {}
    for name in ("pypdf", "youtube_transcript_api", "rank_bm25", "qdrant_client", "fastapi"):
        try:
            from importlib.metadata import version
            libs[name] = version(name.replace("_", "-"))
        except Exception:  # noqa: BLE001
            libs[name] = None
    return {"started": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "git_head": git("rev-parse", "HEAD"), "git_branch": git("rev-parse", "--abbrev-ref", "HEAD"),
            "pipeline_file_sha256": {f: sha256((ROOT / f).read_bytes()) for f in PIPELINE_FILES},
            "models": models, "settings": SETTINGS, "generation_options": {"temperature": 0, "num_predict": 512, "num_ctx": 8192},
            "python": sys.version.split()[0], "platform": platform.platform(), "libraries": libs}


# ------------------------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "docs" / "evidence" / "ai-quality-benchmark" / time.strftime("run-%Y%m%d-%H%M%S")))
    ap.add_argument("--reps", type=int, default=2)
    ap.add_argument("--cases", default="")
    ap.add_argument("--categories", default="")
    ap.add_argument("--port", type=int, default=8021)
    ap.add_argument("--pdf-port", type=int, default=8022)
    ap.add_argument("--no-stream", action="store_true")
    ap.add_argument("--offline-only", action="store_true")
    ap.add_argument("--youtube-cache", default=str(ROOT.parent / ".work" / "testdata" / "youtube" / "aiq-cache"),
                    help="recorded captions (replay); pass '' for live YouTube")
    ap.add_argument("--capture-youtube", action="store_true", help="refresh the recorded captions from YouTube first")
    ap.add_argument("--rescore", default="", help="re-score a finished run directory with the current rules (no model calls)")
    args = ap.parse_args()
    cache = Path(args.youtube_cache) if args.youtube_cache else None
    if cache:
        cache.mkdir(parents=True, exist_ok=True)
    if args.rescore:
        rescore(Path(args.rescore), cache)
        return
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=False)                  # never overwrite an earlier run
    log = lambda *a: print(*a, flush=True)

    env = environment()
    (out / "environment.json").write_text(json.dumps(env, indent=1, ensure_ascii=False), encoding="utf-8")
    canonical, extracted, pdf_info = load_pdf_sources()
    segments, yt_info = load_youtube_sources(cache, args.capture_youtube)
    (out / "sources.json").write_text(json.dumps({"pdf": pdf_info, "youtube": yt_info}, indent=1, ensure_ascii=False), encoding="utf-8")
    gt = validate_ground_truth(canonical, extracted, segments)
    (out / "ground_truth_validation.json").write_text(json.dumps(gt, indent=1, ensure_ascii=False), encoding="utf-8")
    log("ground truth:", sum(r["ok"] for r in gt), "/", len(gt), "items found in their sources")
    pr = probes(canonical, extracted, segments)
    (out / "probes.json").write_text(json.dumps(pr, indent=1, ensure_ascii=False), encoding="utf-8")
    log("guard suite:", sum(r["pass"] for r in pr["guard"]), "/", len(pr["guard"]))
    if args.offline_only:
        return

    selected = [c for c in CASES if (not args.cases or c["id"] in args.cases.split(","))
                and (not args.categories or c["category"] in args.categories.split(","))]
    gt_bad = {r["case"] for r in gt if not r["ok"]}
    doc_map = {doc_id(s): s for s in SOURCES}
    work = Path(tempfile.mkdtemp(prefix="aiq-"))
    live = Live(args, work, out)
    results = {"environment": env, "workspace": live.workspace, "reps": args.reps, "ingest": {}, "cases": []}
    try:
        live.start()
        needed = sorted({s for c in selected for s in c["scope"] if s in SOURCES} | {s for s in SOURCES})
        for src in needed:
            results["ingest"][src] = live.ingest(src, pdf_info)
            log("ingest", src, results["ingest"][src])
        src_status = {s: ("ok" if r["status"] == 200 and r["state"] == "ready" else (r.get("job_code") or r.get("error") or f"HTTP {r['status']}"))
                      for s, r in results["ingest"].items()}
        results["source_status"] = src_status
        for rep in range(1, args.reps + 1):
            for c in selected:
                session = str(uuid.uuid4())
                turns = []
                for i, q in enumerate(c["prior_turns"]):
                    turns.append(live.ask(q, session, c["scope"], f"{c['id']}:r{rep}:t{i}"))
                final = live.ask(c["question"], session, c["scope"], f"{c['id']}:r{rep}:final")
                row = {"id": c["id"], "rep": rep, "category": c["category"], "subcategory": c["subcategory"], "question": c["question"],
                       "prior": [{"question": q, "answer": t["answer"], "citations": t["citations"], "seconds": t["seconds"]}
                                 for q, t in zip(c["prior_turns"], turns)],
                       "answer": final["answer"], "citations": final["citations"], "retrieval_metadata": final["retrieval_metadata"],
                       "http_error": final["error"], "trace": final["trace"], "seconds": final["seconds"]}
                if c["stream"] and not args.no_stream:
                    row["stream"] = live.ask_stream(c["question"], str(uuid.uuid4()), c["scope"], f"{c['id']}:r{rep}:stream")
                results["cases"].append(row)
                (out / "results.partial.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
                log(c["id"], rep, final["status"], final["seconds"], "s |", (final["answer"] or "")[:110].replace("\n", " "))
    finally:
        live.stop()
        shutil.rmtree(work, ignore_errors=True)

    score_run(out, results, gt, pr, canonical, extracted, segments, gt_bad, doc_map)


def score_run(out, results, gt, pr, canonical, extracted, segments, gt_bad, doc_map):
    """Score every recorded answer (pure: reads results + traces, never calls the model)."""
    traces = load_traces(out / "traces.jsonl")
    pdf_pages_valid = {s: {n: True for n in canonical[s]} for s in canonical}
    by_id = {c["id"]: c for c in CASES}
    lost: dict[str, list[str]] = {}
    for g in gt:
        if "page" in g and g["lost_in_extraction"]:
            lost.setdefault(g["case"], []).extend(g["lost_in_extraction"])
    for row in results["cases"]:
        c = by_id[row["id"]]
        prev = {"answer": row["prior"][-1]["answer"]} if row["prior"] else None
        m = score(c, {"status": 200 if not row["http_error"] else 500, "answer": row["answer"], "citations": row["citations"],
                      "retrieval_metadata": row["retrieval_metadata"], "seconds": row["seconds"]}, prev, canonical, extracted, segments,
                  doc_map, pdf_pages_valid)
        row["metrics"] = m
        row["root_cause"] = root_cause(c, m, traces.get(row["trace"]), doc_map, row["id"] not in gt_bad, results["source_status"],
                                       lost.get(row["id"], ()))
        if "stream" in row:
            s = row["stream"]
            s["refused"] = S.is_refusal(s["answer"])
            s["same_refusal_decision_as_nonstream"] = s["refused"] == m["refused"]
    (out / "results.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    (out / "results.partial.json").unlink(missing_ok=True)
    from tests.ai_quality.report_tables import summarize
    summary = summarize(results, gt, pr)
    (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(summary["overall"], ensure_ascii=False), flush=True)


def rescore(run: Path, cache: Path | None):
    """Re-apply the CURRENT scoring rules to a finished run's recorded answers and traces (no model calls).
    The previous scored files are kept as *.prev-scoring.json so nothing is lost."""
    results = json.loads((run / "results.json").read_text(encoding="utf-8"))
    gt = json.loads((run / "ground_truth_validation.json").read_text(encoding="utf-8"))
    pr = json.loads((run / "probes.json").read_text(encoding="utf-8"))
    for name in ("results.json", "summary.json"):
        src = run / name
        if src.exists():
            shutil.copyfile(src, run / name.replace(".json", ".prev-scoring.json"))
    canonical, extracted, _ = load_pdf_sources()
    segments, _ = load_youtube_sources(cache, False)
    score_run(run, results, gt, pr, canonical, extracted, segments, {r["case"] for r in gt if not r["ok"]}, {doc_id(s): s for s in SOURCES})


if __name__ == "__main__":
    main()
