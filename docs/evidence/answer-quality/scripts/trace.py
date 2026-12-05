"""Controlled, isolated reproduction of /api/v1/query/stream for the "Operating system" workspace.

Uses the backend's OWN classes and functions (no reimplementation of ranking, generation or
validation) against a SCRATCHPAD COPY of data/qdrant and data/ingest, an in-memory FakeRedis
session store, and the already-running Ollama (read-only use: embed + chat). Settings mirror
.work/demo/start-demo-prod.ps1. Nothing is written to MongoDB, the live backend, or project data.

Instrumentation only wraps functions to RECORD their inputs/outputs; behaviour is unchanged.
"""
import asyncio
import json
import os
import sys
import uuid
from types import SimpleNamespace

S = os.path.dirname(os.path.abspath(__file__))
os.environ.update({
    "STORAGE_MODE": "local", "QDRANT_LOCAL_PATH": os.path.join(S, "data", "qdrant"),
    "DISTANCE_METRIC": "Cosine", "EMBEDDING_MODEL": "all-minilm", "VECTOR_SIZE": "384", "EMBED_API_URL": "",
    "OLLAMA_URL": "http://localhost:11434", "OLLAMA_MODEL": "llama3:latest", "OLLAMA_ENABLED": "true",
    "OLLAMA_AUTO_START": "false", "OLLAMA_AUTO_PULL": "false", "OLLAMA_TIMEOUT_SECONDS": "300",
    "OLLAMA_CONTEXT_TOKENS": "8192", "RAG_GENERATION_TIMEOUT_SECONDS": "300",
    "SCORE_THRESHOLD_DEFAULT": "0.25", "LAYA_ENABLED": "false",
    "INGEST_DATA_DIR": os.path.join(S, "data", "ingest"), "INGEST_YOUTUBE_ENABLED": "true",
})
sys.path.insert(0, r"D:\Accion-Project\integration")

from fakeredis import FakeRedis  # noqa: E402
from qdrant_client import QdrantClient  # noqa: E402
from app.core.config import Settings  # noqa: E402
from app.services.local_qdrant import serialized  # noqa: E402
from app.services.vector_store import VectorStoreManager, RetrievalScope  # noqa: E402
from app.services.conversation import ConversationManager, Turn  # noqa: E402
from app.services.ollama import OllamaChat  # noqa: E402
from app.services.embedder import Embedder  # noqa: E402
from app.services import hybrid_retriever as hr  # noqa: E402
from app.services.llm_generator import LLMGenerator, INSUFFICIENT_CONTEXT  # noqa: E402
from app.services.ingest_store import IngestStore  # noqa: E402
from app.models.schemas import RetrievalConfig  # noqa: E402
from app.api import canonical_query as cq  # noqa: E402

WS = "6ae341d218df46d51df19597"          # Mongo workspace "Operating system"
DOC = "6ae341db18df46d51df19599"         # File: https://youtu.be/KlwNyagHWuk
A1 = "ऑपरेटिंग सिस्टम (Operating System) एक प्लेटफार्म प्रोवाइड करता है जिसके ऊपर हर एप्लीकेशन प्रोग्राम्स के लिए एक्सेस होता है। [1] [2]"

# --- recording wrappers (do not alter behaviour) ---
captured = {}
_rrf = hr.reciprocal_rank_fusion
def rrf_spy(rankings, k=60):
    captured["rankings"] = [list(r) for r in rankings]
    return _rrf(rankings, k)
hr.reciprocal_rank_fusion = rrf_spy


def ts(chunk):
    m = chunk.metadata or {}
    return m.get("start_seconds", m.get("start", m.get("timestamp")))


def short(text, n=160):
    t = " ".join((text or "").split())
    return t if len(t) <= n else t[:n] + "…"


