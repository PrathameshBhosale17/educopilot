"""Audit fix (2026-10-29): an answer that says the evidence does not answer the question must not carry
citations. Found live: llama3 answered off-topic questions with "The provided context does not mention
..." and cited [C1]; Team 4C then showed a citation for a non-answer.

The answer is replaced by the standard insufficient-context answer (non-streaming and streaming).
Grounded answers, including ones that mention a gap after the first sentence, keep their citations.
"""
import pytest

from app.api.canonical_query import _declines
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from tests._p8_support import A, FakeChat, answer_json, auth, ndjson, p8_app, query_body
import app.api.ingest_v1 as ingest_v1
from tests.test_ingest_v1 import FakeEmbed, Source, ingest_settings, make_pdf, submit

DECLINES = [
    "The provided context does not mention the capital of France.",
    "I cannot find any information about that in the documents [C1].",
    "The documents don't contain information about photosynthesis.",
    "There is no information about Napoleon in the provided evidence [C1].",
    "This is not mentioned in the provided context.",
    "Unfortunately, the evidence does not explicitly state who won [C1].",
    "The provided text does not mention a chief engineer.",
]
GROUNDED = [
    "Belady's anomaly is when adding frames increases page faults [C1].",
    "A thread is a lightweight process with its own stack [C1]. The context does not mention fibers.",
    "If the OS cannot find a free frame, it uses page replacement [C1].",
    "The text section of a process does not include the heap [C1].",
    "A pure virtual function has no definition in the base class [C1].",
    "The information stored in the PCB does not include the user password [C1].",
]


@pytest.mark.parametrize("answer", DECLINES)
def test_declining_answers_are_detected(answer):
    assert _declines(answer)


@pytest.mark.parametrize("answer", GROUNDED)
def test_grounded_answers_are_not_flagged(answer):
    assert not _declines(answer)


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


