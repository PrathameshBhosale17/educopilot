"""Task 7 (browser E2E stabilisation): declines that name no "evidence" word kept their citations.

Found live in Task 6 (2026-11-19): the Hindi answer "कॉपी कंस्ट्रक्टर के बारे में कोई जानकारी नहीं मिली"
("no information was found about the copy constructor") arrived with 7 citations, because every decline
pattern needed a word such as "context"/"documents"/"संदर्भ". The English equivalent "No information was
found about X" was missed the same way. Such answers must be replaced by the standard insufficient-context
answer without citations; grounded answers, including Hindi lecture sentences that merely contain
"कोई जानकारी नहीं" as subject matter, must keep theirs.
"""
import pytest

from app.api.canonical_query import _declines
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from tests._p8_support import A, FakeChat, answer_json, auth, ndjson, p8_app, query_body
import app.api.ingest_v1 as ingest_v1
from tests.test_ingest_v1 import FakeEmbed, Source, ingest_settings, make_pdf, submit

NO_EVIDENCE_WORD_DECLINES = [
    # English
    "No information was found about the copy constructor [1].",
    "No relevant information is available about photosynthesis [C1].",
    "No details were provided regarding the exam date.",
    "No specific explanation could be found for this question [C1] [C2].",
    "No mention was found of Napoleon [C1].",
    # Hindi (Devanagari)
    "कॉपी कंस्ट्रक्टर के बारे में कोई जानकारी नहीं मिली [1] [2] [3] [4] [5] [6] [7]",   # the live Task 6 answer
    "इस बारे में कोई जानकारी नहीं है [1]",
    "प्रकाश संश्लेषण पर कोई भी जानकारी नहीं मिली। [C1]",
    "इसके बारे में कुछ भी जानकारी नहीं दी गई है [1]",
    "इस विषय की कोई जानकारी उपलब्ध नहीं है [1]",
]

GROUNDED_KEEP_CITATIONS = [
    # English: "no ..." as subject matter, not a decline
    "No information is lost when a relation is decomposed losslessly [C1].",
    "No data is written to disk until the transaction commits [C1].",
    "No details of the implementation are exposed to the caller, which is encapsulation [C1].",
    "A copy constructor copies one object into another object [1].",
    # Hindi grounded answers seen live / typical lecture phrasing
    "कॉपी कंस्ट्रक्टर का सिंपल काम होता है कि एक ऑब्जेक्ट को कॉपी करके दूसरे ऑब्जेक्ट में डाल देना [1]",
    "कॉपी कंस्ट्रक्टर एक प्रकार का कंस्ट्रक्टर है जिसका उपयोग एक ऑब्जेक्ट को कॉपी करके दूसरे ऑब्जेक्ट में डालने के लिए किया जाता है। [1] [2]",
    "एक प्रोसेस को दूसरे प्रोसेस की कोई जानकारी नहीं होती, इसलिए IPC की ज़रूरत होती है [1]",
    "डेडलॉक में किसी भी प्रोसेस को रिसोर्स नहीं मिलता क्योंकि सब एक दूसरे का इंतज़ार करते हैं [1]",
    "एब्स्ट्रैक्शन में यूज़र को इम्प्लीमेंटेशन की जानकारी नहीं दी जाती, सिर्फ ज़रूरी चीज़ें दिखाई जाती हैं [1]",
]


@pytest.mark.parametrize("answer", NO_EVIDENCE_WORD_DECLINES)
def test_declines_without_an_evidence_word_are_detected(answer):
    assert _declines(answer)


@pytest.mark.parametrize("answer", GROUNDED_KEEP_CITATIONS)
def test_grounded_answers_are_still_not_declines(answer):
    assert not _declines(answer)


def test_a_gap_mentioned_after_a_grounded_first_sentence_is_not_a_decline():
    assert not _declines("A copy constructor copies an object [1]. No information was found about move constructors.")
    assert not _declines("कॉपी कंस्ट्रक्टर एक ऑब्जेक्ट को कॉपी करता है [1]। मूव कंस्ट्रक्टर के बारे में कोई जानकारी नहीं मिली।")


@pytest.fixture
def make_app(tmp_path, monkeypatch):
    s = ingest_settings(tmp_path)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    monkeypatch.setattr(ingest_v1, "embed", FakeEmbed())

    def build(raw):
        return p8_app(tmp_path, FakeChat(raw))
    return build


def _ingest(client, app):
    source = Source()
    app.state.ingest_transport = source.transport()
    source.files["doc.pdf"] = make_pdf(["Atlas fact on page one"])
    assert submit(client, source, "doc.pdf").status_code == 200


# The decline ECHOES the cited chunk's words (as the live Hindi answer echoed "कॉपी कंस्ट्रक्टर"), so the
# word-support check passes and only decline detection can withhold it.
ECHOING_DECLINE = "No information was found about the Atlas fact on page one [C1]."