async def run_case(label, query, turns, retriever, generator, conv, settings, store, doc_ids=(DOC,)):
    out = {"label": label, "query": query, "history_turns": [t.query for t in turns],
           "retrieval_config_sent": None if doc_ids is None else {"document_ids": list(doc_ids)}}
    sid = str(uuid.uuid4())
    if turns:
        conv.seed_tenant_session(WS, sid, turns)
    history = conv.create_tenant_session(WS, sid)
    rq = cq._retrieval_query(query, history, settings.max_query_length)
    out["is_followup"] = cq._is_followup(query)
    out["topic_words"] = cq._topic_words(query)
    out["retrieval_query"] = rq
    gens = store.active_generations(WS)
    scope = RetrievalScope(WS, doc_ids, generations=gens)
    config = RetrievalConfig(top_k=settings.top_k_default, score_threshold=settings.score_threshold_default,
                             window_size=settings.window_size_default, search_mode="hybrid")
    captured.clear()
    hits, context = await retriever.retrieve_scoped(rq, config, scope)
    sem, kw = captured.get("rankings", [[], []])
    out["semantic_top"] = [{"rank": i + 1, "cos": round(c.score, 4), "t": ts(c), "id": c.chunk_id, "text": short(c.text)} for i, c in enumerate(sem[:8])]
    out["bm25_top"] = [{"rank": i + 1, "bm25": round(c.score, 4), "t": ts(c), "id": c.chunk_id, "text": short(c.text)} for i, c in enumerate(kw[:8])]
    out["selected"] = [{"rrf_norm": round(c.score, 4), "t": ts(c), "id": c.chunk_id, "text": short(c.text, 300)} for c in hits]
    out["context_count"] = len(context)
    gen_history = cq._generation_history(history)
    prepared = generator._prepare(query, gen_history, context)
    if prepared is None:
        out["prepared"] = None
    else:
        messages, included, fmt, info = prepared
        out["prepared"] = {"included": len(included), "omitted": info["omitted_chunks"],
                           "included_times": [ts(c) for c in included],
                           "included_ids": [c.chunk_id for c in included],
                           "evidence_bytes": sum(len(m["content"].encode()) for m in messages)}
    raw_holder = {}
    _fin = generator._finalize
    def fin_spy(raw, included):
        raw_holder["raw"] = raw
        return _fin(raw, included)
    generator._finalize = fin_spy
    final = None
    async for ev in generator.generate_stream(query, gen_history, context):
        if ev[0] == "done":
            final = ev
    generator._finalize = _fin
    _, answer, cited, _info = final
    out["model_raw"] = raw_holder.get("raw")
    out["after_finalize"] = {"answer": answer, "cited_times": [ts(c) for c in cited]}
    if cited and answer != INSUFFICIENT_CONTEXT:
        out["checks"] = {"declines": cq._declines(answer), "echoes_question": cq._echoes_question(answer, query),
                         "support": cq._support(answer, cited), "MIN_SUPPORT": cq.MIN_SUPPORT}
    ctx = SimpleNamespace(query=query, history=history, hits=hits, context=context, scope=scope, config=config, workspace=WS)
    body, final_answer, final_cited = cq._build_response(ctx, answer, cited, settings)
    out["final"] = {"answer": final_answer, "citations": [a.get("location") for a in body["source_attributions"]],
                    "grounded": body["retrieval_metadata"]["grounded"], "chunks_retrieved": body["retrieval_metadata"]["chunks_retrieved"]}
    return out


async def main():
    which = sys.argv[1:] or ["all"]
    settings = Settings()
    client = serialized(QdrantClient(path=settings.qdrant_local_path))
    vectors = VectorStoreManager(client, settings)
    conv = ConversationManager(FakeRedis(decode_responses=True), settings)
    chat = OllamaChat(settings)
    chat.start()                     # same readiness probe as the backend lifespan (no start/pull: both disabled)
    await chat.task
    print(json.dumps({'ollama': chat.info()}), file=sys.stderr, flush=True)
    retriever = hr.HybridRetriever(vectors, Embedder(settings), settings)
    generator = LLMGenerator(chat, settings)
    store = IngestStore(settings.ingest_data_dir)
    T = lambda q, a: Turn(query=q, answer=a)
    H3 = [T("what is os?", A1), T("types of os?", INSUFFICIENT_CONTEXT),
          T("Explain the functions of an operating system", INSUFFICIENT_CONTEXT)]
    cases = [
        # Live conversation 6affd4a7…bd01, reproduced with its real prior turns.
        ("LIVE-1 (succeeded live)", "what is os?", []),
        ("LIVE-2 (fallback live)", "types of os?", [T("what is os?", A1)]),
        ("LIVE-3 (fallback live)", "Explain the functions of an operating system",
         [T("what is os?", A1), T("types of os?", INSUFFICIENT_CONTEXT)]),
        # Same question with no history: isolates history/follow-up effects.
        ("ISO-3 (no history)", "Explain the functions of an operating system", []),
        # Requested controlled set (fresh session each).
        ("Q-a", "What is an operating system?", []),
        ("Q-b", "Explain the functions of an operating system.", []),
        ("Q-c", "What are the main functions of OS?", []),
        ("Q-d", "Explain process management and memory management.", []),
        ("Q-e", "What does an operating system do?", []),
        # Scope comparison (new evidence): explicit single source vs all workspace materials (null).
        ("A", "types of os?", [], (DOC,)),
        ("B", "types of os?", [], None),
        ("C", "Explain the functions of an operating system", [], (DOC,)),
        ("D", "Explain the functions of an operating system", [], None),
        # Live conditions of each turn, under both scopes.
        ("LIVE-2N", "types of os?", [T("what is os?", A1)], None),
        ("LIVE-3N", "Explain the functions of an operating system",
         [T("what is os?", A1), T("types of os?", INSUFFICIENT_CONTEXT)], None),
        ("LIVE-4", "types of os?", H3, (DOC,)),
        ("LIVE-4N", "types of os?", H3, None),
    ]
    if which != ["all"]:
        cases = [c for c in cases if c[0].split()[0] in which]
    results = []
    try:
        for c in cases:
            r = await run_case(*c[:3], retriever, generator, conv, settings, store, *c[3:])
            results.append(r)
            print(json.dumps(r, ensure_ascii=False), flush=True)
    finally:
        await chat.close()
        vectors.close()
    with open(os.path.join(S, "trace_results.json"), "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=1)


asyncio.run(main())
