"""Found live 2026-12-11: with "Using all workspace materials", a 992-passage PDF filled all five evidence places
for "What are ACID properties?", so the 55-passage Lecture 12 video on exactly that topic was never shown to the
model and the answer cited only the PDF.

1. The best passage (above the score threshold) of up to two further materials is added to the evidence.
2. A single citation whose passage never mentions the question's subject is removed and the others renumbered,
   so an added passage can never produce an unrelated timestamp.
3. If the model still cites only one material, a top passage of another material that names every subject word
   and backs up the answer's wording is cited too.
Synthetic: real app, in-memory Qdrant, fake embedder/model.
"""
import json
import uuid

from app.api.canonical_query import (_cite_other_materials, _drop_citations, _subject_terms, _subject_words,
                                     _unsupporting_citations,
                                     _unrelated_citations)
from app.models.schemas import RetrievalResult
from app.services.hybrid_retriever import OTHER_SOURCES, _other_sources
from app.services.llm_generator import SYSTEM
from tests._p8_support import A, FakeChat, answer_json, auth, p8_app, pdf_chunk, video_chunk


def hit(doc, index=0, text="text", score=0.9):
    return RetrievalResult(f"{doc}:{index}", doc, text, score, {"index": index})


def chunk(text):
    return RetrievalResult("c", "d", text, 0.9, {"title": "Lecture 12 ACID Properties"})


class RecordingChat(FakeChat):
    def __init__(self, raw):
        super().__init__(raw)
        self.evidence = []

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        last = messages[-1]["content"]
        self.evidence = [item["text"] for item in json.loads(last[last.index("["):last.rindex("]") + 1])]
        return await super().generate(query, history, messages=messages, timeout=timeout,
                                      response_format=response_format)


def ask(client, query):
    response = client.post("/api/v1/query", json={"query": query, "session_id": str(uuid.uuid4()),
                                                  "retrieval_config": None}, headers=auth(A))
    assert response.status_code == 200, response.text
    return response.json()


def test_best_passage_of_each_missing_material_is_added():
    selected = [hit("pdf", i) for i in range(5)]
    candidates = selected + [hit("pdf", 9), hit("video", 3), hit("video", 4), hit("yt", 1), hit("mp4b", 2)]
    extra = _other_sources(candidates, selected)
    assert [h.chunk_id for h in extra] == ["video:3", "yt:1"] and OTHER_SOURCES == 2
    assert _other_sources(selected, selected) == []                 # only one material: nothing changes
    assert _other_sources(candidates, []) == []                     # nothing found: nothing is added


def test_video_passage_reaches_the_model_when_the_pdf_fills_the_top_places(tmp_path):
    pdf = [pdf_chunk(A, "notes", i, f"ACID properties of a transaction, part {i}: atomicity consistency isolation "
                                    f"durability in the DBMS notes chapter {i}.", 100 + i) for i in range(8)]
    lecture = video_chunk(A, "lecture", 0, "Today we discuss ACID properties: atomicity means all or nothing.",
                          700.0, 760.0)
    chat = RecordingChat(answer_json("ACID stands for atomicity, consistency, isolation and durability [C1].", ["C1"]))
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, pdf + [lecture])
        ask(client, "What are ACID properties?")
    assert lecture.text in chat.evidence


def test_citation_without_the_subject_is_removed_and_the_rest_renumbered(tmp_path):
    notes = pdf_chunk(A, "notes", 0, "Normalization organizes attributes to reduce redundancy in tables.", 52)
    other = video_chunk(A, "lecture", 0, "Today we will look at the reasons for redundancy in tables.", 60.0, 120.0)
    raw = answer_json("Normalization organizes attributes to reduce redundancy [C1] [C2].", ["C1", "C2"])
    with p8_app(tmp_path, FakeChat(raw)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [notes, other])
        body = ask(client, "What is normalization?")
    assert [a["document_id"] for a in body["source_attributions"]] == ["notes"]
    assert "[1]" in body["answer"] and "[2]" not in body["answer"]


