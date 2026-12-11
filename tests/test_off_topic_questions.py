"""Questions the materials never mention must not get an answer with citations (found live 2026-12-10).

"web development", asked in a DBMS workspace, retrieved the lecture's opening sponsor message ("full stack
development") and the model wrote a relational-model answer that passed the support check, so DBMS citations
were shown. A question whose subject words mostly do not occur in the evidence is now treated as not covered:
the insufficient-context reply, then the labelled general answer. Synthetic: fake model, real app.
"""
import uuid
from types import SimpleNamespace

from app.api.canonical_query import _off_topic
from app.services.llm_generator import GENERAL_ANSWER_LABEL, INSUFFICIENT_CONTEXT
from tests._p8_support import A, FakeChat, answer_json, auth, ndjson, p8_app, pdf_chunk, query_body, video_chunk

LECTURE = ("The relational model is a data model used to describe the data, the relationships and the constraints "
           "of the data. Courses on full stack development teach backend development in a real environment.")
RELATIONAL = answer_json("The relational model describes the data, the relationships and the constraints of the "
                         "data [C1].", ["C1"])


class Chat(FakeChat):
    """Grounded-looking output for every question, plus the general-answer call."""

    def __init__(self, raw=RELATIONAL):
        super().__init__(raw)
        self.general_calls = 0

    async def send_messages(self, messages, timeout=None, response_format=None):
        self.general_calls += 1
        return "General knowledge reply."


def seed(store, collection, text=LECTURE, title="docA.mp4"):
    chunk = video_chunk(A, "docA", 0, text, 86.0, 150.0)
    chunk.metadata["title"] = title
    store.upsert_tenant_batch(collection, A, [chunk])


def ask(client, question, sid=None):
    r = client.post("/api/v1/query", json=query_body(question, session_id=sid or str(uuid.uuid4())), headers=auth(A))
    assert r.status_code == 200, r.text
    return r.json()


def test_question_the_material_never_mentions_gets_no_citations(tmp_path):
    chat = Chat()
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "web development")
        streamed = ndjson(client.post("/api/v1/query/stream", json=query_body("web development"), headers=auth(A)))[-1]
    for reply in (body, streamed):
        assert reply["source_attributions"] == [] and reply["retrieval_metadata"]["grounded"] is False
        assert reply["answer"] == GENERAL_ANSWER_LABEL + "General knowledge reply."


def test_off_topic_reply_without_the_general_answer_is_the_insufficient_context_one(tmp_path):
    chat = Chat()
    with p8_app(tmp_path, chat) as (client, app, store, collection):
        app.state.settings.general_answer_fallback = False
        seed(store, collection)
        assert ask(client, "web development")["answer"] == INSUFFICIENT_CONTEXT


def test_question_about_the_material_is_unchanged(tmp_path):
    chat = Chat()
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "What is the relational model?")
    assert body["answer"].startswith("The relational model describes") and body["source_attributions"]
    assert chat.general_calls == 0


def test_follow_ups_and_whole_material_questions_are_never_off_topic(tmp_path):
    chat = Chat()
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        ask(client, "What is the relational model?", sid)
        for question in ["Explain this simply", "Give me an example", "Summarize this lecture",
                         "What is this video about?", "Key concepts", "Exam questions"]:
            assert ask(client, question, sid)["source_attributions"], question
    assert chat.general_calls == 0


def test_word_only_in_the_material_title_counts(tmp_path):
    chat = Chat()
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection, title="Lecture 7 Relational Model in DBMS.mp4")
        assert ask(client, "What is the relational model in DBMS?")["source_attributions"]


def chunks(text, title=""):
    return [SimpleNamespace(text=text, metadata={"title": title})]


def test_subject_word_check_rules():
    lecture = chunks("Atomacity means either all operations of the transition are reflected in the DB or none. "
                     "Durability property: committed changes persist.", "Lecture 12 ACID Properties and Transactions in DBMS")
    # Transcription slips still match ("atomacity"); the title supplies ACID and DBMS.
    for question in ["What does atomicity mean in a database transaction?", "What is durability in the ACID properties?",
                     "What is atomicity in DBMS?", "Explain atomicity with an example"]:
        assert not _off_topic(question, lecture), question
    for question in ["web development", "What is photosynthesis?", "What is Python programming?"]:
        assert _off_topic(question, lecture), question
    # No subject words, another script, or a follow-up: never off-topic.
    for question in ["Explain this simply", "Summarize this lecture", "परमाणुता क्या है?", "What are the key points?"]:
        assert not _off_topic(question, lecture), question


def test_subject_words_scattered_over_uncited_passages_do_not_count(tmp_path):
    """Live 2026-12-11: page 7 says 3-tier architecture "is used in the case of large web applications", page 8
    mentions development; the answer cited only page 7."""
    page7 = ("3-Tier Architecture: the client interacts with an application server which communicates with the "
             "database system. This type of architecture is used in the case of large web applications.")
    page8 = "Database development teams design schemas before development of the application starts."
    three_tier = answer_json("The advantages of 3-Tier Architecture include enhanced scalability [C1].", ["C1"])

    class Ordered(Chat):
        async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
            prompt = messages[-1]["content"]
            label = "C1" if prompt.index("large web applications") < prompt.index("Database development") else "C2"
            self.raw = three_tier.replace("C1", label)
            return await super().generate(query, history, messages=messages, timeout=timeout,
                                          response_format=response_format)

    chat = Ordered()
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "notes", 0, page7, 7), pdf_chunk(A, "notes", 1, page8, 8)])
        body = ask(client, "web devlopment ?")
    assert body["source_attributions"] == [] and body["answer"].startswith(GENERAL_ANSWER_LABEL)
    assert _off_topic("web devlopment ?", chunks(page7)) and not _off_topic("web devlopment ?", chunks(page7 + " " + page8))


def test_more_than_half_of_the_subject_must_be_present():
    evidence = chunks("A super key is any combination of attributes that uniquely identifies a tuple.")
    assert not _off_topic("What is a super key?", evidence)
    assert not _off_topic("Super key and candidate key", evidence)          # 2 of 3 subject words present
    assert _off_topic("candidate key in graph theory", evidence)              # 1 of 4 present
    assert not _off_topic("What is a super key?", [])                         # no evidence: left to the model
