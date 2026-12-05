"""Computes every number used in the load-test report from the raw result files.

Inputs  : loadtest/results/raw/*.jsonl, resources.csv, resources_llama.csv
Outputs : loadtest/results/summary.json and one CSV table per scenario (loadtest/results/tables/)

Percentiles use linear interpolation between closest ranks. With few samples per level, p95/p99
are close to the maximum; the report states the sample size next to every percentile.
"""
import csv
import json
import statistics
from collections import defaultdict
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RAW = ROOT / "results" / "raw"
OUT = ROOT / "results"


def load(name):
    path = RAW / f"{name}.jsonl"
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def pct(values, q):
    if not values:
        return None
    v = sorted(values)
    if len(v) == 1:
        return v[0]
    pos = (len(v) - 1) * q / 100
    lo, hi = int(pos), min(int(pos) + 1, len(v) - 1)
    return v[lo] + (v[hi] - v[lo]) * (pos - lo)


def lat(values):
    return {"n": len(values), "avg": statistics.mean(values) if values else None, "p50": pct(values, 50),
            "p95": pct(values, 95), "p99": pct(values, 99), "min": min(values) if values else None,
            "max": max(values) if values else None}


# ------------------------------------------------------------------ resources
def read_counters(path):
    if not path.exists():
        return [], []
    with open(path, encoding="utf-8", errors="replace") as fh:
        rows = list(csv.reader(fh))
    header, data = rows[0], rows[1:]
    out = []
    for row in data:
        try:
            ts = datetime.strptime(row[0], "%m/%d/%Y %H:%M:%S.%f").timestamp()
        except (ValueError, IndexError):
            continue
        vals = []
        for cell in row[1:]:
            try:
                vals.append(float(cell))
            except ValueError:
                vals.append(None)
        out.append((ts, vals))
    return header[1:], out


SYS_HDR, SYS = read_counters(RAW / "resources.csv")
LLM_HDR, LLM = read_counters(RAW / "resources_llama.csv")


def col(header, needle):
    for i, name in enumerate(header):
        if needle in name:
            return i
    return None


def window(samples, header, needle, t0, t1, agg):
    i = col(header, needle)
    if i is None:
        return None
    vals = [v[i] for ts, v in samples if t0 <= ts <= t1 and i < len(v) and v[i] is not None]
    return agg(vals) if vals else None


def resources(t0, t1):
    llm_ws = window(LLM, LLM_HDR, "Working Set - Private", t0, t1, max)
    llm_cpu = window(LLM, LLM_HDR, "% Processor Time", t0, t1, statistics.mean)
    return {
        "cpu_avg_pct": window(SYS, SYS_HDR, "Processor(_Total)", t0, t1, statistics.mean),
        "cpu_max_pct": window(SYS, SYS_HDR, "Processor(_Total)", t0, t1, max),
        "ram_available_min_mb": window(SYS, SYS_HDR, "Available MBytes", t0, t1, min),
        "ram_committed_max_gb": (window(SYS, SYS_HDR, "Committed Bytes", t0, t1, max) or 0) / 1e9 or None,
        "model_ram_max_gb": llm_ws / 1e9 if llm_ws else None,
        # per-process % is relative to ONE logical CPU on Windows; 12 logical CPUs on this laptop
        "model_cpu_avg_pct_of_machine": llm_cpu / 12 if llm_cpu is not None else None,
    }


EVENTS = load("events")


def batch_windows(scenario):
    starts = {}
    out = {}
    for e in EVENTS:
        if e.get("scenario") != scenario:
            continue
        key = (e.get("level"), e.get("rep"))
        if e["event"] == "batch_start":
            starts[key] = e["t"]
        elif e["event"] == "batch_end" and key in starts:
            out[key] = (starts[key], e["t"])
    return out