def test_related_citations_from_both_materials_are_kept(tmp_path):
    notes = pdf_chunk(A, "notes", 0, "ACID properties: atomicity, consistency, isolation and durability.", 109)
    lecture = video_chunk(A, "lecture", 0, "So these are the ACID properties, first atomicity.", 700.0, 760.0)
    raw = answer_json("ACID properties are atomicity, consistency, isolation and durability [C1] [C2].", ["C1", "C2"])
    with p8_app(tmp_path, FakeChat(raw)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [notes, lecture])
        body = ask(client, "What are ACID properties?")
    assert sorted(a["document_id"] for a in body["source_attributions"]) == ["lecture", "notes"]


def test_unrelated_citation_rules():
    acid, other = chunk("The ACID properties of a transaction."), chunk("Next we draw the ER diagram.")
    assert _unrelated_citations("whats ACID properties ??\\", [acid, other]) == {2}
    assert _unrelated_citations("What is atomacity?", [chunk("Atomicity means all or nothing."), other]) == {2}
    assert _unrelated_citations("What is ACID?", [acid]) == set()               # a single citation is never removed
    assert _unrelated_citations("What is ACID?", [other, other]) == set()       # all unrelated: off-topic check's case
    assert _unrelated_citations("Explain this simply", [acid, other]) == set()  # follow-ups are not checked
    assert _unrelated_citations("ACID क्या है?", [acid, other]) == set()          # other scripts are not checked
    # the title alone does not make a passage related
    assert _unrelated_citations("What is ACID?", [acid, chunk("Let us start the lecture.")]) == {2}


def test_drop_citations_renumbers_markers():
    text, kept = _drop_citations("A [1] [2]. B [3]. C [2].", ["x", "y", "z"], {2})
    assert text == "A [1]. B [2]. C." and kept == ["x", "z"]


def test_prompt_asks_to_cite_each_source():
    assert "cite each of those sources" in SYSTEM


LONG_ANSWER = ("ACID properties are the four key characteristics that define the reliability and consistency of a "
               "transaction in a Database Management System. They ensure that each transaction acts as a single unit, "
               "produces consistent results, works in isolation, and its updates are durably stored. [1]")
ACID_ANSWER = "ACID properties are atomicity, consistency, isolation and durability of a transaction. [1]"


def doc_hit(doc, index, text):
    return RetrievalResult(f"{doc}:{index}", doc, text, 0.9, {"index": index})


def test_other_material_that_covers_the_question_is_cited_too():
    pdf = doc_hit("notes", 0, "ACID properties: atomicity, consistency, isolation, durability of a transaction.")
    lecture = doc_hit("lecture", 3, "Now the ACID properties of a transaction: atomicity, consistency, isolation, "
                                    "durability. First atomicity.")
    answer, cited = _cite_other_materials("whats ACID properties ??\\", ACID_ANSWER, [pdf], [pdf, lecture])
    assert cited == [pdf, lecture] and answer.endswith("[1] [2]")


def test_other_material_is_not_cited_without_the_subject_or_the_answers_words():
    pdf = doc_hit("notes", 0, "ACID properties: atomicity, consistency, isolation, durability of a transaction.")
    no_subject = doc_hit("lecture", 1, "Atomicity, consistency, isolation and durability of a transaction.")
    weak = doc_hit("lecture", 2, "Remember the ACID properties for the exam next week, students.")
    same_document = doc_hit("notes", 7, "ACID properties: atomicity, consistency, isolation, durability.")
    for other in (no_subject, same_document):
        assert _cite_other_materials("What are ACID properties?", ACID_ANSWER, [pdf], [pdf, other]) == (ACID_ANSWER, [pdf])
    # names the subject, but shares too little of a full answer's wording (2 of ~25 words)
    assert _cite_other_materials("What are ACID properties?", LONG_ANSWER, [pdf], [pdf, weak]) == (LONG_ANSWER, [pdf])
    assert _cite_other_materials("Explain this simply", ACID_ANSWER, [pdf], [pdf, no_subject]) == (ACID_ANSWER, [pdf])