def test_declining_answer_loses_its_citations(make_app):
    with make_app(answer_json(DECLINES[0] + " [C1]", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("What is the capital of France?"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT
        assert body["source_attributions"] == [] and body["retrieval_metadata"]["grounded"] is False


def test_declining_answer_loses_its_citations_when_streamed(make_app):
    with make_app(answer_json(DECLINES[0], ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        events = ndjson(client.post("/api/v1/query/stream", json=query_body("Capital of France?"), headers=auth(A)))
        done = events[-1]
        assert done["type"] == "done" and done["answer"] == INSUFFICIENT_CONTEXT
        assert done["source_attributions"] == []


def test_grounded_answer_keeps_its_citation(make_app):
    with make_app(answer_json("The Atlas fact is on page one [C1].", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Atlas"), headers=auth(A)).json()
        assert body["answer"].startswith("The Atlas fact")
        assert [c["page_number"] for c in body["source_attributions"]] == [1]


# ----------------------------------------------------------------- round 2 (live findings, 2026-10-29 14:15)
@pytest.mark.parametrize("answer", ["Not mentioned", "Not mentioned.", "Not mentioned [1]", "Unknown", "No information found.", "N/A"])
def test_bare_non_answers_are_detected(answer):
    assert _declines(answer)


def test_bare_decline_with_citations_is_withheld(make_app):
    with make_app(answer_json("Not mentioned", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Who won the 2018 World Cup?"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []


def test_answer_unsupported_by_its_cited_chunk_is_withheld(make_app):
    # general-knowledge answer, cited chunk says something else entirely (seen live: C++ answer citing a DBMS page)
    raw = answer_json("A copy constructor initializes an object by copying another object of the same class [C1].", ["C1"])
    with make_app(raw) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("What is a copy constructor?"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []


def test_paraphrased_answer_is_still_supported(make_app):
    raw = answer_json("Page one states the Atlas fact [C1].", ["C1"])
    with make_app(raw) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Atlas"), headers=auth(A)).json()
        assert [c["page_number"] for c in body["source_attributions"]] == [1]


def test_stream_releases_only_the_verified_answer(make_app):
    raw = answer_json("A copy constructor initializes an object by copying another object of the same class [C1].", ["C1"])
    with make_app(raw) as (client, app, vectors, collection):
        app.state.generator.chat.pieces = [raw[i:i + 7] for i in range(0, len(raw), 7)]   # token-like deltas
        _ingest(client, app)
        events = ndjson(client.post("/api/v1/query/stream", json=query_body("Copy constructor?"), headers=auth(A)))
        streamed = "".join(e["text"] for e in events if e["type"] == "delta")
        assert events[-1]["type"] == "done" and events[-1]["answer"] == INSUFFICIENT_CONTEXT
        assert "copy constructor" not in streamed.lower() and streamed == INSUFFICIENT_CONTEXT


def test_pieces_are_lossless():
    from app.api.canonical_query import _pieces
    text = "Write-ahead logging: all log records  pertaining to data [C1].\nNext line."
    assert "".join(_pieces(text)) == text and all(len(p) < 80 for p in _pieces(text))


def test_stream_of_a_supported_answer_still_streams_it(make_app):
    raw = answer_json("The Atlas fact is on page one [C1].", ["C1"])
    with make_app(raw) as (client, app, vectors, collection):
        app.state.generator.chat.pieces = [raw[i:i + 5] for i in range(0, len(raw), 5)]
        _ingest(client, app)
        events = ndjson(client.post("/api/v1/query/stream", json=query_body("Atlas"), headers=auth(A)))
        deltas = [e for e in events if e["type"] == "delta"]
        assert deltas and "".join(e["text"] for e in deltas) == events[-1]["answer"] == "The Atlas fact is on page one [1]."
        assert [c["page_number"] for c in events[-1]["source_attributions"]] == [1]


# ----------------------------------------------------------------- round 3 (live findings, 2026-10-29 14:45)
from types import SimpleNamespace  # noqa: E402

from app.api.canonical_query import _content_words, _skeleton, _support  # noqa: E402


def test_no_x_is_mentioned_declines():
    assert _declines("No algorithm is mentioned in the provided evidence for deadlock avoidance. [1] [2]")


def test_devanagari_words_are_tokenized_whole():
    assert _content_words("कॉपी कंस्ट्रक्टर सी प्लस प्लस") == {"कॉपी", "कंस्ट्रक्टर", "प्लस"}


@pytest.mark.parametrize("latin, devanagari", [("time", "टाइम"), ("quantum", "क्वांटम"), ("banker's", "बैंकर्स"),
                                               ("algorithm", "एल्गोरिदम"), ("constructor", "कंस्ट्रक्टर")])
def test_transliterated_terms_share_a_skeleton(latin, devanagari):
    from app.api.canonical_query import _near
    assert _near(_skeleton(latin.split("'")[0]), _skeleton(devanagari))


def chunks(*texts):
    return [SimpleNamespace(text=t) for t in texts]


def test_short_answer_must_occur_in_its_evidence():
    # live: "Peterson's Algorithm" citing unrelated C++ pages; "Banker's Algorithm" citing a DBMS lecture
    assert _support("Peterson's Algorithm [1]", chunks("Sorting algorithm examples in C++")) == 0.0
    assert _support("Banker's Algorithm", chunks("ट्रांजैक्शन लॉकिंग डेडलॉक डेटाबेस")) == 0.0
    assert _support("Banker's Algorithm", chunks("बैंक अकाउंट से पैसे ट्रांसफर एल्गोरिदम")) == 0.0   # "bank" is not "banker"
    assert _support("Banker's Algorithm", chunks("पढ़ते हैं जिसे बोलते हैं बैंकर्स एल्गोरिदम।")) == 1.0
    assert _support("Time Quantum [1]", chunks("इज़ अ कांसेप्ट ऑफ टाइम क्वांटम कि आपको")) == 1.0


def test_short_unsupported_answer_is_withheld_end_to_end(make_app):
    with make_app(answer_json("Peterson's Algorithm", ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Deadlock avoidance algorithm?"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []


# ----------------------------------------------------------------- DF-02a / DF-02b (2026-11-18)
# DF-02a: natural refusals ("the documents only cover X, not Y", "isn't covered in your materials", ...) were
# missed by the decline detector, so their citations reached Team 4C. DF-02b: such a decline restates the
# evidence's topic words, so it also passed the support check. Partial answers that note a gap after real
# content are grounded and must keep their citations.
from app.api.canonical_query import MIN_SUPPORT  # noqa: E402

AUDIT_DECLINES = [
    "I don't know based on the given material.",
    "The documents only cover process scheduling, not deadlocks.",
    "Sorry, this topic isn't covered in your materials.",
    "There isn't any information about Napoleon here.",
    "The answer is not in the documents.",
    "Based on the provided context, deadlock is not discussed.",
    "The transcript is about Java; it says nothing about Python.",
    "Unfortunately I could not locate this in the lecture.",
    "The context does not mention fibers.",
    "No relevant information was found in the uploaded files.",
    "The lecture doesn't talk about that.",
    "I'm sorry. The provided documents do not cover deadlock prevention. Please consult your textbook.",
]
ORDINARY_ANSWERS = [
    "Deadlock is when processes wait forever [C1]. However, the context does not explain banker's algorithm.",
    "A context switch saves the registers of the running process [C1].",
    "During a context switch the kernel does not save the heap, only the CPU state [C1].",
    "In the context of paging, the TLB is not described as part of main memory [C1].",
    "We cannot determine the optimal replacement without knowing future references [C1].",
    "The process is not in the ready queue while it waits for I/O [C1].",
    "If you have four processes, FCFS runs them in arrival order [C1]. The context does not mention RR.",
    "Round robin uses a time quantum of 3.5 ms in the example [C1].",
    "Unfortunately, starvation can occur with priority scheduling [C1].",
    "Sorry for the confusion: a semaphore is an integer variable [C1].",
    "There is no preemption in FCFS scheduling [C1].",
    "The scheduler does not have enough information about burst times, so SJF is approximated [C1].",
    "Videos are stored as frames [C1].",
    "Please note that the heap grows upward [C1].",
    "You can check the semaphore value before entering the critical section [C1].",
    "Files do not contain their own names; the directory does [C1].",
    "Lecture notes are summarized in the slides [C1].",
]
SCHEDULING_EVIDENCE = ("Process scheduling: the CPU scheduler selects among processes in the ready queue. "
                       "Round robin uses a time quantum. Deadlocks occur when processes wait on each other.")


@pytest.mark.parametrize("answer", AUDIT_DECLINES)
def test_audit_decline_phrasings_are_detected(answer):
    assert _declines(answer)


@pytest.mark.parametrize("answer", ORDINARY_ANSWERS)
def test_ordinary_answers_are_not_declines(answer):
    assert not _declines(answer)


@pytest.mark.parametrize("answer", [
    "The documents only cover process scheduling, not deadlock prevention.",
    "Sorry, the scheduling material does not cover the banker's algorithm for processes.",
    "I'm sorry. The scheduling notes don't go into deadlock prevention for processes.",
    "Good question! The documents only discuss the ready queue and processes, not deadlocks.",
])
def test_decline_only_answers_get_zero_support_even_when_they_echo_the_evidence(answer):
    # every one of these repeats evidence words (scheduling, processes, deadlock, ready queue)
    assert _support(answer, chunks(SCHEDULING_EVIDENCE)) == 0.0


@pytest.mark.parametrize("answer", [
    "The CPU scheduler selects among processes in the ready queue [C1].",
    "Round robin uses a time quantum to schedule processes in the ready queue [C1].",
    "Deadlocks occur when processes wait on each other [C1].",
    "Round robin uses a time quantum for processes in the ready queue [C1]. The context does not mention multilevel queues.",
])
def test_ordinary_grounded_answers_still_pass_the_support_check(answer):
    assert _support(answer, chunks(SCHEDULING_EVIDENCE)) >= MIN_SUPPORT


def test_a_partial_answer_is_scored_on_its_content_not_its_gap():
    content = "Round robin uses a time quantum for processes in the ready queue [C1]."
    partial = content + " The context does not mention multilevel feedback queues or aging policies."
    assert not _declines(partial)
    assert _support(partial, chunks(SCHEDULING_EVIDENCE)) == _support(content, chunks(SCHEDULING_EVIDENCE))


@pytest.mark.parametrize("answer", [
    "I'm sorry. The provided documents do not cover deadlock prevention.",
    "Sorry. The lecture doesn't talk about that.",
    "Good question! Unfortunately, the materials don't discuss Python decorators.",
    "That's a good question. The provided context does not mention the capital of France.",
    "My apologies. There isn't any information about Napoleon in the documents [C1].",
])
def test_filler_openings_do_not_hide_a_decline(answer):
    assert _declines(answer)


@pytest.mark.parametrize("answer", ["Sorry.", "Good question!", "I'm sorry. Let me know if you have other questions."])
def test_an_answer_of_only_filler_is_a_decline(answer):
    assert _declines(answer)


def test_grounded_partial_answer_keeps_its_citation_end_to_end(make_app):
    raw = answer_json("The Atlas fact is on page one [C1]. The context does not mention a second Atlas fact.", ["C1"])
    with make_app(raw) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Atlas"), headers=auth(A)).json()
        assert body["answer"].startswith("The Atlas fact is on page one [1].")
        assert [c["page_number"] for c in body["source_attributions"]] == [1]
        assert body["retrieval_metadata"]["grounded"] is True


@pytest.mark.parametrize("answer", [
    "The documents only cover the Atlas fact on page one, not the second page [C1].",
    "Sorry. The provided documents do not cover the Atlas fact in detail [C1].",
])
def test_echoing_decline_loses_its_citations_end_to_end(make_app, answer):
    with make_app(answer_json(answer, ["C1"])) as (client, app, vectors, collection):
        _ingest(client, app)
        body = client.post("/api/v1/query", json=query_body("Atlas second page"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT
        assert body["source_attributions"] == [] and body["retrieval_metadata"]["grounded"] is False


def test_echoing_decline_loses_its_citations_when_streamed(make_app):
    raw = answer_json("Good question! The documents only cover the Atlas fact, not the second page [C1].", ["C1"])
    with make_app(raw) as (client, app, vectors, collection):
        _ingest(client, app)
        events = ndjson(client.post("/api/v1/query/stream", json=query_body("Atlas second page"), headers=auth(A)))
        done = events[-1]
        assert done["type"] == "done" and done["answer"] == INSUFFICIENT_CONTEXT
        assert done["source_attributions"] == []
        assert "".join(e["text"] for e in events if e["type"] == "delta") == INSUFFICIENT_CONTEXT
