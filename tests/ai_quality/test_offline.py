"""Offline checks for the AI answer-quality benchmark: no network, no Ollama, no model call.

- dataset integrity and category coverage
- PDF ground truth found in the canonical source text
- scoring rules (language detection, refusal detection, fact recall, copying, verdicts)
- citation-guard behaviour of the PRODUCTION functions (llm_generator._finalize, canonical_query._build_response)
- production PDF extraction on the fixtures (Latin scripts exact; scanned -> no_text)
- known multilingual defects recorded as xfail (non-strict) so a fix shows up as XPASS, not as a silent change
"""
import json
import re
from pathlib import Path

import pytest

from tests.ai_quality import scoring as S
from tests.ai_quality.dataset import CASES, GUARD_CASES, SOURCES

HERE = Path(__file__).resolve().parent
SPEC = json.loads((HERE / "fixtures" / "sources.json").read_text(encoding="utf-8"))
DOCS = {d["id"]: d for d in SPEC["documents"]}


def canonical(src, page):
    return " ".join(DOCS[SOURCES[src]["doc"]]["pages"][page - 1])


# ------------------------------------------------------------------ dataset
def test_case_ids_unique_and_fields_present():
    ids = [c["id"] for c in CASES]
    assert len(ids) == len(set(ids))
    for c in CASES:
        assert c["question"].strip() and c["lang"] and c["criteria"], c["id"]
        assert c["expect"] in {"answer", "refuse", "partial", "correct_premise", "any"}, c["id"]
        assert all(s in SOURCES or s == "__missing__" for s in c["scope"]), c["id"]
        if c["expect"] in {"answer", "partial", "correct_premise"}:
            assert c["facts"] and c["support"], f"{c['id']} needs key facts and a supporting location"
        for f in c["facts"]:
            for p in f:
                re.compile(p)


def test_every_benchmark_category_is_represented():
    counts = {}
    for c in CASES:
        counts[c["category"]] = counts.get(c["category"], 0) + 1
    for cat in ("A_pdf", "B_youtube", "C_followup", "D_hindi", "E_multidoc", "F_refusal", "M_multilingual"):
        assert counts.get(cat, 0) >= 8, (cat, counts.get(cat))
    assert sum(c["expect"] == "refuse" for c in CASES) >= 15


def test_pdf_ground_truth_is_in_the_original_source():
    for c in CASES:
        for g in c["gt"]:
            if "page" in g:
                text = " ".join(canonical(g["src"], g["page"]).split()).casefold()
                for s in g["contains"]:
                    assert " ".join(s.split()).casefold() in text, (c["id"], g["src"], g["page"], s)


def test_supporting_pages_exist():
    for c in CASES:
        for s in c["support"]:
            if "page" in s:
                assert 1 <= s["page"] <= len(DOCS[SOURCES[s["src"]]["doc"]]["pages"]), c["id"]


def test_fixture_pdfs_exist():
    for d in SPEC["documents"]:
        assert (HERE / "fixtures" / "pdf" / d["file"]).is_file(), d["file"]


# ------------------------------------------------------------------ scoring rules
@pytest.mark.parametrize("text,lang", [
    ("The authority was founded in 1962 [1].", "en"),
    ("समिति की स्थापना वर्ष 2014 में हुई थी और इसके 312 सदस्य हैं।", "hi"),
    ("केंद्राची स्थापना 2011 साली झाली आणि संस्थापिका सरिता देशमुख आहेत.", "mr"),
    ("সমবায়ে ৮৫টি পুকুর আছে।", "bn"),
    ("தோட்டத்தில் 1,150 தொழிலாளர்கள் பணிபுரிகின்றனர்.", "ta"),
    ("La cooperativa fue fundada en 2007 por Mariela Quintanar.", "es"),
    ("સ્થાપના 1962માં થઈ હતી.", "gu"),
    ("اتھارٹی 1962 میں قائم ہوئی۔", "ur"),
])
def test_detect_language(text, lang):
    assert S.detect_language(text) == lang


def test_refusal_and_fact_recall():
    assert S.is_refusal(S.INSUFFICIENT)
    assert S.language_ok(S.INSUFFICIENT, "hi") is None
    assert S.fact_recall("Founded in 1962 by Ilse Varnholt [1].", [["1962"], ["Varnholt"]]) == 1.0
    assert S.fact_recall("Founded in 1962 [1].", [["1962"], ["Varnholt"]]) == 0.5
    assert S.fact_hits("[1] 41 villages", [[r"\b41\b"]]) == [True]


