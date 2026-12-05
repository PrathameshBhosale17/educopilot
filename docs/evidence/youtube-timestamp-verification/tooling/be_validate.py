import json, sys
sys.path.insert(0, r"D:\Accion-Project\integration")
from types import SimpleNamespace
from app.services.source_fetch import youtube_video_id, SourceNotAllowed
from app.processors.youtube_processor import _extract_video_id
s = SimpleNamespace(ingest_youtube_enabled=True)
out = []
for u in json.load(open(sys.argv[1], encoding="utf-8")):
    # 4C sends url.trim() (route.ts), so the backend sees the trimmed value
    t = u.strip()
    try:
        out.append({"url": u, "backend": "accepted", "video_id": youtube_video_id(t, s), "extractor_4ab": _extract_video_id(t)})
    except SourceNotAllowed as e:
        out.append({"url": u, "backend": "refused", "reason": e.reason})
print(json.dumps(out))
