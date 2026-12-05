import json, os, re, sys
from qdrant_client import QdrantClient
S = os.path.dirname(os.path.abspath(__file__))
c = QdrantClient(path=os.path.join(S, "scan", "qdrant"))
coll = "tenant_c58c1cea65fd_384"
DOC = "6ae341db18df46d51df19599"
pts, off = [], None
while True:
    batch, off = c.scroll(coll, limit=256, offset=off, with_payload=True, with_vectors=False)
    pts += batch
    if off is None: break
mine = [p.payload for p in pts if p.payload.get("document_id") == DOC]
gens = sorted({p.get("generation") for p in mine})
print("collection points:", len(pts), "| this video chunks:", len(mine), "| generations:", gens)
sample = mine[0]
print("payload keys:", sorted(sample.keys()), "| metadata keys:", sorted((sample.get("metadata") or {}).keys()))
chunks = sorted(mine, key=lambda p: p.get("start_seconds", 0))
md = chunks[0]
print("title:", md.get("title"), "| language:", md.get("language"), "| last start:", chunks[-1].get("start_seconds"))
terms = sys.argv[1:]
for t in terms:
    hits = [p for p in chunks if t.lower() in (p.get("text") or "").lower()]
    print(f"\n### '{t}': {len(hits)} chunk(s)")
    for p in hits[:6]:
        m = p
        txt = " ".join(p["text"].split())
        i = txt.lower().find(t.lower())
        print(f"  t={m.get('start_seconds')} idx={m.get('index')} id=…{m.get('chunk_id')[-12:]}  …{txt[max(0,i-100):i+170]}…")