@pytest.mark.parametrize("answer", [ECHOING_DECLINE])
def test_live_decline_loses_its_citations(make_app, answer):
    with make_app(answer_json(answer, ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Atlas?"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT
        assert body["source_attributions"] == [] and body["retrieval_metadata"]["grounded"] is False


def test_echoing_decline_loses_its_citations_when_streamed(make_app):
    with make_app(answer_json(ECHOING_DECLINE, ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        events = ndjson(client.post("/api/v1/query/stream", json=query_body("Atlas?"), headers=auth(A)))
        done = events[-1]
        assert done["type"] == "done" and done["answer"] == INSUFFICIENT_CONTEXT
        assert done["source_attributions"] == []


def test_grounded_answer_still_keeps_its_citation(make_app):
    with make_app(answer_json("The Atlas fact is on page one [C1].", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Atlas"), headers=auth(A)).json()
        assert body["answer"].startswith("The Atlas fact")
        assert [c["page_number"] for c in body["source_attributions"]] == [1]


# ----------------------------------------------------------------- Task 7, found live in the browser run
# "भारत की राजधानी क्या है?" (unrelated to the workspace) was answered with the bare word "नहीं" ("no") and
# 7 citations: a bare Hindi non-answer. One word that occurs everywhere in Hindi captions passes the support
# check, and only English bare non-answers were recognised.
BARE_HINDI_NON_ANSWERS = [
    "नहीं [1] [2] [3] [4] [5] [6] [7]",
    "नहीं।",
    "पता नहीं [C1]",
    "मुझे नहीं पता।",
    "मालूम नहीं",
    "जानकारी नहीं है [1]",
    "कोई जानकारी उपलब्ध नहीं है।",
    "उत्तर नहीं मिला [1]",
    # second live variant (final browser run): "it has not been stated" with 8 citations
    "नहीं बताया गया है [1] [2] [3] [4] [5] [6] [7] [8]",
    "इसका उल्लेख नहीं है [1]",
    "इसके बारे में कुछ नहीं बताया गया [C1]",
    "इस बारे में कुछ नहीं कहा गया है।",
    "जिक्र नहीं किया गया है [1]",
]
HINDI_ANSWERS_STARTING_WITH_NO = [
    "नहीं, जावा में क्लास के ज़रिए मल्टीपल इनहेरिटेंस सपोर्ट नहीं होता [1]",
    "नहीं। कॉपी कंस्ट्रक्टर एक ऑब्जेक्ट को कॉपी करके दूसरा ऑब्जेक्ट बनाता है [1]",
    "नहीं होता डेडलॉक जब सर्कुलर वेट की कंडीशन टूट जाती है [1]",
    "नहीं, deadlock तब नहीं होता [1]",
    "स्टैटिक मेथड में this नहीं होता [1]",
]


@pytest.mark.parametrize("answer", BARE_HINDI_NON_ANSWERS)
def test_bare_hindi_non_answers_are_declines(answer):
    assert _declines(answer)


@pytest.mark.parametrize("answer", HINDI_ANSWERS_STARTING_WITH_NO)
def test_hindi_answers_that_start_with_no_but_explain_are_kept(answer):
    assert not _declines(answer)


def test_english_bare_no_is_unchanged():
    # An English one-word "No" has never been treated as a decline; this change is Hindi-only.
    assert not _declines("No [1]")


# ----------------------------------------------------------------- Task 7, found live in the final browser run
# The model's "answer" to "कॉपी कंस्ट्रक्टर क्या है?" was the question itself, with 7 citations (some to
# unrelated parts of the lecture). Every word of an echoed question occurs in the evidence, so the support
# check passed. An answer that only repeats the question is a non-answer.
from app.api.canonical_query import _echoes_question  # noqa: E402


@pytest.mark.parametrize("question, answer", [
    ("कॉपी कंस्ट्रक्टर क्या है?", "कॉपी कंस्ट्रक्टर क्या है? [1] [2] [3] [4] [5] [6] [7]"),
    ("कॉपी कंस्ट्रक्टर क्या है?", "कॉपी कंस्ट्रक्टर क्या है [C1]"),
    ("What is a copy constructor?", "What is a copy constructor? [1]"),
    ("What is a copy constructor?", "  what is a COPY constructor  [1] [2]"),
])
def test_an_echoed_question_is_detected(question, answer):
    assert _echoes_question(answer, question)


@pytest.mark.parametrize("question, answer", [
    ("What is a copy constructor?", "What is a copy constructor? It copies one object into another [1]."),
    ("कॉपी कंस्ट्रक्टर क्या है?", "कॉपी कंस्ट्रक्टर एक ऑब्जेक्ट को कॉपी करके दूसरा ऑब्जेक्ट बनाता है [1]"),
    ("Is Java compiled?", "Yes [1]"),
    ("What is a copy constructor?", ""),
])
def test_real_answers_are_not_echoes(question, answer):
    assert not _echoes_question(answer, question)


ECHO_Q = "Atlas fact on page one?"


def test_echoed_question_loses_its_citations(make_app):
    with make_app(answer_json(ECHO_Q + " [C1]", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body(ECHO_Q), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT
        assert body["source_attributions"] == [] and body["retrieval_metadata"]["grounded"] is False


def test_echoed_question_loses_its_citations_when_streamed(make_app):
    with make_app(answer_json(ECHO_Q + " [C1]", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        events = ndjson(client.post("/api/v1/query/stream", json=query_body(ECHO_Q), headers=auth(A)))
        done = events[-1]
        assert done["type"] == "done" and done["answer"] == INSUFFICIENT_CONTEXT
        assert done["source_attributions"] == []


def test_answer_that_restates_then_answers_keeps_its_citation(make_app):
    with make_app(answer_json(ECHO_Q + " The Atlas fact is on page one [C1].", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body(ECHO_Q), headers=auth(A)).json()
        assert body["answer"].startswith(ECHO_Q) and [c["page_number"] for c in body["source_attributions"]] == [1]
