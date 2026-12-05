"""Rank every chunk of the video by cosine to a question, using the backend's own Embedder (all-minilm)."""
import asyncio, os, sys, math
os.environ.update({"EMBEDDING_MODEL": "all-minilm", "VECTOR_SIZE": "384", "EMBED_API_URL": "", "OLLAMA_URL": "http://localhost:11434"})
sys.path.insert(0, r"D:\Accion-Project\integration")
from qdrant_client import QdrantClient
from app.core.config import Settings
from app.services.embedder import Embedder
from app.services.bm25_index import tokenize
S = os.path.dirname(os.path.abspath(__file__))
DOC = "6ae341db18df46d51df19599"
WATCH = {42: "goals & functions?", 50: "functions? (analogy)", 52: "modules: file/process/IO/network/storage/security", 53: "two main modules", 22: "intermediary user-hardware", 25: "what is OS: intermediary"}
c = QdrantClient(path=os.path.join(S, "scan", "qdrant"))
pts, off = [], None
while True:
    b, off = c.scroll("tenant_c58c1cea65fd_384", limit=256, offset=off, with_payload=True, with_vectors=True)
    pts += [p for p in b if p.payload.get("document_id") == DOC and p.payload.get("generation") == 1]
    if off is None: break
def cos(a, b):
    return sum(x*y for x, y in zip(a, b)) / (math.sqrt(sum(x*x for x in a)) * math.sqrt(sum(y*y for y in b)))
async def main():
    emb = Embedder(Settings())
    for q in sys.argv[1:]:
        v = await emb.encode(q)
        ranked = sorted(((cos(v, p.vector), p.payload) for p in pts), key=lambda t: -t[0])
        print(f"\nQ: {q!r}  (chunks={len(ranked)}; query tokens for BM25: {tokenize(q)})")
        print("  top-5:", [(round(s, 4), p["index"], p["start_seconds"]) for s, p in ranked[:5]])
        for rank, (s, p) in enumerate(ranked, 1):
            if p["index"] in WATCH:
                print(f"  supporting idx={p['index']:>3} t={p['start_seconds']:>8} rank={rank:>3}/{len(ranked)} cos={s:.4f}  [{WATCH[p['index']]}]")
    sample = next(p.payload["text"] for p in pts if p.payload["index"] == 52)
    print("\nBM25 tokens of chunk 52 (first 15):", tokenize(sample)[:15])
asyncio.run(main())
