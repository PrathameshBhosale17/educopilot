"""Re-chunk the saved caption ground truth with the backend's own youtube_chunks() and report, for each cited
start time, the reproduced chunk index (compare with the live chunk_id suffix), its time range and text."""
import json, sys
sys.path.insert(0, r"D:\Accion-Project\integration")
from app.core.config import get_settings
from app.api.ingest_v1 import youtube_chunks
from app.processors.youtube_processor import YouTubeSegment
GT = r"D:/Accion-Project/.work/testdata/youtube/bSrm9RXwBaI.hi.json"
CITED = {1035.47: "g1:88", 1026.08: "g1:87", 1054.31: "g1:90", 1162.43: "g1:99"}
d = json.load(open(GT, encoding="utf-8"))
segs = [YouTubeSegment(float(s["start"]), float(s["duration"]), s["text"].strip()) for s in d["segments"] if s["text"].strip()]
chunks = youtube_chunks(segs, get_settings(), "YouTube video bSrm9RXwBaI")
out = {"ground_truth": GT, "chunks_total": len(chunks), "cited": []}
for i, (part, a, b, _) in enumerate(chunks):
    if round(a, 2) in CITED:
        out["cited"].append({"live_chunk_id_suffix": CITED[round(a, 2)], "reproduced_index": i, "start": a, "end": b,
                             "contains_copy_constructor": "कॉपी कंस्ट्रक्टर" in part.text, "text": part.text})
out["keyword_occurrences_copy_constructor"] = [s.start for s in segs if "कॉपी कंस्ट्रक्टर" in s.text]
json.dump(out, open(sys.argv[1], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps([(c["live_chunk_id_suffix"], c["reproduced_index"], c["start"], c["end"]) for c in out["cited"]]))
