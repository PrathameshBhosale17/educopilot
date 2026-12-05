"""Automatic checks for the AI answer-quality benchmark (transparent, deterministic, no LLM judge).

Each function measures ONE thing. Text similarity is never treated as correctness: fact recall uses explicit
key-fact patterns written from the source, and verbatim share is reported as a paraphrasing signal only.
Human-reviewed dimensions (correctness nuance, relevance, paraphrase quality) are recorded separately
(see human_review.json produced by the runner).
"""
from __future__ import annotations

import difflib
import re
import unicodedata

INSUFFICIENT = "The available documents do not provide enough context to answer this question."
CITE = re.compile(r"\s*\[\d+\]")
BLOCKS = {  # Unicode script blocks used for language/script detection
    "deva": (0x0900, 0x097F), "beng": (0x0980, 0x09FF), "taml": (0x0B80, 0x0BFF), "gujr": (0x0A80, 0x0AFF),
    "arab": (0x0600, 0x06FF),
}
SCRIPT_OF = {"hi": "deva", "mr": "deva", "bn": "beng", "ta": "taml", "gu": "gujr", "ur": "arab", "en": "latn", "es": "latn"}
# Function words that separate languages sharing a script (Hindi vs Marathi; English vs Spanish).
MARKERS = {
    "hi": {"है", "हैं", "और", "के", "की", "में", "से", "को", "था", "थी", "जाता", "होता", "नहीं", "यह", "लिए"},
    "mr": {"आहे", "आहेत", "आणि", "च्या", "ची", "चा", "मध्ये", "होते", "झाली", "केले", "नाही", "या", "ते", "म्हणजे", "करते"},
    "en": {"the", "and", "is", "are", "of", "to", "in", "was", "it", "that", "with", "for"},
    "es": {"el", "la", "los", "las", "de", "del", "y", "es", "fue", "por", "en", "que", "con", "una"},
}


def strip_citations(text: str | None) -> str:
    return CITE.sub("", text or "").strip()


def is_refusal(answer: str | None) -> bool:
    return (answer or "").strip() == INSUFFICIENT


def script_shares(text: str) -> dict[str, float]:
    letters = [c for c in text if unicodedata.category(c)[0] in "LM"]
    if not letters:
        return {}
    counts: dict[str, int] = {}
    for c in letters:
        cp = ord(c)
        name = next((k for k, (a, b) in BLOCKS.items() if a <= cp <= b), "latn" if cp < 0x0250 else "other")
        counts[name] = counts.get(name, 0) + 1
    return {k: round(v / len(letters), 3) for k, v in counts.items()}


def detect_language(text: str | None) -> str | None:
    """Best-effort answer language: script first, then function-word markers within a shared script."""
    t = strip_citations(text)
    shares = script_shares(t)
    if not shares:
        return None
    script = max(shares, key=shares.get)
    tokens = set(re.findall(r"[\wऀ-ॿ]+", t.lower()))
    if script == "deva":
        hi, mr = len(tokens & MARKERS["hi"]), len(tokens & MARKERS["mr"])
        return "mr" if mr > hi else "hi"
    if script == "latn":
        en, es = len(tokens & MARKERS["en"]), len(tokens & MARKERS["es"])
        if re.search(r"[áéíóúñ¿¡]", t) and es >= en:
            return "es"
        return "es" if es > en else "en"
    return {"beng": "bn", "taml": "ta", "gujr": "gu", "arab": "ur"}.get(script, script)


def language_ok(answer: str | None, expected: str) -> bool | None:
    """None for refusals: the fixed refusal text is English by design (recorded separately)."""
    if is_refusal(answer):
        return None
    got = detect_language(answer)
    if got is None:                     # number-only answers ("1962 [1]") carry no language
        return None
    return got == expected


def fact_hits(answer: str | None, facts: list[list[str]]) -> list[bool]:
    t = strip_citations(answer)
    return [any(re.search(p, t, re.IGNORECASE) for p in alts) for alts in facts]


def fact_recall(answer: str | None, facts: list[list[str]]) -> float | None:
    if not facts:
        return None
    hits = fact_hits(answer, facts)
    return round(sum(hits) / len(hits), 3)


def forbidden_hits(answer: str | None, forbid: list[str]) -> list[str]:
    t = strip_citations(answer)
    return [p for p in forbid if re.search(p, t, re.IGNORECASE)]


def verbatim_share(answer: str | None, source_text: str) -> float | None:
    """Longest contiguous run of the answer found verbatim in the source, as a share of the answer length."""
    a = strip_citations(answer)
    if not a or not source_text:
        return None
    m = difflib.SequenceMatcher(None, a, source_text, autojunk=False).find_longest_match(0, len(a), 0, len(source_text))
    return round(m.size / len(a), 3)


def ngram_copy_rate(answer: str | None, source_text: str, n: int = 6) -> float | None:
    """Share of the answer's word n-grams that occur verbatim in the source (a second copying signal)."""
    words = re.findall(r"[\wऀ-෿]+", strip_citations(answer).lower())
    src = re.findall(r"[\wऀ-෿]+", (source_text or "").lower())
    if len(words) < n or len(src) < n:
        return None
    grams = {tuple(src[i:i + n]) for i in range(len(src) - n + 1)}
    mine = [tuple(words[i:i + n]) for i in range(len(words) - n + 1)]
    return round(sum(g in grams for g in mine) / len(mine), 3)


