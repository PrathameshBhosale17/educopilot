"""Scenario B (component level): concurrent workspace-scoped retrieval, WITHOUT answer generation.

Runs the backend's real retrieval code (HybridRetriever.retrieve_scoped: query embedding via Ollama
all-minilm, BM25 + vector search over embedded Qdrant, RRF, neighbour expansion) against the
load-test vector store, for N simultaneous users each searching their own workspace.

The embedded Qdrant store allows ONE process, so the isolated test backend (port 8101) must be
stopped while this runs. The real data/qdrant store is never opened.

Usage:  python loadtest/retrieval_bench.py --levels 1,2,5,10,20,30 --reps 5
"""
import argparse
import asyncio
import json
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))
os.environ["QDRANT_LOCAL_PATH"] = "data/loadtest/qdrant"
os.environ["INGEST_DATA_DIR"] = "data/loadtest/ingest"

from qdrant_client import QdrantClient  # noqa: E402

from app.api.canonical_query import _active_generations  # noqa: E402
from app.core.config import get_settings  # noqa: E402
from app.models.schemas import RetrievalConfig  # noqa: E402
from app.services.embedder import Embedder  # noqa: E402
from app.services.hybrid_retriever import HybridRetriever  # noqa: E402
from app.services.local_qdrant import serialized  # noqa: E402
from app.services.vector_store import RetrievalScope, VectorStoreManager  # noqa: E402

sys.path.insert(0, str(ROOT / "loadtest"))
from harness import QUESTIONS, STATE, append, log_event  # noqa: E402


async def one(retriever, settings, state_ns, rec, field, label):
    ws = rec["workspace_id"]
    scope = RetrievalScope(ws, None, generations=_active_generations(state_ns, ws))
    config = RetrievalConfig(top_k=settings.top_k_default, score_threshold=settings.score_threshold_default,
                             window_size=settings.window_size_default, search_mode="hybrid")
    t0 = time.perf_counter()
    error = None
    hits = []
    try:
        hits, _context = await retriever.retrieve_scoped(QUESTIONS[field], config, scope)
    except Exception as exc:  # noqa: BLE001
        error = f"{type(exc).__name__}: {str(exc)[:120]}"
    elapsed = time.perf_counter() - t0
    own_doc = rec["base_file_id"]
    docs = [h.document_id for h in hits]
    expected = {"code": rec["facts"]["code"], "engineer": rec["facts"]["engineer"],
                "year": str(rec["facts"]["year"])}[field]
    return {**label, "user": rec["k"], "field": field, "total_s": elapsed, "error": error,
            "hits": len(hits), "foreign_hits": [d for d in docs if d != own_doc],
            "fact_in_top_hit": bool(hits) and expected in hits[0].text,
            "fact_in_any_hit": any(expected in h.text for h in hits)}


async def main(levels, reps):
    settings = get_settings()
    client = serialized(QdrantClient(path=settings.qdrant_local_path))
    retriever = HybridRetriever(VectorStoreManager(client, settings), Embedder(settings), settings)
    state_ns = SimpleNamespace(settings=settings, ingest_store=None)
    users = json.loads(STATE.read_text())["users"]
    fields = list(QUESTIONS)
    for rep in range(1, reps + 1):
        for level in levels:
            recs = [{**users[str(k)], "k": k} for k in range(1, level + 1)]
            label = {"scenario": "retrieval", "level": level, "rep": rep}
            log_event("batch_start", scenario="retrieval", level=level, rep=rep)
            wall0 = time.perf_counter()
            results = await asyncio.gather(*[one(retriever, settings, state_ns, r, fields[i % 3], label)
                                             for i, r in enumerate(recs)])
            wall = time.perf_counter() - wall0
            for res in results:
                res["batch_wall_s"] = wall
                append("retrieval", res)
            log_event("batch_end", scenario="retrieval", level=level, rep=rep, wall_s=wall)
            times = sorted(r["total_s"] for r in results)
            print(f"[retrieval] rep {rep} level {level:>2}: max={times[-1]*1000:.0f}ms "
                  f"min={times[0]*1000:.0f}ms errors={sum(1 for r in results if r['error'])} "
                  f"foreign={sum(len(r['foreign_hits']) for r in results)} "
                  f"fact_found={sum(r['fact_in_any_hit'] for r in results)}/{level}", flush=True)
            await asyncio.sleep(2)
    client.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--levels", default="1,2,5,10,20,30")
    p.add_argument("--reps", type=int, default=5)
    a = p.parse_args()
    asyncio.run(main([int(x) for x in a.levels.split(",")], a.reps))
