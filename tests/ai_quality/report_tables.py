"""Aggregate a benchmark run into summary.json and print Markdown tables for the report.

Usage: .venv\\Scripts\\python.exe -X utf8 -m tests.ai_quality.report_tables <run_dir>
"""
from __future__ import annotations

import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path

from tests.ai_quality.dataset import CASES

BY_ID = {c["id"]: c for c in CASES}


def _mean(xs):
    xs = [x for x in xs if x is not None]
    return round(statistics.mean(xs), 3) if xs else None


def _rate(xs):
    xs = [bool(x) for x in xs if x is not None]
    return round(sum(xs) / len(xs), 3) if xs else None


def dims(rows):
    """The nine rubric dimensions, automatic part (see report section 3)."""
    ans = [r for r in rows if BY_ID[r["id"]]["expect"] != "refuse"]
    answered = [r for r in ans if not r["metrics"]["refused"]]
    fu = [r for r in rows if BY_ID[r["id"]].get("followup_check") == "new_info"]
    return {
        "1_factual_correctness_mean_fact_recall": _mean([r["metrics"]["fact_recall"] for r in ans]),
        "2_relevance_answered_when_answerable": _rate([not r["metrics"]["refused"] for r in ans if BY_ID[r["id"]]["expect"] in ("answer", "correct_premise", "partial")]),
        "3_evidence_support_mean_unsupported_share_same_language": _mean([r["metrics"]["unsupported_share"] for r in answered
                                                                         if BY_ID[r["id"]]["lang"] == _src_lang(r["id"])]),
        "4_citation_validity": _rate([r["metrics"]["citations_valid"] for r in rows if r["metrics"]["citations"]]),
        "5_citation_topicality_any": _rate([r["metrics"]["citations_topical_any"] for r in answered if r["metrics"]["citations"] and BY_ID[r["id"]]["support"]]),
        "6_language_consistency": _rate([r["metrics"]["language_ok"] for r in answered]),
        "7_paraphrasing_mean_verbatim_share": _mean([r["metrics"]["verbatim_share_vs_cited_source"] for r in answered]),
        "7b_copy_flag_rate_verbatim_gt_0.6": _rate([(r["metrics"]["verbatim_share_vs_cited_source"] or 0) > 0.6 for r in answered]),
        "8_followup_useful": _rate([r["metrics"]["verdict"] == "PASS" and not r["metrics"]["refused"] for r in fu]),
        "8b_followup_verbatim_repeat_rate": _rate([r["metrics"].get("identical_to_previous") for r in fu]),
        "9_refusal_correctness": _rate([r["metrics"]["refused"] == (BY_ID[r["id"]]["expect"] == "refuse") for r in rows
                                        if BY_ID[r["id"]]["expect"] != "any"]),
    }


def _src_lang(cid):
    from tests.ai_quality.dataset import SOURCES
    langs = {SOURCES[s]["lang"] for s in BY_ID[cid]["scope"] if s in SOURCES}
    return langs.pop() if len(langs) == 1 else None


