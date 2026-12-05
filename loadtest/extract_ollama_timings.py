"""Extracts per-request llama3 timings from Ollama's server.log (numbers only, no prompt text).

For every POST /api/chat handled by Ollama in the time window, records: prompt tokens, tokens reused
from Ollama's prompt cache, prompt-processing time, generated tokens, generation time and total time.
Output: loadtest/results/raw/ollama_timings.csv

Usage: python loadtest/extract_ollama_timings.py <server.log> <YYYY/MM/DD> <HH:MM start> <HH:MM end>
"""
import csv
import re
import sys
from pathlib import Path

log, day, start, end = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
OUT = Path(__file__).resolve().parent / "results" / "raw" / "ollama_timings.csv"

RE_NTOK = re.compile(r"task\.n_tokens = (\d+)")
RE_CACHED = re.compile(r"cached n_tokens = (\d+)")
RE_PROMPT = re.compile(r"prompt eval time =\s+([\d.]+) ms /\s+(\d+) tokens")
RE_EVAL = re.compile(r"^.*\|\s+eval time =\s+([\d.]+) ms /\s+(\d+) tokens")
RE_GIN = re.compile(r"\[GIN\] (\d{4}/\d{2}/\d{2}) - (\d{2}:\d{2}:\d{2}) \|\s*(\d+) \|\s*([\d.]+)(ms|s|m[\d.]*s)? \|.*\"(/api/\w+)\"")

rows, cur = [], {}
for line in Path(log).read_text(encoding="utf-8", errors="replace").splitlines():
    if m := RE_NTOK.search(line):
        cur = {"prompt_tokens": int(m.group(1))}
    elif m := RE_CACHED.search(line):
        cur["cached_tokens"] = int(m.group(1))
    elif m := RE_PROMPT.search(line):
        cur["prompt_eval_ms"], cur["prompt_eval_tokens"] = float(m.group(1)), int(m.group(2))
    elif (m := RE_EVAL.search(line)) and "prompt eval" not in line:
        cur["gen_ms"], cur["gen_tokens"] = float(m.group(1)), int(m.group(2))
    elif m := RE_GIN.search(line):
        d, t, status, path = m.group(1), m.group(2), m.group(3), m.group(6)
        if path == "/api/chat" and d == day and start <= t[:5] <= end:
            rows.append({"time": t, "http_status": status, "ollama_total": line.split("|")[2].strip(), **cur})
        if path == "/api/chat":
            cur = {}

OUT.parent.mkdir(parents=True, exist_ok=True)
fields = ["time", "http_status", "ollama_total", "prompt_tokens", "cached_tokens", "prompt_eval_tokens",
          "prompt_eval_ms", "gen_tokens", "gen_ms"]
with open(OUT, "w", newline="", encoding="utf-8") as fh:
    w = csv.DictWriter(fh, fieldnames=fields, extrasaction="ignore")
    w.writeheader()
    w.writerows(rows)
print(f"{len(rows)} /api/chat requests written to {OUT}")
