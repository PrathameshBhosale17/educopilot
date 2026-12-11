"""Isolated evaluation backend: the REAL integrated app (app.main:app), unmodified, plus OBSERVE-ONLY tracing.

Started by run_benchmark.py as a separate process with demo (in-memory) storage. No project file is changed.
Tracing wraps five production functions and records what they received/returned; every wrapper calls the
original with the original arguments and returns its result unchanged, so answers, citations and refusals are
exactly those of the product:

  canonical_query._retrieval_query   -> the text actually searched (follow-up rewriting, DF-01)
  HybridRetriever.retrieve_scoped    -> retrieved hits and context chunks (document, page / time range, score)
  LLMGenerator._prepare              -> the evidence labels C1..Cn handed to the model
  LLMGenerator._finalize             -> the model's raw structured output and the label check result
  canonical_query._build_response    -> decline / question-echo / support-score decisions and the final answer

Events are appended to $EVAL_TRACE_FILE as JSON lines tagged with the request's X-Eval-Trace header value.
The trace contains document text excerpts of the synthetic/public sources only; no tokens or headers are logged.
Usage: python -X utf8 eval_server.py <port>
"""
import contextvars
import json
import os
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
# The benchmark scores whether the app declines questions its materials cannot answer, so the labelled
# general-knowledge answer (GENERAL_ANSWER_FALLBACK) stays off here unless a run sets it explicitly.
os.environ.setdefault("GENERAL_ANSWER_FALLBACK", "false")

import uvicorn  # noqa: E402

import app.api.canonical_query as cq  # noqa: E402
import app.services.hybrid_retriever as hr  # noqa: E402
import app.services.llm_generator as lg  # noqa: E402

TRACE_FILE = os.environ.get("EVAL_TRACE_FILE")
_trace_id = contextvars.ContextVar("eval_trace_id", default=None)
_lock = threading.Lock()


def emit(kind, **data):
    tid = _trace_id.get()
    if not TRACE_FILE or tid is None:
        return
    line = json.dumps({"trace": tid, "kind": kind, **data}, ensure_ascii=False, default=str)
    with _lock, open(TRACE_FILE, "a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def chunk_ref(chunk, text_chars=240):
    md = getattr(chunk, "metadata", {}) or {}
    return {"document_id": getattr(chunk, "document_id", None), "page": md.get("page_number"),
            "start": md.get("start_seconds"), "end": md.get("end_seconds"), "score": round(float(getattr(chunk, "score", 0) or 0), 4),
            "text": (getattr(chunk, "text", "") or "")[:text_chars]}


_orig_rq = cq._retrieval_query


def _retrieval_query(query, history, max_length):
    out = _orig_rq(query, history, max_length)
    emit("retrieval_query", query=query, searched=out, is_followup=cq._is_followup(query),
         history_turns=len(history.turns) if getattr(history, "available", False) else 0)
    return out


cq._retrieval_query = _retrieval_query

_orig_rs = hr.HybridRetriever.retrieve_scoped


async def retrieve_scoped(self, query, config, scope, decision=None, **kwargs):
    result = await _orig_rs(self, query, config, scope, decision, **kwargs)
    hits, context = result[0], result[1]
    emit("retrieval", top_k=config.top_k, threshold=config.score_threshold, mode=str(config.search_mode),
         hits=[chunk_ref(c) for c in hits], context=[chunk_ref(c, 160) for c in context])
    return result


hr.HybridRetriever.retrieve_scoped = retrieve_scoped

_orig_prepare = lg.LLMGenerator._prepare


def _prepare(self, query, history, chunks):
    out = _orig_prepare(self, query, history, chunks)
    if out is not None:
        messages, included, _fmt, info = out
        emit("prepare", labels={f"C{i}": chunk_ref(c, 0) for i, c in enumerate(included, 1)}, info=info,
             history_messages=sum(1 for m in messages[1:-1]))
    else:
        emit("prepare", labels={}, info={"no_evidence_fits": True})
    return out


lg.LLMGenerator._prepare = _prepare

_orig_finalize = lg.LLMGenerator._finalize


def _finalize(self, answer, included):
    out = _orig_finalize(self, answer, included)
    emit("finalize", raw=str(answer)[:4000], withheld=out[0] == lg.INSUFFICIENT_CONTEXT, cited=len(out[1]),
         answer_after_finalize=out[0][:4000])
    return out


lg.LLMGenerator._finalize = _finalize

_orig_build = cq._build_response


def _build_response(ctx, answer, cited, settings):
    declines = echoes = support = None
    if cited and answer != lg.INSUFFICIENT_CONTEXT:
        declines, echoes, support = cq._declines(answer), cq._echoes_question(answer, ctx.query), cq._support(answer, cited)
    body, final, final_cited = _orig_build(ctx, answer, cited, settings)
    emit("build_response", generated=answer[:4000], cited_in=len(cited), declines=declines, echoes_question=echoes,
         support=None if support is None else round(support, 3), min_support=cq.MIN_SUPPORT,
         final_answer=final[:4000], attributions=len(body["source_attributions"]))
    return body, final, final_cited


cq._build_response = _build_response

# Optional recorded-captions replay ($EVAL_YOUTUBE_CACHE). YouTube rate-limits transcript requests (IpBlocked)
# and caption tracks change over time, so a reproducible run replays captions previously captured BY THE
# PRODUCTION FETCHER (same segments, same chosen track/language code). Only the network fetch is replaced;
# chunking, timestamps, embedding, retrieval and generation are unchanged. Unknown videos fall back to live.
YT_CACHE = os.environ.get("EVAL_YOUTUBE_CACHE")
if YT_CACHE:
    import app.api.ingest_v1 as iv
    from app.processors.youtube_processor import YouTubeMetadata, YouTubeSegment, _extract_video_id

    _orig_fetch = iv.fetch_youtube_transcript

    def fetch_youtube_transcript(url):
        path = Path(YT_CACHE) / f"{_extract_video_id(url)}.json"
        if not path.exists():
            return _orig_fetch(url)
        rec = json.loads(path.read_text(encoding="utf-8"))
        if rec.get("error"):
            raise iv._JobFailed(rec["error"])
        segs = [YouTubeSegment(start=s["start"], duration=s["duration"], text=s["text"]) for s in rec["segments"]]
        return segs, YouTubeMetadata(video_id=rec["video_id"], title=rec.get("title")), rec["language"]

    iv.fetch_youtube_transcript = fetch_youtube_transcript

    _orig_audio = iv.youtube_audio_transcript

    def youtube_audio_transcript(state, url):
        # A replayed video is measured on its recorded captions only (reproducible, no audio download).
        if (Path(YT_CACHE) / f"{_extract_video_id(url)}.json").exists():
            raise iv._JobFailed("fetch_failed")
        return _orig_audio(state, url)

    iv.youtube_audio_transcript = youtube_audio_transcript

from app.main import app as real_app  # noqa: E402


async def app(scope, receive, send):
    """Pure ASGI wrapper: binds the X-Eval-Trace header to the request's context, nothing else."""
    if scope["type"] == "http":
        tid = dict(scope.get("headers") or []).get(b"x-eval-trace")
        token = _trace_id.set(tid.decode() if tid else None)
        try:
            await real_app(scope, receive, send)
        finally:
            _trace_id.reset(token)
    else:
        await real_app(scope, receive, send)


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