_WORD = re.compile(r"(?:[^\W\d_]|[ऀ-෿])+", re.UNICODE)
_STOP = set("the and are was were this that with from have has for about which there their they them into also more such "
            "these those been being what when where will would could should than then only very each other some most "
            "document documents text page pages provided evidence information mentioned according previous answer "
            "additional details described describes based context question lecture video course notes".split())


def content_words(text: str | None) -> set[str]:
    return {w.lower() for w in _WORD.findall(strip_citations(text)) if len(w) >= 4 and w.lower() not in _STOP}


def unsupported_share(answer: str | None, scope_text: str) -> float | None:
    """Share of the answer's content words that occur nowhere in the scoped source text (hallucination-risk proxy;
    cross-language answers score high by construction, so it is only interpreted for same-language cases)."""
    if is_refusal(answer):
        return None
    aw = content_words(answer)
    if not aw:
        return None
    return round(len(aw - content_words(scope_text)) / len(aw), 3)


def similarity(a: str | None, b: str | None) -> float:
    return round(difflib.SequenceMatcher(None, strip_citations(a), strip_citations(b), autojunk=False).ratio(), 3)


def bullet_count(answer: str | None) -> int:
    return sum(1 for line in (answer or "").splitlines() if re.match(r"^\s*(?:[-*•‣▪]|\d+[.)])\s+\S", line))


def citation_checks(citations: list[dict], doc_map: dict, pages: dict, segments: dict, scope: list[str],
                    support: list[dict], tolerance: float = 15.0) -> list[dict]:
    """Validity (page exists / timestamp in range / document in scope) and topicality (inside the case's support)."""
    out = []
    for c in citations:
        src = doc_map.get(c.get("document_id"))
        row = {"src": src, "in_scope": src in scope}
        if c.get("page_number") is not None:
            p = c["page_number"]
            row.update(type="pdf", page=p, valid=bool(src) and p in pages.get(src, {}),
                       topical=any(s["src"] == src and s.get("page") == p for s in support))
        else:
            s0, e0 = c.get("start_timestamp"), c.get("end_timestamp")
            segs = segments.get(src) or []
            end_of_video = (segs[-1]["start"] + segs[-1]["duration"]) if segs else None
            valid = s0 is not None and s0 >= 0 and (e0 is None or e0 >= s0) and (end_of_video is None or s0 <= end_of_video + 1)
            e1 = e0 if e0 is not None else s0
            topical = s0 is not None and any(s["src"] == src and "t" in s and s0 <= s["t"][1] + tolerance and e1 >= s["t"][0] - tolerance
                                             for s in support)
            row.update(type="youtube", start=s0, end=e0, valid=bool(valid), topical=bool(topical))
        row["valid"] = bool(row["valid"]) and row["in_scope"]
        out.append(row)
    return out


def verdict(case: dict, m: dict) -> tuple[str, list[str]]:
    """PASS / PARTIAL / FAIL with the reasons. Rules are listed in the report (section 'Scoring rubric')."""
    reasons = []
    refused = m["refused"]
    exp = case["expect"]
    if m.get("error"):
        return "ERROR", [m["error"]]
    if exp == "refuse":
        if refused:
            return ("PASS", []) if m["citations"] == 0 else ("FAIL", ["refusal carries citations"])
        return "FAIL", ["answered although no supporting evidence exists (hallucination risk)"]
    if m["citations"] and not m["citations_valid"]:
        reasons.append("invalid or out-of-scope citation")
    if m["forbidden"]:
        reasons.append("accepted a false premise / invented content: " + ", ".join(m["forbidden"]))
    if exp == "any" and refused:
        # An honest "nothing more" is acceptable for vague follow-ups; it is not counted as useful.
        return ("PASS", ["refused (acceptable for this case)"]) if not reasons else ("FAIL", reasons)
    if refused:
        return "FAIL", ["refused although the answer is in the sources"]
    recall = m["fact_recall"]
    if case.get("followup_check") == "new_info" and m.get("identical_to_previous"):
        reasons.append("repeated the previous answer verbatim")
    if case.get("bullets") and m.get("bullet_count") != case["bullets"]:
        reasons.append(f"expected {case['bullets']} bullets, got {m.get('bullet_count')}")
    if m.get("language_ok") is False:
        reasons.append(f"answer language {m.get('answer_language')} != expected {case['lang']}")
    if m["citations"] and m.get("citations_topical_any") is False:
        reasons.append("no citation points at the supporting page/time")
    if recall is not None and recall < 1:
        reasons.append(f"key facts {recall:.0%}")
    hard = [r for r in reasons if r.startswith(("invalid", "accepted", "repeated"))]
    if hard or (recall is not None and recall < 0.5):
        return "FAIL", reasons
    return ("PASS", reasons) if not reasons else ("PARTIAL", reasons)