def test_lecture_citation_is_added_end_to_end(tmp_path):
    notes = pdf_chunk(A, "notes", 0, "ACID properties: atomicity, consistency, isolation and durability.", 109)
    lecture = video_chunk(A, "lecture", 0, "So these are the ACID properties: atomicity, consistency, isolation "
                                           "and durability.", 498.0, 560.0)
    raw = answer_json("ACID properties are atomicity, consistency, isolation and durability [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(raw)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [notes, lecture])
        body = ask(client, "What are ACID properties?")
    assert sorted(a["document_id"] for a in body["source_attributions"]) == ["lecture", "notes"]
    assert "[2]" in body["answer"]


REF_ANSWER = ("Referential constraints, also known as foreign key constraints, are used to keep the relation between "
              "two tables, where the foreign key is a reference to the primary key. [1]")


def lecture_hit(index, start, text, doc="lecture", source_type="youtube"):
    return RetrievalResult(f"{doc}:{index}", doc, text, 0.9, {"index": index, "source_type": source_type,
                                                             "start_seconds": start, "end_seconds": start + 30.0})


def test_single_lecture_citation_gets_the_main_part_of_the_same_lecture():
    """Found by the user 2026-12-11: only 54:32 was cited; 34:23 (board: "Referential Constraint") was missing."""
    cited = lecture_hit(1, 3249.0, "The foreign key keeps the relation between two tables, a reference to the "
                                   "primary key of the customer table.")
    main = lecture_hit(0, 2047.0, "Now we will discuss the referential constraint, it keeps the relation between "
                                  "two tables using the foreign key and the primary key.")
    unrelated = lecture_hit(2, 2023.0, "Entity constraints: the primary key must not be null in the tables.")
    answer, kept = _cite_other_materials("what is referential constraints ??", REF_ANSWER, [cited],
                                         [unrelated, cited, main])
    assert kept == [cited, main] and answer.endswith("[1] [2]")


def test_same_lecture_part_is_added_only_for_a_single_video_citation():
    main = lecture_hit(0, 2047.0, "Now we will discuss the referential constraint, it keeps the relation between "
                                  "two tables using the foreign key and the primary key.")
    first = lecture_hit(1, 3249.0, "Referential constraint: the foreign key refers to the primary key of two tables.")
    second = lecture_hit(3, 3300.0, "Referential constraint keeps the relation between two tables.")
    two = [first, second]
    assert _cite_other_materials("What is referential constraint?", REF_ANSWER, two, [main] + two) == (REF_ANSWER, two)
    page = lecture_hit(4, 0.0, "Referential constraint keeps the relation between two tables.", doc="notes",
                       source_type="pdf")
    pdf_page = lecture_hit(5, 0.0, "Referential constraint: a foreign key refers to the primary key of two tables.",
                           doc="notes", source_type="pdf")
    assert _cite_other_materials("What is referential constraint?", REF_ANSWER, [page],
                                 [page, pdf_page]) == (REF_ANSWER, [page])          # PDFs: unchanged
    overlapping = lecture_hit(6, 3260.0, "Referential constraint keeps the relation between two tables, the foreign "
                                         "key and the primary key.")
    assert _cite_other_materials("What is referential constraint?", REF_ANSWER, [first],
                                 [first, overlapping]) == (REF_ANSWER, [first])     # same stretch of time: not added


PROCESS_ANSWER = ("Process scheduling is how the operating system decides which process from the ready queue runs "
                  "next on the CPU. [1]")


def test_passage_that_only_shares_words_with_a_multi_word_subject_is_not_added():
    """Found by the user 2026-12-11 (OS workspace): "what is process scheduling ?" got the PDF's disk-scheduling page
    added as a citation, because "Disk scheduling is the process by which ..." contains both words."""
    video = lecture_hit(0, 703.0, "One function is process management, you can say process scheduling: which process "
                                  "from the ready queue runs next on the CPU.", doc="video")
    disk = lecture_hit(1, 0.0, "Disk scheduling is the process by which the operating system decides which disk "
                               "request from the queue runs next.", doc="notes", source_type="pdf")
    cpu = lecture_hit(2, 0.0, "Process scheduling: the operating system decides which process from the ready queue "
                              "runs next on the CPU.", doc="notes", source_type="pdf")
    assert _cite_other_materials("what is process scheduling ?", PROCESS_ANSWER, [video],
                                 [video, disk]) == (PROCESS_ANSWER, [video])
    answer, kept = _cite_other_materials("what is process scheduling ?", PROCESS_ANSWER, [video], [video, disk, cpu])
    assert kept == [video, cpu] and answer.endswith("[1] [2]")


def test_subject_terms():
    def terms(query):
        return _subject_terms(query, _subject_words(query))
    assert terms("what is process scheduling ?") == [("process", "scheduling")]
    assert terms("what is referential constraints ??") == [("referential", "constraints")]
    assert terms("explain 2 tier architecture") == [("tier", "architecture")]
    assert terms("what is degree and cardinality") == []           # two subjects, not one term
    assert terms("what is normalization") == []
    assert terms("what is FCFS scheduling") == []                  # an acronym is distinctive by itself
    assert terms("whats ACID properties") == []


def test_plural_and_hyphenated_terms_still_count():
    notes = doc_hit("notes", 0, "2-Tier Architecture: the client talks to the database server directly.")
    lecture = doc_hit("lecture", 1, "In a two tier architecture the client talks to the database server directly, "
                                    "and the 2-tier architectures are easy to deploy.")
    answer = "In a 2-tier architecture the client talks to the database server directly. [1]"
    assert _cite_other_materials("explain 2 tier architecture", answer, [notes], [notes, lecture])[1] == [notes, lecture]


def test_prompt_asks_to_ignore_evidence_that_only_shares_a_word():
    assert "only shares a word with it" in SYSTEM


FCFS_ANSWER = ("FCFS (First Come First Serve) is a CPU scheduling algorithm where processes are executed in the order "
               "they arrive. It is non-preemptive: once a process gets the CPU it runs until it finishes. [1] [2]")


def test_citation_that_supports_almost_nothing_is_removed():
    """Found 2026-12-11 on copies of the user's OS lectures: "what is FCFS scheduling" cited the video's 7-second
    goodbye ("fcfs in the next video ... bye-bye", 3% of the answer's words), so the click played the video's end."""
    goodbye = lecture_hit(0, 1064.0, "fcfs in the next video so I'll see you in the next video till then bye-bye take care")
    page = doc_hit("notes", 12, "First Come First Serve (FCFS) Type: Non-preemptive. Rule: Process assigned to CPU in "
                                "order of arrival time; it runs until it finishes.")
    assert _unsupporting_citations(FCFS_ANSWER, [goodbye, page]) == {1}
    assert _unsupporting_citations(FCFS_ANSWER, [page]) == set()                 # never the only citation
    assert _unsupporting_citations(FCFS_ANSWER, [goodbye, goodbye]) == set()     # never all of them
    assert _unsupporting_citations("FCFS. [1] [2]", [goodbye, page]) == set()    # too short to measure
    answer, kept = _drop_citations(FCFS_ANSWER, [goodbye, page], {1})
    assert kept == [page] and answer.endswith("finishes. [1]")


def test_weak_but_real_citation_is_kept():
    """The weakest real citation measured (ACID: Lecture 12 at 8:18, 18% of the answer's words) stays."""
    pdf = doc_hit("notes", 0, "ACID properties are the four key characteristics that define the reliability and "
                              "consistency of a transaction: atomicity, consistency, isolation and durability.")
    lecture = doc_hit("lecture", 1, "So there are many special interventions, what is acid properties? What is acid "
                                    "properties? The transaction must keep consistency.")
    assert _unsupporting_citations(LONG_ANSWER, [pdf, lecture]) == set()
