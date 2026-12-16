"""A sentence split across two video passages must not make a correct answer look off-topic (found live 2026-12-16).

The L63 lecture's transcript says "Looking at the advantages of the horizontal scaling, you have" at 29:21 and
continues "is increased resilience, fault tolerance, increase performance ..." at 29:43. Asked "what are the
advantages of horizantal scaling ?", llama3 answered correctly from 29:43 and cited only that passage, which never
says "horizontal", so the topic check withheld the answer. The passage spoken just before a cited video moment now
also counts for that check (only when it was retrieved); the citations shown do not change.
"""
import uuid
from types import SimpleNamespace

from app.api.canonical_query import _build_response, _off_topic, _spoken_lead_ins
from app.models.schemas import RetrievalResult, SearchMode
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from tests._p8_support import A, pdf_chunk, video_chunk

BEFORE = ("scaling, you will have increased complexity of maintenance, increased initial cost and so on. Looking at "
          "the advantages of the horizontal scaling, you have naturally scaling is easier because you are adding an "
          "independent")
CITED = ("is increased resilience, fault tolerance, increase performance, but naturally vertical scaling has, in "
         "contrast, higher possibility of downtime. Because it is a single point of failure.")
QUESTION = "what are the advantages of horizantal scaling ?"
ANSWER = "Increased resilience, fault tolerance and increased performance. [1]"


def lecture(index, text, doc="L63", generation=1):
    chunk = video_chunk(A, doc, index, text, 1700.0 + 22 * index, 1722.0 + 22 * index)
    metadata = {**chunk.metadata, "generation": generation}
    return RetrievalResult(f"{doc}:g{generation}:{index}", doc, text, 0.99, metadata)


def page(doc, index, text, number):
    chunk = pdf_chunk(A, doc, index, text, number)
    return RetrievalResult(chunk.chunk_id, doc, text, 0.99, {**chunk.metadata, "generation": 1})


def respond(cited, context):
    ctx = SimpleNamespace(query=QUESTION, hits=list(context), context=list(context),
                          scope=SimpleNamespace(allows=lambda chunk: True),
                          history=SimpleNamespace(session_id=str(uuid.uuid4()), available=False, turns=[]),
                          config=SimpleNamespace(search_mode=SearchMode.HYBRID))
    body, answer, final = _build_response(ctx, ANSWER, list(cited), SimpleNamespace(ollama_model="llama3:latest"))
    return body, answer, final


def test_the_live_case_is_off_topic_on_the_cited_passage_alone():
    assert _off_topic(QUESTION, [lecture(68, CITED)])
    assert not _off_topic(QUESTION, [lecture(68, CITED), lecture(67, BEFORE)])


def test_answer_citing_the_second_half_of_a_split_sentence_is_shown_with_its_own_citation():
    before, cited = lecture(67, BEFORE), lecture(68, CITED)
    body, answer, final = respond([cited], [before, cited])
    assert answer != INSUFFICIENT_CONTEXT and body["retrieval_metadata"]["grounded"] is True
    # The model's own citation comes first. The passage before may then be cited as well, but only by the existing
    # same-lecture rule (_cite_other_materials, 2026-12-11), because it names "horizontal scaling" itself.
    assert final[0].chunk_id == cited.chunk_id
    assert len(body["source_attributions"]) == len(final)


def test_without_the_passage_before_in_the_retrieved_set_the_answer_is_still_withheld():
    cited = lecture(68, CITED)
    body, answer, _ = respond([cited], [cited])
    assert answer == INSUFFICIENT_CONTEXT and body["source_attributions"] == []


def test_only_the_passage_just_before_of_the_same_video_and_generation_counts():
    cited = lecture(68, CITED)
    pool = [lecture(66, BEFORE),                       # two passages earlier
            lecture(69, BEFORE),                       # the passage after
            lecture(67, BEFORE, doc="other"),          # another video
            lecture(67, BEFORE, generation=2),         # an older/newer processing of the video
            page("L63", 67, BEFORE, 5)]        # a PDF page with that index
    assert _spoken_lead_ins([cited], pool) == []
    right = lecture(67, BEFORE)
    assert _spoken_lead_ins([cited], pool + [right]) == [right]


def test_pdf_citations_and_already_cited_passages_get_no_lead_in():
    cited_page = page("notes", 7, CITED, 7)
    assert _spoken_lead_ins([cited_page], [page("notes", 6, BEFORE, 6)]) == []
    first, second = lecture(67, BEFORE), lecture(68, CITED)
    assert _spoken_lead_ins([first, second], [first, second]) == []


SPEEDUP = ("both for speed up as well as for scale up. Speed up is suppose, I have a fixed size problem, and it runs on "
           "a small system. Now, let me throw that problem to a larger system, which is n times larger.")


def test_a_term_written_as_one_word_matches_the_two_words_the_teacher_says():
    # Found live 2026-12-16 (L63, 18:19): "speedup"/"scaleup" in the question, "speed up"/"scale up" in the speech.
    passage = [lecture(40, SPEEDUP)]
    for question in ("what is speedup and scaleup ??", "whats speedup and scaleup ??", "what is speedup ?",
                     "what is speed up and scale up ?"):
        assert not _off_topic(question, passage), question


def test_joined_words_must_be_neighbours_and_match_exactly():
    apart = [lecture(40, "The speed of the disk goes up when the cache is warm.")]
    assert _off_topic("what is speedup ?", apart)                     # "speed" and "up" are not next to each other
    assert _spoken_lead_ins([], apart) == []
    near = [lecture(40, "the speed up of the system")]
    assert _off_topic("what is speedups and scaleups in graph theory ?", near)   # no near-miss through joined pairs
