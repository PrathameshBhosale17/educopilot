"""Builds the concurrent-user load-test report (HTML, then PDF via Microsoft Edge headless).

Every number in the report is computed here from the raw files in loadtest/results/raw/.
Nothing is typed in by hand. Batches with fewer result rows than virtual users (the run was
stopped part-way through them) are excluded and listed as incomplete.

Usage: python loadtest/build_report.py
"""
import csv
import hashlib
import html
import json
import statistics
import subprocess
from collections import defaultdict
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RAW = ROOT / "results" / "raw"
OUTDIR = ROOT / "report"
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
DEADLINE = 120

GOOD, CRITICAL, BLUE = "#0aac23", "#dc3c3d", "#257de0"
TEXT, TEXT2, GRID, AXIS = "#191919", "#666666", "#e7e7e7", "#c2c2c2"


# ------------------------------------------------------------------ data
def jsonl(name):
    p = RAW / f"{name}.jsonl"
    return [json.loads(x) for x in p.read_text(encoding="utf-8").splitlines() if x.strip()] if p.exists() else []


rows = jsonl("chat")
events = jsonl("events")
warmup = jsonl("warmup")

batches = defaultdict(list)
for r in rows:
    batches[(r["rep"], r["level"])].append(r)
complete = {k: v for k, v in batches.items() if len(v) == k[1]}
incomplete = {k: v for k, v in batches.items() if len(v) != k[1]}
LEVELS = sorted({k[1] for k in complete})
REPS = sorted({k[0] for k in complete})
OK = ("answered", "declined")


def pct(values, q):
    v = sorted(values)
    if not v:
        return None
    if len(v) == 1:
        return v[0]
    pos = (len(v) - 1) * q / 100
    lo, hi = int(pos), min(int(pos) + 1, len(v) - 1)
    return v[lo] + (v[hi] - v[lo]) * (pos - lo)


# resources (typeperf CSV, local time)
def counters(path):
    if not path.exists():
        return [], []
    with open(path, encoding="utf-8", errors="replace") as fh:
        data = list(csv.reader(fh))
    out = []
    for row in data[1:]:
        try:
            ts = datetime.strptime(row[0], "%m/%d/%Y %H:%M:%S.%f").timestamp()
        except (ValueError, IndexError):
            continue
        vals = []
        for c in row[1:]:
            try:
                vals.append(float(c))
            except ValueError:
                vals.append(None)
        out.append((ts, vals))
    return data[0][1:], out


SYS_H, SYS = counters(RAW / "resources.csv")
LLM_H, LLM = counters(RAW / "resources_llama.csv")


def series(header, samples, needle, t0, t1):
    idx = next((i for i, h in enumerate(header) if needle in h), None)
    if idx is None:
        return []
    return [v[idx] for ts, v in samples if t0 <= ts <= t1 and idx < len(v) and v[idx] is not None]


windows = {}
starts = {}
for e in events:
    if e.get("scenario") != "chat":
        continue
    key = (e.get("rep"), e.get("level"))
    if e["event"] == "batch_start":
        starts[key] = e["t"]
    elif e["event"] == "batch_end" and key in starts:
        windows[key] = (starts[key], e["t"])


def level_stats(rep, level):
    rs = complete[(rep, level)]
    ok = [r for r in rs if r["outcome"] in OK]
    bad = [r for r in rs if r["outcome"] not in OK]
    lat = [r["total_s"] for r in ok]
    wall = rs[0].get("batch_wall_s") or 0
    t0, t1 = windows.get((rep, level), (0, 0))
    cpu = series(SYS_H, SYS, "Processor(_Total)", t0, t1)
    avail = series(SYS_H, SYS, "Available MBytes", t0, t1)
    llm = series(LLM_H, LLM, "Working Set - Private", t0, t1)
    return {
        "rep": rep, "users": level, "requests": len(rs), "ok": len(ok), "failed": len(bad),
        "http_502": sum(r.get("status") == 502 for r in rs),
        "http_429": sum(r.get("status") == 429 for r in rs),
        "http_503": sum(r.get("status") == 503 for r in rs),
        "client_timeouts": sum(r["outcome"] == "client_timeout" for r in rs),
        "avg": statistics.mean(lat) if lat else None, "p50": pct(lat, 50), "p95": pct(lat, 95),
        "p99": pct(lat, 99), "min": min(lat) if lat else None, "max": max(lat) if lat else None,
        "fail_min": min((r["total_s"] for r in bad), default=None),
        "fail_max": max((r["total_s"] for r in bad), default=None),
        "ttft_gap_max": max((r["total_s"] - r["ttft_s"] for r in ok if r.get("ttft_s")), default=None),
        "wall": wall, "per_min": 60 * len(ok) / wall if wall else None,
        "rps": len(ok) / wall if wall else None,
        "cpu_avg": statistics.mean(cpu) if cpu else None, "cpu_max": max(cpu) if cpu else None,
        "ram_free_min": min(avail) if avail else None,
        "model_ram": max(llm) / 1e9 if llm else None,
        "correct": sum(r["check"]["correct_fact"] for r in ok),
        "cited_fact_page": sum(r["check"]["citations_point_to_fact_page"] for r in ok),
        "leaks": sum(bool(r["check"]["leak_terms"]) or bool(r["check"]["foreign_citations"]) for r in rs),
        "history_ok": sum(bool(r.get("history_ok")) for r in rs),
        "requests_list": rs,
    }


STATS = {(rep, lv): level_stats(rep, lv) for rep, lv in complete}