# ------------------------------------------------------------------ scenario summaries
def chat_summary(rows, scenario):
    by_level = defaultdict(list)
    for r in rows:
        if r.get("role", "chat") == "chat":
            by_level[r["level"]].append(r)
    windows = batch_windows(scenario)
    table = []
    for level in sorted(by_level):
        rs = by_level[level]
        ok = [r for r in rs if r["outcome"] in ("answered", "declined")]
        failed = [r for r in rs if r["outcome"] not in ("answered", "declined")]
        reps = sorted({r["rep"] for r in rs})
        walls = defaultdict(float)
        for r in rs:
            walls[r["rep"]] = r.get("batch_wall_s") or walls[r["rep"]]
        res = [resources(*windows[(level, rep)]) for rep in reps if (level, rep) in windows]
        def agg(key, fn):
            vals = [x[key] for x in res if x.get(key) is not None]
            return fn(vals) if vals else None
        errors = defaultdict(int)
        for r in failed:
            errors[(r["outcome"], (r.get("error") or "")[:90])] += 1
        table.append({
            "users": level, "reps": len(reps), "requests": len(rs), "successful": len(ok), "failed": len(failed),
            "success_rate": len(ok) / len(rs) if rs else None,
            "answered": sum(r["outcome"] == "answered" for r in rs),
            "declined": sum(r["outcome"] == "declined" for r in rs),
            "http_429": sum(r.get("status") == 429 for r in rs),
            "http_503": sum(r.get("status") == 503 for r in rs),
            "http_5xx": sum((r.get("status") or 0) >= 500 for r in rs),
            "stream_errors": sum(r["outcome"] == "stream_error" for r in rs),
            "timeouts": sum(r["outcome"] == "client_timeout" or "timed out" in (r.get("error") or "").lower()
                            or "temporarily unavailable" in (r.get("error") or "").lower() for r in failed),
            "latency_success_s": lat([r["total_s"] for r in ok]),
            "latency_all_s": lat([r["total_s"] for r in rs]),
            "ttft_success_s": lat([r["ttft_s"] for r in ok if r.get("ttft_s") is not None]),
            "failure_time_s": lat([r["total_s"] for r in failed]),
            "throughput_rps": statistics.mean([sum(1 for r in ok if r["rep"] == rep) / walls[rep]
                                               for rep in reps if walls[rep]]) if reps else None,
            "answers_per_min": statistics.mean([60 * sum(1 for r in ok if r["rep"] == rep) / walls[rep]
                                                for rep in reps if walls[rep]]) if reps else None,
            "batch_wall_avg_s": statistics.mean([walls[rep] for rep in reps]) if reps else None,
            "correct_fact": sum(r["check"]["correct_fact"] for r in rs),
            "correct_fact_of_answered": f"{sum(r['check']['correct_fact'] for r in rs if r['outcome'] == 'answered')}/"
                                        f"{sum(r['outcome'] == 'answered' for r in rs)}",
            "leaks": sum(bool(r["check"]["leak_terms"]) for r in rs),
            "foreign_citations": sum(len(r["check"]["foreign_citations"]) for r in rs),
            "answered_with_citation": sum(r["outcome"] == "answered" and r["check"]["citations"] > 0 for r in rs),
            "citations_on_fact_page": sum(r["outcome"] == "answered" and r["check"]["citations_point_to_fact_page"]
                                          for r in rs),
            "history_ok": sum(bool(r.get("history_ok")) for r in rs),
            "error_breakdown": [{"outcome": k[0], "message": k[1], "count": v} for k, v in errors.items()],
            "cpu_avg_pct": agg("cpu_avg_pct", statistics.mean), "cpu_max_pct": agg("cpu_max_pct", max),
            "ram_available_min_mb": agg("ram_available_min_mb", min),
            "ram_committed_max_gb": agg("ram_committed_max_gb", max),
            "model_ram_max_gb": agg("model_ram_max_gb", max),
            "model_cpu_avg_pct_of_machine": agg("model_cpu_avg_pct_of_machine", statistics.mean),
        })
    return table


