"""One-shot caption ground-truth capture: list tracks, fetch the track ingestion would pick (same ranking as
app/api/ingest_v1.fetch_youtube_transcript), save JSON. Exactly 2 requests to YouTube; no retries."""
import json, sys, time
from youtube_transcript_api import YouTubeTranscriptApi
vid, out = sys.argv[1], sys.argv[2]
api = YouTubeTranscriptApi()
t0 = time.time()
listing = list(api.list(vid))
tracks = [{"code": t.language_code, "language": t.language, "generated": t.is_generated} for t in listing]
rank = lambda t: (0 if t.language_code.split("-")[0] == "en" else 1, 1 if t.is_generated else 0)
chosen = sorted(listing, key=rank)[0]
raw = chosen.fetch().to_raw_data()
json.dump({"video_id": vid, "tracks": tracks, "chosen": chosen.language_code, "generated": chosen.is_generated,
           "segments": raw}, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps({"tracks": tracks, "chosen": chosen.language_code, "segments": len(raw),
                  "last_end": round(raw[-1]["start"] + raw[-1]["duration"], 1), "seconds": round(time.time() - t0, 1)}))