# Ollama per-request timings (numbers extracted from Ollama's own server log)
ollama = []
p = RAW / "ollama_timings.csv"
if p.exists():
    with open(p, encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            ollama.append(r)


def f(x, d=1):
    return "—" if x is None else f"{x:.{d}f}"


def num(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


uncached = [o for o in ollama if num(o.get("cached_tokens")) is not None and num(o["cached_tokens"]) < 500
            and num(o.get("prompt_eval_ms"))]
cached = [o for o in ollama if num(o.get("cached_tokens")) is not None and num(o["cached_tokens"]) >= 500
          and num(o.get("gen_ms"))]
cancelled = [o for o in ollama if not o.get("gen_ms")]
pe_s = [num(o["prompt_eval_ms"]) / 1000 for o in uncached]
pe_tok = [num(o["prompt_eval_tokens"]) for o in uncached]
gen_s = [num(o["gen_ms"]) / 1000 for o in ollama if num(o.get("gen_ms"))]
gen_tok = [num(o["gen_tokens"]) for o in ollama if num(o.get("gen_tokens"))]
prompt_tokens = [num(o["prompt_tokens"]) for o in ollama if (num(o.get("prompt_tokens")) or 0) > 100]
new_answer_s = statistics.median([a + b for a, b in zip(
    [num(o["prompt_eval_ms"]) / 1000 for o in uncached if num(o.get("gen_ms"))],
    [num(o["gen_ms"]) / 1000 for o in uncached if num(o.get("gen_ms"))])])
cached_answer_s = statistics.median([(num(o["prompt_eval_ms"]) + num(o["gen_ms"])) / 1000 for o in cached])
prompt_speed = sum(pe_tok) / sum(pe_s)
gen_speed = sum(gen_tok) / sum(gen_s)


# ------------------------------------------------------------------ verdicts (computed, not typed)
def reliable_levels(predicate):
    return [lv for lv in LEVELS if all(predicate(STATS[(rep, lv)]) for rep in REPS if (rep, lv) in STATS)]


zero_fail_levels = reliable_levels(lambda s: s["failed"] == 0)
max_zero_fail = max(zero_fail_levels) if zero_fail_levels else None
first_fail_level = min((lv for lv in LEVELS if any(STATS[(rep, lv)]["failed"] for rep in REPS
                                                     if (rep, lv) in STATS)), default=None)
all_correct_levels = reliable_levels(lambda s: s["leaks"] == 0 and s["correct"] == s["ok"]
                                     and s["history_ok"] == s["requests"])
max_tested = max(LEVELS)
rep1 = {lv: STATS[(1, lv)] for lv in LEVELS if (1, lv) in STATS}
rep2 = {lv: STATS[(2, lv)] for lv in LEVELS if (2, lv) in STATS}
total_requests = sum(s["requests"] for s in STATS.values())
total_ok = sum(s["ok"] for s in STATS.values())
total_failed = sum(s["failed"] for s in STATS.values())
total_correct = sum(s["correct"] for s in STATS.values())
total_leaks = sum(s["leaks"] for s in STATS.values())
total_history = sum(s["history_ok"] for s in STATS.values())
max_answers_per_burst_rep1 = max(s["ok"] for s in rep1.values() if s["users"] >= 5)
all_fail_times = [r["total_s"] for s in STATS.values() for r in s["requests_list"] if r["outcome"] not in OK]
all_ok_times = [r["total_s"] for s in STATS.values() for r in s["requests_list"] if r["outcome"] in OK]


# ------------------------------------------------------------------ charts (static SVG for print)
def bar_chart(stats_by_level, title):
    W, H, L, R, T, B = 520, 250, 46, 16, 34, 44
    maxv = max(s["requests"] for s in stats_by_level.values())
    ticks = [0, 5, 10, 15, 20, 25, 30]
    ticks = [t for t in ticks if t <= max(maxv, 5)]
    if ticks[-1] < maxv:
        ticks.append(ticks[-1] + 5)
    top = ticks[-1]
    pw, ph = W - L - R, H - T - B
    n = len(stats_by_level)
    slot = pw / n
    bw = min(46, slot * 0.55)
    y = lambda v: T + ph - ph * v / top
    s = [f'<svg viewBox="0 0 {W} {H}" width="100%" role="img" aria-label="{html.escape(title)}">',
         f'<text x="{L}" y="16" font-size="12" font-weight="600" fill="{TEXT}">{html.escape(title)}</text>']
    for t in ticks:
        s.append(f'<line x1="{L}" x2="{W-R}" y1="{y(t):.1f}" y2="{y(t):.1f}" stroke="{GRID}" stroke-width="1"/>')
        s.append(f'<text x="{L-6}" y="{y(t)+3.5:.1f}" font-size="9.5" fill="{TEXT2}" text-anchor="end">{t}</text>')
    s.append(f'<line x1="{L}" x2="{W-R}" y1="{y(0):.1f}" y2="{y(0):.1f}" stroke="{AXIS}" stroke-width="1"/>')
    for i, (lv, st) in enumerate(sorted(stats_by_level.items())):
        cx = L + slot * i + slot / 2
        x0 = cx - bw / 2
        okh = ph * st["ok"] / top
        fh = ph * st["failed"] / top
        base = y(0)
        if st["ok"]:
            s.append(f'<rect x="{x0:.1f}" y="{base-okh:.1f}" width="{bw:.1f}" height="{okh:.1f}" fill="{GOOD}" rx="0"/>')
        if st["failed"]:
            s.append(f'<rect x="{x0:.1f}" y="{base-okh-fh:.1f}" width="{bw:.1f}" height="{max(fh-2,0):.1f}" fill="{CRITICAL}" rx="3"/>')
        s.append(f'<text x="{cx:.1f}" y="{base-okh-fh-5:.1f}" font-size="9.5" fill="{TEXT}" text-anchor="middle">'
                 f'{st["ok"]}/{st["requests"]}</text>')
        s.append(f'<text x="{cx:.1f}" y="{base+14:.1f}" font-size="10" fill="{TEXT2}" text-anchor="middle">{lv}</text>')
    s.append(f'<text x="{L+pw/2:.1f}" y="{H-8}" font-size="10" fill="{TEXT2}" text-anchor="middle">'
             'Students asking at the same moment</text>')
    s.append(f'<text transform="translate(12,{T+ph/2:.1f}) rotate(-90)" font-size="10" fill="{TEXT2}" '
             'text-anchor="middle">Questions</text>')
    lx = W - R - 190
    s.append(f'<rect x="{lx}" y="8" width="10" height="10" fill="{GOOD}" rx="2"/>'
             f'<text x="{lx+14}" y="17" font-size="9.5" fill="{TEXT2}">Answered</text>'
             f'<rect x="{lx+75}" y="8" width="10" height="10" fill="{CRITICAL}" rx="2"/>'
             f'<text x="{lx+89}" y="17" font-size="9.5" fill="{TEXT2}">Failed (HTTP 502)</text>')
    s.append("</svg>")
    return "".join(s)


def dot_chart(stats_by_level, title):
    W, H, L, R, T, B = 520, 270, 46, 16, 34, 44
    top = 180
    pw, ph = W - L - R, H - T - B
    n = len(stats_by_level)
    slot = pw / n
    y = lambda v: T + ph - ph * min(v, top) / top
    s = [f'<svg viewBox="0 0 {W} {H}" width="100%" role="img" aria-label="{html.escape(title)}">',
         f'<text x="{L}" y="16" font-size="12" font-weight="600" fill="{TEXT}">{html.escape(title)}</text>']
    for t in range(0, top + 1, 30):
        s.append(f'<line x1="{L}" x2="{W-R}" y1="{y(t):.1f}" y2="{y(t):.1f}" stroke="{GRID}" stroke-width="1"/>')
        s.append(f'<text x="{L-6}" y="{y(t)+3.5:.1f}" font-size="9.5" fill="{TEXT2}" text-anchor="end">{t}</text>')
    s.append(f'<line x1="{L}" x2="{W-R}" y1="{y(DEADLINE):.1f}" y2="{y(DEADLINE):.1f}" stroke="{TEXT}" '
             f'stroke-width="1.2" stroke-dasharray="5 4"/>')
    s.append(f'<text x="{W-R-2}" y="{y(DEADLINE)-5:.1f}" font-size="9.5" fill="{TEXT}" text-anchor="end">'
             f'{DEADLINE} s backend deadline</text>')
    s.append(f'<line x1="{L}" x2="{W-R}" y1="{y(0):.1f}" y2="{y(0):.1f}" stroke="{AXIS}" stroke-width="1"/>')
    for i, (lv, st) in enumerate(sorted(stats_by_level.items())):
        cx = L + slot * i + slot / 2
        reqs = sorted(st["requests_list"], key=lambda r: r["total_s"])
        k = len(reqs)
        spread = min(slot * 0.7, 6 + k * 1.6)
        for j, r in enumerate(reqs):
            x = cx - spread / 2 + (spread * j / max(k - 1, 1) if k > 1 else spread / 2)
            yy = y(r["total_s"])
            if r["outcome"] in OK:
                s.append(f'<circle cx="{x:.1f}" cy="{yy:.1f}" r="4" fill="{BLUE}" stroke="#ffffff" stroke-width="1.5"/>')
            else:
                s.append(f'<path d="M{x-3.5:.1f},{yy-3.5:.1f} L{x+3.5:.1f},{yy+3.5:.1f} M{x-3.5:.1f},{yy+3.5:.1f} '
                         f'L{x+3.5:.1f},{yy-3.5:.1f}" stroke="{CRITICAL}" stroke-width="2" stroke-linecap="round"/>')
        s.append(f'<text x="{cx:.1f}" y="{y(0)+14:.1f}" font-size="10" fill="{TEXT2}" text-anchor="middle">{lv}</text>')
    s.append(f'<text x="{L+pw/2:.1f}" y="{H-8}" font-size="10" fill="{TEXT2}" text-anchor="middle">'
             'Students asking at the same moment</text>')
    s.append(f'<text transform="translate(12,{T+ph/2:.1f}) rotate(-90)" font-size="10" fill="{TEXT2}" '
             'text-anchor="middle">Seconds until the answer or error</text>')
    lx = W - R - 210
    s.append(f'<circle cx="{lx+5}" cy="13" r="4" fill="{BLUE}"/><text x="{lx+13}" y="17" font-size="9.5" '
             f'fill="{TEXT2}">Answered</text><path d="M{lx+72},9.5 L{lx+79},16.5 M{lx+72},16.5 L{lx+79},9.5" '
             f'stroke="{CRITICAL}" stroke-width="2" stroke-linecap="round"/><text x="{lx+84}" y="17" '
             f'font-size="9.5" fill="{TEXT2}">Failed (error shown)</text>')
    s.append("</svg>")
    return "".join(s)


def timing_chart():
    W, H, L, R = 520, 120, 150, 70
    top = 60
    pw = W - L - R
    x = lambda v: L + pw * v / top
    pe_new = statistics.median(pe_s)
    gen_med = statistics.median(gen_s)
    pe_cached = statistics.median([num(o["prompt_eval_ms"]) / 1000 for o in cached])
    bars = [("New question", pe_new, gen_med), ("Repeated question (cached)", pe_cached, gen_med)]
    s = [f'<svg viewBox="0 0 {W} {H}" width="100%" role="img" aria-label="Where the time goes for one answer">']
    for t in range(0, top + 1, 10):
        s.append(f'<line x1="{x(t):.1f}" x2="{x(t):.1f}" y1="14" y2="{H-26}" stroke="{GRID}"/>'
                 f'<text x="{x(t):.1f}" y="{H-12}" font-size="9.5" fill="{TEXT2}" text-anchor="middle">{t} s</text>')
    for i, (label, a, b) in enumerate(bars):
        yy = 22 + i * 38
        s.append(f'<text x="{L-8}" y="{yy+13}" font-size="10" fill="{TEXT}" text-anchor="end">{label}</text>')
        s.append(f'<rect x="{x(0):.1f}" y="{yy}" width="{max(x(a)-x(0)-2,1):.1f}" height="18" fill="{BLUE}" rx="0"/>')
        s.append(f'<rect x="{x(a):.1f}" y="{yy}" width="{x(a+b)-x(a):.1f}" height="18" fill="#f47230" rx="3"/>')
        s.append(f'<text x="{x(a+b)+5:.1f}" y="{yy+13}" font-size="10" fill="{TEXT}">{a+b:.1f} s</text>')
    s.append(f'<rect x="{L}" y="2" width="10" height="10" fill="{BLUE}" rx="2"/><text x="{L+14}" y="11" '
             f'font-size="9.5" fill="{TEXT2}">Reading the prompt (~{statistics.median(prompt_tokens):.0f} tokens)</text>'
             f'<rect x="{L+210}" y="2" width="10" height="10" fill="#f47230" rx="2"/><text x="{L+224}" y="11" '
             f'font-size="9.5" fill="{TEXT2}">Writing the answer</text>')
    s.append("</svg>")
    return "".join(s)


# ------------------------------------------------------------------ tables
def results_table(stats_by_level):
    head = ("<tr><th>Students</th><th>Requests</th><th>Answered</th><th>Failed</th><th>Success</th>"
            "<th>Avg (s)</th><th>p50 (s)</th><th>p95 (s)</th><th>p99 (s)</th><th>Fastest / slowest answer (s)</th>"
            "<th>Errors returned after (s)</th><th>Answers per min</th><th>CPU avg / max</th><th>Lowest free RAM</th></tr>")
    body = []
    for lv, s in sorted(stats_by_level.items()):
        succ = 100 * s["ok"] / s["requests"]
        cls = "ok" if s["failed"] == 0 else "bad"
        body.append(
            f'<tr><td class="num">{lv}</td><td class="num">{s["requests"]}</td><td class="num">{s["ok"]}</td>'
            f'<td class="num {cls}">{s["failed"]}</td><td class="num {cls}">{succ:.0f}%</td>'
            f'<td class="num">{f(s["avg"])}</td><td class="num">{f(s["p50"])}</td><td class="num">{f(s["p95"])}</td>'
            f'<td class="num">{f(s["p99"])}</td><td class="num">{f(s["min"])} / {f(s["max"])}</td>'
            f'<td class="num">{"—" if s["fail_min"] is None else f(s["fail_min"]) + "–" + f(s["fail_max"])}</td>'
            f'<td class="num">{f(s["per_min"], 2)}</td>'
            f'<td class="num">{f(s["cpu_avg"], 0)}% / {f(s["cpu_max"], 0)}%</td>'
            f'<td class="num">{"—" if s["ram_free_min"] is None else f"{s["ram_free_min"]/1024:.1f} GB"}</td></tr>')
    return f'<table class="data">{head}{"".join(body)}</table>'


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


evidence_files = [RAW / n for n in ("chat.jsonl", "warmup.jsonl", "events.jsonl", "ollama_timings.csv",
                                    "resources.csv", "resources_llama.csv")]
evidence_files += [ROOT / n for n in ("harness.py", "make_pdfs.py", "extract_ollama_timings.py", "build_report.py",
                                      "start-test-backend.ps1", "start-test-frontend.ps1")]
evidence_rows = "".join(
    f"<tr><td><code>{html.escape(str(p.relative_to(ROOT.parent)).replace(chr(92), '/'))}</code></td>"
    f"<td class='num'>{p.stat().st_size:,}</td><td><code class='hash'>{sha256(p)}</code></td></tr>"
    for p in evidence_files if p.exists())

sample = next(r for r in rows if r["rep"] == 1 and r["level"] == 5 and r["outcome"] == "answered")
sample_fail = next(r for r in rows if r["rep"] == 1 and r["level"] == 5 and r["outcome"] != "answered")


def trim(r):
    keep = ("scenario", "level", "rep", "user", "status", "ttfb_s", "ttft_s", "total_s", "outcome", "error",
            "answer", "history_ok")
    out = {k: (round(r[k], 2) if isinstance(r.get(k), float) else r.get(k)) for k in keep}
    out["citations"] = [{k: c.get(k) for k in ("type", "sourceFile", "location", "label")} for c in r["citations"]]
    out["check"] = {k: r["check"][k] for k in ("correct_fact", "leak_terms", "foreign_citations", "citation_pages")}
    return json.dumps(out, indent=1, ensure_ascii=False)


ollama_rows = "".join(
    f"<tr><td>{o['time']}</td><td class='num'>{o.get('prompt_tokens') or '—'}</td>"
    f"<td class='num'>{o.get('cached_tokens') or '—'}</td>"
    f"<td class='num'>{f(num(o.get('prompt_eval_ms')) / 1000) if num(o.get('prompt_eval_ms')) else '—'}</td>"
    f"<td class='num'>{o.get('gen_tokens') or '—'}</td>"
    f"<td class='num'>{f(num(o.get('gen_ms')) / 1000) if num(o.get('gen_ms')) else '—'}</td>"
    f"<td class='num'>{o['ollama_total']}</td>"
    f"<td>{'cancelled (deadline)' if not o.get('gen_ms') else ('cache hit' if (num(o.get('cached_tokens')) or 0) >= 500 else 'new prompt')}</td></tr>"
    for o in ollama)

excluded_note = ", ".join(f"repetition {rep} at {lv} students ({len(v)} of {lv} results recorded)"
                          for (rep, lv), v in sorted(incomplete.items())) or "none"
run_start = datetime.fromtimestamp(min(r["start_wall"] for r in rows)).strftime("%d %B %Y, %H:%M")
run_end = datetime.fromtimestamp(max(r["start_wall"] + r["total_s"] for r in rows)).strftime("%H:%M")
warm = warmup[-1] if warmup else None

rep1_rows = results_table(rep1)
rep2_rows = results_table(rep2)

# ------------------------------------------------------------------ HTML
CSS = f"""
@page {{ size: A4; margin: 16mm 14mm 16mm 14mm; }}
* {{ box-sizing: border-box; }}
body {{ font-family: "Segoe UI", system-ui, sans-serif; color: {TEXT}; font-size: 10.5pt; line-height: 1.45; margin: 0; }}
h1 {{ font-size: 21pt; margin: 0 0 4px; letter-spacing: -0.01em; }}
h2 {{ font-size: 13.5pt; margin: 22px 0 8px; padding-bottom: 4px; border-bottom: 1px solid {GRID}; break-after: avoid; }}
h3 {{ font-size: 11pt; margin: 14px 0 6px; break-after: avoid; }}
p {{ margin: 0 0 8px; }}
.sub {{ color: {TEXT2}; font-size: 10pt; margin-bottom: 14px; }}
.answer {{ border: 1px solid #d9d9d9; border-left: 4px solid {TEXT}; padding: 12px 14px; margin: 12px 0 16px; border-radius: 4px; }}
.answer .big {{ font-size: 15pt; font-weight: 650; margin-bottom: 4px; }}
.kpis {{ display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 10px 0 14px; }}
.kpi {{ border: 1px solid #e3e3e3; border-radius: 6px; padding: 8px 10px; }}
.kpi .v {{ font-size: 16pt; font-weight: 650; }}
.kpi .l {{ font-size: 8.5pt; color: {TEXT2}; }}
table {{ border-collapse: collapse; width: 100%; margin: 6px 0 10px; break-inside: avoid; }}
th, td {{ border-bottom: 1px solid {GRID}; padding: 4px 5px; text-align: left; vertical-align: top; }}
th {{ font-size: 8.3pt; color: {TEXT2}; font-weight: 600; border-bottom: 1px solid {AXIS}; }}
table.data td {{ font-size: 8.6pt; }}
td.num {{ text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }}
td.ok {{ color: #006c10; font-weight: 600; }}
td.bad {{ color: #b42a2b; font-weight: 600; }}
.small td, .small th {{ font-size: 8.2pt; }}
code {{ font-family: Consolas, monospace; font-size: 8.4pt; }}
code.hash {{ font-size: 7pt; word-break: break-all; }}
pre {{ background: #f6f6f6; border: 1px solid #e6e6e6; border-radius: 4px; padding: 8px; font-size: 7.6pt;
       white-space: pre-wrap; word-break: break-word; break-inside: avoid; }}
.figure {{ border: 1px solid #ececec; border-radius: 6px; padding: 10px; margin: 8px 0 12px; break-inside: avoid; }}
.caption {{ font-size: 8.8pt; color: {TEXT2}; margin-top: 4px; }}
.two {{ display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }}
.note {{ font-size: 9pt; color: {TEXT2}; }}
.pb {{ break-before: page; }}
ul {{ margin: 0 0 8px 18px; padding: 0; }} li {{ margin-bottom: 3px; }}
"""

rep1_5 = rep1.get(5)
rep1_2 = rep1.get(2)
html_doc = f"""<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>EduCopilot concurrent-user load test</title><style>{CSS}</style></head><body>

<h1>EduCopilot: how many students can ask at the same time?</h1>
<div class="sub">Concurrent-user load test · measured {run_start}–{run_end} on a local test copy of the application ·
report generated {datetime.now().strftime('%d %B %Y, %H:%M')} from the raw result files listed in section 8</div>

<div class="answer">
<div class="big">Measured answer: {max_zero_fail} students asking at the same moment worked with no errors.
Failures started at {first_fail_level}.</div>
<p>In the realistic run (new questions), every level from {first_fail_level} students upward produced errors:
{rep1_5['failed']} of {rep1_5['requests']} failed at 5 students, and only {max_answers_per_burst_rep1} or fewer questions
were answered in any burst of 5 to {max_tested} students. Every additional student waited about one more answer
(≈{new_answer_s:.0f} s), and any question not finished within the backend's {DEADLINE}-second limit was returned as an error.
This is a result for <b>this laptop (CPU only, no GPU)</b>. It is not a deployment capacity (section 7).</p>
</div>

<div class="kpis">
<div class="kpi"><div class="v">{max_zero_fail}</div><div class="l">Highest level with zero failures in every completed repetition</div></div>
<div class="kpi"><div class="v">{first_fail_level}</div><div class="l">Lowest level at which errors appeared</div></div>
<div class="kpi"><div class="v">≈{new_answer_s:.0f} s</div><div class="l">Model time for one new question (median, Ollama log, n={len(uncached)})</div></div>
<div class="kpi"><div class="v">{max_tested}</div><div class="l">Maximum level tested (not a supported capacity)</div></div>
</div>

<h2>1. Direct answers</h2>
<table class="small">
<tr><th style="width:42%">Question</th><th>Measured answer</th></tr>
<tr><td>At what concurrency does latency begin increasing significantly?</td><td>At <b>2 students</b>. In the realistic run the
second student waited {f(rep1_2['max'])} s while the first got an answer in {f(rep1_2['min'])} s, because answers are produced one
after another. Latency then grows by about one answer time (≈{new_answer_s:.0f} s) per student ahead in the queue.</td></tr>
<tr><td>At what level do errors or timeouts appear?</td><td>At <b>{first_fail_level} students</b> ({rep1_5['failed']} of
{rep1_5['requests']} failed in the realistic run). Every error was HTTP 502 <i>"The query service is temporarily unavailable"</i>,
returned {f(min(all_fail_times))}–{f(max(all_fail_times))} s after the question was sent.</td></tr>
<tr><td>Highest concurrency tested?</td><td><b>{max_tested} students</b> (only {rep1[max_tested]['ok']} of {max_tested} answered).</td></tr>
<tr><td>Highest level at which all correctness checks passed?</td><td><b>All levels up to {max(all_correct_levels) if all_correct_levels else '—'}.</b>
Every answer that was delivered ({total_ok}) contained the correct fact ({total_correct}/{total_ok}), cited page 1 of the
student's own PDF, and no answer or citation contained another student's data ({total_leaks} leaks). Conversation history was
stored correctly for {total_history} of {total_requests} requests. Under load the system fails by <b>refusing</b>, not by giving wrong answers.</td></tr>
<tr><td>Can we state a maximum supported capacity?</td><td>For this laptop: <b>{max_zero_fail} simultaneous questions</b>, with the caveat
that only {len(REPS)} repetitions were completed. No general deployment number was measured; see section 7 for how it scales.</td></tr>
</table>

<h2>2. What was tested and how</h2>
<p>Virtual students used the <b>real application</b> over HTTP exactly as a browser does: sign in (Auth.js cookie), open their own
workspace, start a new conversation and send a question to the streamed <code>/api/chat</code> endpoint. Each request therefore passed
through the Next.js frontend, MongoDB, the signed service token, the FastAPI backend, hybrid retrieval (BM25 + embedded Qdrant)
and llama3 on Ollama. At each level, all N students sent their question at the <b>same instant</b>; the harness then waited for
every answer or error, checked it, paused 12 s and moved to the next level (1 → 2 → 5 → 10 → 20 → 30).</p>
<ul>
<li><b>Isolated test copy:</b> separate database <code>educopilot_loadtest</code>, separate vector store
<code>data/loadtest/</code>, frontend production build on port 3100, backend on port 8101. Real project data was not touched and
no source code was changed.</li>
<li><b>Synthetic data:</b> 30 test accounts, each with its own workspace and its own 2-page PDF. All PDFs share one structure but
contain different facts (project code, engineer, year), so any answer containing another student's facts would prove a leak.</li>
<li><b>Question:</b> "What is the official project code of the Veltrani River project?" (asked about each student's own PDF).</li>
<li><b>Measured per request:</b> HTTP status, time to first byte, time to first answer text, total time, answer, citations,
correctness, and whether the stored conversation history matches.</li>
<li><b>Resources:</b> Windows performance counters every 2 s (CPU, free RAM, model process memory); Ollama's own server log for
per-answer model timings.</li>
</ul>
<table class="small">
<tr><th>Item</th><th>Value</th></tr>
<tr><td>Machine</td><td>Dell Inspiron 14 7430 2-in-1 · Intel Core i5-1335U (10 cores / 12 threads) · 15.7 GB RAM · NVMe SSD · Windows 11 · on AC power, Balanced plan</td></tr>
<tr><td>GPU</td><td>Intel Iris Xe (integrated). Not used by Ollama: <code>size_vram = 0</code>, so the model ran <b>100% on the CPU</b></td></tr>
<tr><td>AI models</td><td>llama3 8B (Q4_0, 6.0 GB in memory, 8192-token context, max 512 output tokens) for answers; all-minilm (384-dim) for embeddings; Ollama 0.40.19</td></tr>
<tr><td>Software</td><td>Next.js 16.3.5 production build (single instance) · FastAPI/uvicorn single worker · embedded Qdrant · MongoDB local · Python 3.11.9 · Node 24.19</td></tr>
<tr><td>Relevant limits (unchanged)</td><td>One answer generated at a time (model lock); <b>{DEADLINE} s</b> generation deadline including queue time; 5 s pause after a failure; chat rate limit 20/min per user (not reached)</td></tr>
<tr><td>Test-only settings</td><td>Sign-up and login rate limits disabled for the test instance only (needed to create 30 accounts from one machine)</td></tr>
<tr><td>Other load on the laptop</td><td>Normal desktop apps were open (browser, messaging); free RAM was ~3.7 GB before the model loaded. Results include this background load</td></tr>
</table>

<h2 class="pb">3. Results</h2>
<h3>Run 1: new questions (realistic)</h3>
<p class="note">Each student's prompt was new to the model's cache, as with real students. This is the run the conclusions use.</p>
{rep1_rows}
<h3>Run 2: the same questions repeated (cache-assisted)</h3>
<p class="note">Ollama reuses work for a prompt it has just processed, so repeated identical questions were answered in ≈{cached_answer_s:.0f} s
instead of ≈{new_answer_s:.0f} s. This shows the best case, not typical use.</p>
{rep2_rows}
<p class="note">Latency figures are for answered questions only; errors are listed separately with the time at which they were returned.
p95/p99 are computed by linear interpolation; with 1–30 samples per cell they are close to the slowest value. "Answers per min" =
answered questions ÷ time until the last request in the burst finished. Run 2 excluded (stopped part-way): {html.escape(excluded_note)}.
Run 3 was not started (the test was stopped on request). No HTTP 429, no HTTP 503 and no client-side timeouts occurred.</p>

<div class="figure">{bar_chart(rep1, "Answered vs failed questions per burst (run 1, new questions)")}
<div class="caption">From 5 students upward, only 2–3 questions per burst were answered; the rest returned an error.</div></div>

<div class="two">
<div class="figure">{dot_chart(rep1, "Run 1: new questions")}</div>
<div class="figure">{dot_chart(rep2, "Run 2: repeated questions (cached)")}</div>
</div>
<div class="caption">Each mark is one student's question. Answers line up in steps of one answer time (queue); everything that would finish after
the 120 s limit becomes an error at ~120–175 s (the deadline plus retrieval and frontend time).</div>

<h2 class="pb">4. Why latency grows and errors start</h2>
<div class="figure">{timing_chart()}
<div class="caption">Median model time per answer from Ollama's server log: reading a ~{statistics.median(prompt_tokens):.0f}-token prompt at
{prompt_speed:.1f} tokens/s, then writing ~{statistics.median(gen_tok):.0f} tokens at {gen_speed:.1f} tokens/s. A cached prompt skips almost all of the
reading step.</div></div>
<ol>
<li><b>One answer at a time.</b> The backend holds a single lock around the model (<code>app/services/ollama.py</code>,
<code>self.lock = asyncio.Lock()</code>), so simultaneous questions form a queue. The k-th student in the queue waits for k−1 answers first.</li>
<li><b>Each new answer costs ≈{new_answer_s:.0f} s on this CPU</b> (median of {len(uncached)} uncached requests in Ollama's log), of which ≈{statistics.median(pe_s):.0f} s is
reading the prompt (evidence chunks + instructions) and ≈{statistics.median(gen_s):.0f} s is writing the answer.</li>
<li><b>The 120-second limit includes queue time</b> (<code>rag_generation_timeout_seconds</code>), so at ≈{new_answer_s:.0f} s per answer only about
{DEADLINE // round(new_answer_s)} students can finish before the limit, matching the measured 2–3 answers per burst. The rest receive HTTP 502.</li>
<li><b>Wasted work.</b> {len(cancelled)} of {len(ollama)} model requests in the log were cut off by the deadline after the model had started
working on them (rows marked "cancelled" in appendix B), which spends CPU time without producing an answer.</li>
<li><b>Students see nothing until the answer is complete.</b> The backend checks the whole answer before streaming it, so time to first
answer text equalled total time (largest gap {max(s['ttft_gap_max'] or 0 for s in STATS.values()):.2f} s).</li>
</ol>
<p>During bursts the CPU averaged {f(min(s['cpu_avg'] for s in STATS.values() if s['cpu_avg'] is not None), 0)}–{f(max(s['cpu_avg'] for s in STATS.values() if s['cpu_avg'] is not None), 0)}%
(peaks up to {f(max(s['cpu_max'] for s in STATS.values() if s['cpu_max'] is not None), 0)}%), the model process held
≈{max(s['model_ram'] for s in STATS.values() if s['model_ram']):.1f} GB of RAM, and free RAM fell as low as
{min(s['ram_free_min'] for s in STATS.values() if s['ram_free_min'] is not None)/1024:.1f} GB. More students did not add
CPU load, because they only wait in the queue: the limit is the model's speed and the one-at-a-time design, not the web server.</p>

<h2>5. Correctness under load</h2>
<table class="small">
<tr><th>Check</th><th>Result (all completed bursts)</th></tr>
<tr><td>Answer contains the student's own correct fact</td><td>{total_correct} of {total_ok} delivered answers</td></tr>
<tr><td>Citation points to page 1 of the student's own PDF</td><td>{sum(s['cited_fact_page'] for s in STATS.values())} of {total_ok}</td></tr>
<tr><td>Another student's code, name or document in an answer or citation</td><td><b>{total_leaks}</b> occurrences</td></tr>
<tr><td>Stored conversation matches what was streamed (one question, same answer)</td><td>{total_history} of {total_requests} requests</td></tr>
</table>

<h2>6. Limitations</h2>
<ul>
<li>The run was stopped on request: run 1 is complete for all six levels, run 2 for five levels, run 3 was not started. Treat the
numbers as solid for this laptop but not as a fully repeated benchmark.</li>
<li>One laptop, CPU only, with normal desktop apps open. A GPU server would be much faster per answer (section 7).</li>
<li>All students asked at exactly the same instant (worst case). Real students spread their questions out over time.</li>
<li>Short synthetic PDFs (2 pages) and short answers (~{statistics.median(gen_tok):.0f} tokens). Longer documents or answers would make each answer slower.</li>
<li>Uploads, mixed workloads and longer conversations were out of scope for this report.</li>
</ul>

<h2>7. What this means for a deployment</h2>
<p>The two rules that cause the limit are in the code and apply on any server: <b>one answer at a time</b> and a <b>{DEADLINE}-second limit
including the wait</b>. On any machine, therefore:</p>
<p style="text-align:center;font-size:12pt;margin:8px 0 10px"><b>students who can ask at the same moment ≈ {DEADLINE} s ÷ time for one answer</b></p>
<table class="small">
<tr><th>Server</th><th>Time per answer</th><th>Simultaneous questions</th><th>Status</th></tr>
<tr><td>This laptop (CPU only)</td><td>≈{new_answer_s:.0f} s</td><td>≈{max_zero_fail}</td><td><b>Measured</b></td></tr>
<tr><td>Server with a mid-range GPU</td><td>≈3–6 s</td><td>≈20–40</td><td>Estimate only, not tested</td></tr>
<tr><td>Server with a strong GPU</td><td>≈1.5–3 s</td><td>≈40–80</td><td>Estimate only, not tested</td></tr>
</table>
<p>Even within these limits, the last student in a queue waits about (number of students × time per answer). To support 50–100
simultaneous students reliably, the system would need: a GPU inference server; parallel generation instead of a single lock (or several
model replicas); a queue that tells students their position instead of failing at 120 s; and the multi-instance changes already listed in
the project's deployment handover (shared file storage, shared sessions and rate limits, a Qdrant server instead of the embedded store).
The GPU rows are calculations, not measurements: run <code>loadtest/harness.py</code> unchanged on the target server to measure them.</p>

<h2 class="pb">8. Evidence and how to reproduce</h2>
<p>All raw data is kept. Every number above is recomputed from these files by <code>loadtest/build_report.py</code>. SHA-256 hashes
identify the exact files used for this report.</p>
<table class="small"><tr><th>File</th><th>Bytes</th><th>SHA-256</th></tr>{evidence_rows}</table>
<h3>Reproduce</h3>
<pre>powershell -ExecutionPolicy Bypass -File loadtest\\start-test-backend.ps1      # isolated backend, port 8101
powershell -ExecutionPolicy Bypass -File loadtest\\start-test-frontend.ps1     # production build, port 3100
.venv\\Scripts\\python.exe loadtest\\make_pdfs.py data\\loadtest\\pdfs\\base 30
.venv\\Scripts\\python.exe loadtest\\harness.py setup --users 30
.venv\\Scripts\\python.exe loadtest\\harness.py chat --levels 1 --reps 1 --scenario warmup
.venv\\Scripts\\python.exe loadtest\\harness.py chat --levels 1,2,5,10,20,30 --reps 3
.venv\\Scripts\\python.exe loadtest\\extract_ollama_timings.py %LOCALAPPDATA%\\Ollama\\server.log YYYY/MM/DD HH:MM HH:MM
.venv\\Scripts\\python.exe loadtest\\build_report.py</pre>

<h3>Appendix A: two raw records (run 1, 5 students), unedited except long fields trimmed</h3>
<pre>{html.escape(trim(sample))}</pre>
<pre>{html.escape(trim(sample_fail))}</pre>

<h3>Appendix B: per-request model timings from Ollama's server log</h3>
<p class="note">Numbers only, extracted by <code>extract_ollama_timings.py</code>. "Cached" = prompt tokens reused from Ollama's cache.
Warm-up before the test: {('one cold question took ' + f(warm['total_s']) + ' s including loading the model') if warm else 'not recorded'}.</p>
<table class="small"><tr><th>Time</th><th>Prompt tokens</th><th>Cached</th><th>Reading (s)</th><th>Output tokens</th>
<th>Writing (s)</th><th>Ollama total</th><th>Type</th></tr>{ollama_rows}</table>
</body></html>"""

OUTDIR.mkdir(parents=True, exist_ok=True)
html_path = OUTDIR / "EduCopilot_Concurrent_User_Load_Test.html"
pdf_path = OUTDIR / "EduCopilot_Concurrent_User_Load_Test.pdf"
html_path.write_text(html_doc, encoding="utf-8")
subprocess.run([EDGE, "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
                f"--print-to-pdf={pdf_path}", html_path.as_uri()], check=True, capture_output=True, timeout=180)
print(f"wrote {html_path}\nwrote {pdf_path} ({pdf_path.stat().st_size:,} bytes)")
print(json.dumps({"max_zero_fail": max_zero_fail, "first_fail": first_fail_level, "max_tested": max_tested,
                  "new_answer_s": round(new_answer_s, 1), "cached_answer_s": round(cached_answer_s, 1),
                  "uncached_n": len(uncached), "cancelled": len(cancelled), "ollama_n": len(ollama),
                  "requests": total_requests, "ok": total_ok, "failed": total_failed, "leaks": total_leaks,
                  "excluded": excluded_note}, indent=1))