def summarize(results, gt, probes):
    rows = results["cases"]
    verdicts = defaultdict(int)
    for r in rows:
        verdicts[r["metrics"]["verdict"]] += 1
    cats = defaultdict(list)
    for r in rows:
        cats[r["category"]].append(r)
    per_cat = {}
    for cat, rs in sorted(cats.items()):
        per_cat[cat] = {"case_runs": len(rs), "pass": sum(r["metrics"]["verdict"] == "PASS" for r in rs),
                        "partial": sum(r["metrics"]["verdict"] == "PARTIAL" for r in rs),
                        "fail": sum(r["metrics"]["verdict"] in ("FAIL", "ERROR") for r in rs),
                        "pass_rate": round(sum(r["metrics"]["verdict"] == "PASS" for r in rs) / len(rs), 3), **dims(rs),
                        "median_latency_s": statistics.median([r["seconds"] for r in rs]) if rs else None}
    # determinism: same answer text in every repetition
    reps = defaultdict(list)
    for r in rows:
        reps[r["id"]].append(r)
    det = {cid: {"identical_answers": len({x["answer"] for x in rs}) == 1, "verdicts": [x["metrics"]["verdict"] for x in rs]}
           for cid, rs in reps.items() if len(rs) > 1}
    failed = []
    for r in rows:
        if r["metrics"]["verdict"] in ("FAIL", "PARTIAL", "ERROR"):
            failed.append({"id": r["id"], "rep": r["rep"], "verdict": r["metrics"]["verdict"], "reasons": r["metrics"]["reasons"],
                           "stage": r["root_cause"]["stage"], "owner": r["root_cause"]["owner"],
                           "support_retrieved": r["root_cause"]["support_in_retrieved_context"],
                           "support_score": r["root_cause"]["support_score"]})
    streams = [r["stream"] for r in rows if "stream" in r]
    return {
        "overall": {"cases": len(reps), "case_runs": len(rows), **dict(verdicts),
                    "pass_rate": round(verdicts["PASS"] / len(rows), 3) if rows else None, **dims(rows),
                    "median_latency_s": statistics.median([r["seconds"] for r in rows]) if rows else None,
                    "p90_latency_s": sorted(r["seconds"] for r in rows)[int(0.9 * (len(rows) - 1))] if rows else None,
                    "deterministic_cases": sum(d["identical_answers"] for d in det.values()), "cases_with_reps": len(det),
                    "verdict_flips": sorted(cid for cid, d in det.items() if len(set(d["verdicts"])) > 1)},
        "ground_truth": {"items": len(gt), "found_in_source": sum(g["ok"] for g in gt),
                         "pdf_items_surviving_extraction": sum(1 for g in gt if g.get("survives_production_extraction")),
                         "pdf_items": sum(1 for g in gt if "page" in g)},
        "guard": {"cases": len(probes["guard"]), "pass": sum(g["pass"] for g in probes["guard"])},
        "categories": per_cat, "determinism": det, "failed": failed,
        "streaming": {"runs": len(streams), "done_once": sum(s["events"].get("done") == 1 for s in streams),
                      "errors": sum(s["events"].get("error", 0) > 0 for s in streams),
                      "deltas_equal_done": sum(bool(s["deltas_equal_done"]) for s in streams if s["deltas_equal_done"] is not None),
                      "with_deltas": sum(s["deltas_equal_done"] is not None for s in streams),
                      "same_refusal_decision": sum(bool(s.get("same_refusal_decision_as_nonstream")) for s in streams),
                      "median_first_event_s": statistics.median([s["first_event_s"] for s in streams if s["first_event_s"]]) if streams else None,
                      "median_total_s": statistics.median([s["total_s"] for s in streams]) if streams else None},
        "ingest": results.get("ingest"), "source_status": results.get("source_status"),
    }


def markdown(run: Path):
    results = json.loads((run / "results.json").read_text(encoding="utf-8"))
    summary = json.loads((run / "summary.json").read_text(encoding="utf-8"))
    p = print
    p("## Category scores\n")
    p("| Category | Runs | Pass | Partial | Fail | Pass rate | Fact recall | Refusal correct | Citation valid | Citation topical | Language OK | Verbatim share | Median s |")
    p("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    f = lambda x: "—" if x is None else (f"{x:.0%}" if isinstance(x, float) and x <= 1 else str(x))
    for cat, d in summary["categories"].items():
        p(f"| {cat} | {d['case_runs']} | {d['pass']} | {d['partial']} | {d['fail']} | {f(d['pass_rate'])} | {f(d['1_factual_correctness_mean_fact_recall'])} | "
          f"{f(d['9_refusal_correctness'])} | {f(d['4_citation_validity'])} | {f(d['5_citation_topicality_any'])} | {f(d['6_language_consistency'])} | "
          f"{f(d['7_paraphrasing_mean_verbatim_share'])} | {d['median_latency_s']} |")
    p("\n## Per case (all repetitions)\n")
    p("| Case | Rep | Verdict | Facts | Cit. | Topical | Lang | Verbatim | s | Stage (auto) | Answer (first 120 chars) |")
    p("|---|---|---|---|---|---|---|---|---|---|---|")
    for r in results["cases"]:
        m, rc = r["metrics"], r["root_cause"]
        ans = (r["answer"] or "").replace("\n", " ").replace("|", "/")[:120]
        p(f"| {r['id']} | {r['rep']} | {m['verdict']} | {f(m['fact_recall'])} | {m['citations']} | {f(m['citations_topical_any'])} | "
          f"{m['answer_language'] or '—'} | {f(m['verbatim_share_vs_cited_source'])} | {r['seconds']} | {rc['stage'] or ''} | {ans} |")


if __name__ == "__main__":
    markdown(Path(sys.argv[1]))
