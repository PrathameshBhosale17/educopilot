"""Live local LAYA check. Run with ``python -m scripts.laya_smoke``."""
import asyncio

from laya import Router

from app.core.config import Settings
from app.models.schemas import RetrievalResult
from app.services.laya_decision import QUESTION, LayaDecision


def main():
    cases = [
        {"state": {"question": "Where are documents stored?",
                   "passage": "Documents are stored in Qdrant."}, "questions": QUESTION},
        {"state": {"question": "Where are documents stored?",
                   "passage": "Bananas grow in warm climates."}, "questions": QUESTION},
    ]
    results = Router().predict_batch(cases, batch_size=2)
    scores = [float(row["answers"]["relevant"]["noul"]) for row in results]
    print({"relevant_passage": scores[0], "unrelated_passage": scores[1]})
    decision = LayaDecision(Settings(_env_file=None, laya_enabled=True))
    candidates = [RetrievalResult("unrelated", "doc", cases[1]["state"]["passage"], .9, {}),
                  RetrievalResult("relevant", "doc", cases[0]["state"]["passage"], .8, {})]
    try:
        selected, report = asyncio.run(decision.select("Where are documents stored?", candidates, 1))
        assert report["status"] == "applied", report
        assert selected[0].chunk_id == "relevant", report
        print({"adapter_status": report["status"], "baseline": report["baseline_ids"],
               "selected": report["selected_ids"]})
    finally:
        decision.close()


if __name__ == "__main__":
    main()