def test_copy_signals_and_bullets():
    src = "A percolation pond is a shallow pond that holds rainwater long enough for it to soak into the ground."
    assert S.verbatim_share("A percolation pond is a shallow pond [1].", src) >= 0.95   # all but the final full stop
    assert S.verbatim_share("It is a small pool where rain sinks underground.", src) < 0.3
    assert S.bullet_count("- one\n- two\n* three\ntext") == 3


def _m(**kw):
    base = {"error": None, "refused": False, "citations": 1, "citations_valid": True, "forbidden": [], "fact_recall": 1.0,
            "language_ok": True, "citations_topical_any": True, "identical_to_previous": False, "bullet_count": 0, "answer_language": "en"}
    return {**base, **kw}


def test_verdict_rules():
    case = {"expect": "answer", "lang": "en", "followup_check": None, "bullets": None}
    assert S.verdict(case, _m())[0] == "PASS"
    assert S.verdict(case, _m(fact_recall=0.5))[0] == "PARTIAL"
    assert S.verdict(case, _m(fact_recall=0.0))[0] == "FAIL"
    assert S.verdict(case, _m(refused=True, citations=0))[0] == "FAIL"
    assert S.verdict(case, _m(citations_valid=False))[0] == "FAIL"
    assert S.verdict(case, _m(language_ok=False, answer_language="en"))[0] == "PARTIAL"
    refuse = {**case, "expect": "refuse"}
    assert S.verdict(refuse, _m(refused=True, citations=0))[0] == "PASS"
    assert S.verdict(refuse, _m())[0] == "FAIL"
    fu = {**case, "followup_check": "new_info"}
    assert S.verdict(fu, _m(identical_to_previous=True))[0] == "FAIL"
    anycase = {**case, "expect": "any"}
    assert S.verdict(anycase, _m(refused=True, citations=0))[0] == "PASS"


# ------------------------------------------------------------------ production citation guard (no model)
def test_citation_guard_suite_matches_expectations():
    from tests.ai_quality.run_benchmark import guard_suite
    rows = guard_suite()
    assert len(rows) == len(GUARD_CASES)
    failing = [(r["id"], r["what"], r["result"]) for r in rows if not r["pass"]]
    assert not failing, failing


# ------------------------------------------------------------------ production PDF extraction on the fixtures
def _extract(src):
    from app.api.ingest_v1 import extract_pdf_pages
    data = (HERE / "fixtures" / "pdf" / DOCS[SOURCES[src]["doc"]]["file"]).read_bytes()
    return dict(extract_pdf_pages(data))


@pytest.mark.parametrize("src", ["halvren", "korrin", "brightwater", "lunaria"])
def test_latin_script_pdfs_extract_exactly(src):
    pages = _extract(src)
    for n in range(1, len(DOCS[SOURCES[src]["doc"]]["pages"]) + 1):
        assert " ".join(pages[n].split()) == canonical(src, n)


def test_english_scanned_pdf_is_read_with_ocr():
    # ING-02: scanned pages are read with the local OCR engine. OCR may drop a space between words, so the
    # check is on the facts, not on exact text.
    pages = _extract("orvane_scan")
    flat = " ".join(" ".join(t.split()) for t in pages.values())
    for fact in ["Orvane", "Lighthouse", "1871", "12 seconds", "19 nautical"]:
        assert fact in flat, fact


def test_hindi_scanned_pdf_still_reports_no_text():
    # The OCR model does not read Devanagari (it returns only the numbers), so the page stays unread and the
    # user gets the clear "couldn't read" message instead of a document that can answer nothing.
    with pytest.raises(Exception) as exc:
        _extract("himgiri_scan")
    assert getattr(exc.value, "code", None) == "no_text"


@pytest.mark.xfail(strict=False, reason="KNOWN DEFECT (benchmark finding MD-1): Indic-script PDF text layers extract with "
                                        "dropped conjuncts / misordered vowel signs; ground-truth facts are lost")
@pytest.mark.parametrize("src", ["tarangpur", "velgaon", "nilpur", "semmalai"])
def test_indic_pdfs_extract_faithfully(src):
    pages = _extract(src)
    for n in range(1, len(DOCS[SOURCES[src]["doc"]]["pages"]) + 1):
        assert " ".join(pages[n].split()) == canonical(src, n)


@pytest.mark.xfail(strict=False, reason="KNOWN DEFECT (benchmark finding MD-2): BM25 tokenizer r'\\w+' splits Indic words "
                                        "at vowel signs / viramas into single consonants")
@pytest.mark.parametrize("word", ["कंस्ट्रक्टर", "केंद्राची", "প্রতিষ্ঠাতা", "தேயிலைத்"])
def test_bm25_keeps_indic_words_whole(word):
    from app.services.bm25_index import tokenize
    assert tokenize(word) == [word]