def ingest_summary(rows, scenario):
    by_level = defaultdict(list)
    for r in rows:
        if scenario == "mixed" and r.get("role") != "upload":
            continue
        by_level[r["level"]].append(r)
    windows = batch_windows(scenario)
    table = []
    for level in sorted(by_level):
        rs = by_level[level]
        ok = [r for r in rs if r["outcome"] == "ready"]
        reps = sorted({r["rep"] for r in rs})
        res = [resources(*windows[(level, rep)]) for rep in reps if (level, rep) in windows]
        errors = defaultdict(int)
        for r in rs:
            if r["outcome"] != "ready":
                errors[(r["outcome"], (r.get("error") or "")[:90])] += 1
        walls = {r["rep"]: r.get("batch_wall_s") for r in rs}
        table.append({
            "users": level, "reps": len(reps), "requests": len(rs), "successful": len(ok), "failed": len(rs) - len(ok),
            "http_429": sum(r.get("status") == 429 for r in rs), "http_503": sum(r.get("status") == 503 for r in rs),
            "timeouts": sum(r["outcome"] == "client_timeout" for r in rs),
            "latency_success_s": lat([r["total_s"] for r in ok]), "latency_all_s": lat([r["total_s"] for r in rs]),
            "throughput_docs_per_s": statistics.mean([sum(1 for r in ok if r["rep"] == rep) / walls[rep]
                                                     for rep in reps if walls.get(rep)]) if reps else None,
            "batch_wall_avg_s": statistics.mean([walls[rep] for rep in reps if walls.get(rep)]) if reps else None,
            "cleanup_deletes_ok": sum(r.get("cleanup_delete_status") == 200 for r in rs if r.get("file_id")),
            "error_breakdown": [{"outcome": k[0], "message": k[1], "count": v} for k, v in errors.items()],
            "cpu_avg_pct": (statistics.mean([x["cpu_avg_pct"] for x in res if x["cpu_avg_pct"] is not None])
                            if any(x["cpu_avg_pct"] is not None for x in res) else None),
            "ram_available_min_mb": (min(x["ram_available_min_mb"] for x in res if x["ram_available_min_mb"] is not None)
                                     if any(x["ram_available_min_mb"] is not None for x in res) else None),
        })
    return table


def retrieval_summary(rows):
    by_level = defaultdict(list)
    for r in rows:
        by_level[r["level"]].append(r)
    table = []
    for level in sorted(by_level):
        rs = by_level[level]
        ok = [r for r in rs if not r["error"]]
        table.append({
            "users": level, "reps": len({r["rep"] for r in rs}), "requests": len(rs), "successful": len(ok),
            "failed": len(rs) - len(ok), "latency_ms": {k: (v * 1000 if isinstance(v, float) else v)
                                                       for k, v in lat([r["total_s"] for r in ok]).items()},
            "foreign_hits": sum(len(r["foreign_hits"]) for r in rs),
            "fact_in_top_hit": sum(r["fact_in_top_hit"] for r in rs),
            "fact_in_any_hit": sum(r["fact_in_any_hit"] for r in rs),
        })
    return table


def main():
    chat = load("chat")
    varied = load("varied")
    summary = {
        "generated": datetime.now().isoformat(timespec="seconds"),
        "chat": chat_summary(chat, "chat"),
        "varied": chat_summary(varied, "varied"),
        "mixed_chat": chat_summary(load("mixed"), "mixed"),
        "mixed_upload": ingest_summary(load("mixed"), "mixed"),
        "ingest": ingest_summary(load("ingest"), "ingest"),
        "retrieval": retrieval_summary(load("retrieval")),
        "ratelimit": load("ratelimit"),
        "isolation": load("isolation"),
        "warmup": load("warmup"),
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "summary.json").write_text(json.dumps(summary, indent=2, default=str))
    tables = OUT / "tables"
    tables.mkdir(exist_ok=True)
    for key in ("chat", "varied", "mixed_chat", "mixed_upload", "ingest", "retrieval"):
        rows = summary[key]
        if not rows:
            continue
        flat = []
        for row in rows:
            f = {}
            for k, v in row.items():
                if isinstance(v, dict):
                    for kk, vv in v.items():
                        f[f"{k}.{kk}"] = vv
                elif not isinstance(v, list):
                    f[k] = v
            flat.append(f)
        with open(tables / f"{key}.csv", "w", newline="", encoding="utf-8") as fh:
            w = csv.DictWriter(fh, fieldnames=list(flat[0]))
            w.writeheader()
            w.writerows(flat)
    print(json.dumps({k: len(v) if isinstance(v, list) else v for k, v in summary.items()}, indent=1))


if __name__ == "__main__":
    main()
