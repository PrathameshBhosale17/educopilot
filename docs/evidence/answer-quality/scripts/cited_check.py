import json, os, sys
sys.path.insert(0, r"D:\Accion-Project\integration")
from qdrant_client import QdrantClient
S = os.path.dirname(os.path.abspath(__file__))
rs = {json.loads(l)['label']: json.loads(l) for l in open(os.path.join(S, 'scope.jsonl'), encoding='utf-8') if l.startswith('{"label"')}
ids = set(rs['LIVE-4']['prepared']['included_ids'])
c = QdrantClient(path=os.path.join(S, "scan", "qdrant"))
pts, off = [], None
while True:
    b, off = c.scroll("tenant_c58c1cea65fd_384", limit=256, offset=off, with_payload=True, with_vectors=False)
    pts += [p.payload for p in b if p.payload.get("chunk_id") in ids]
    if off is None: break
text = " ".join(p["text"] for p in sorted(pts, key=lambda p: p["start_seconds"]))
print("cited chunks:", len(pts), "| combined chars:", len(text))
claims = {"Windows": "Windows", "Linux": "Linux", "Android": "Android", "macOS/Mac": "Mac", "iOS": "iOS",
          "desktop (डेस्कटॉप)": "डेस्कटॉप", "mobile (मोबाइल)": "मोबाइल", "server (सर्वर)": "सर्वर",
          "embedded (एंबेडेड/एम्बेडेड)": "बेडेड", "VxWorks": "VxWorks", "QNX": "QNX", "GUI": "GUI", "CLI/command": "कमांड"}
for label, needle in claims.items():
    print(f"  {label:28} {'PRESENT' if needle.lower() in text.lower() else 'absent'}")
for p in sorted(pts, key=lambda p: p["start_seconds"]):
    print(f"\n[{p['start_seconds']}] " + " ".join(p["text"].split())[:260])
