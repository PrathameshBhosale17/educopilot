"""Found by the user 2026-12-11: "what is referential constraints ??" got an answer that copied the translated
lecture transcript word for word, including "Then how will you identify it? Right? Very good. ... We will discuss
about this later."

1. The model is told to explain in its own words and never copy spoken filler or announcements.
2. Spoken filler lines ("Okay?", "Right?", "Very good") are removed from the lecture text the model reads.
3. Sentences of an answer that are only lecture speech are removed; their citation markers are kept.
"""
import json
import uuid

from app.api.canonical_query import _without_spoken_filler
from app.services.llm_generator import SYSTEM, _speech_text
from app.models.schemas import RetrievalResult
from tests._p8_support import A, FakeChat, answer_json, auth, p8_app, pdf_chunk, video_chunk

USER_ANSWER = ("Referential constraints, also known as foreign key constraints, are used to keep the relation between "
               "two tables. It means that all the tables that you have are also in the table. You should have a "
               "primary key, and that primary key is not possible if you have nullified the primary. Then how will "
               "you identify it? Right? Very good. Now we will discuss the referential constraint. This constraint is "
               "very important from the interview perspective. Okay? We will discuss about this later. [1] [2]")


def media(text, source_type="youtube"):
    return RetrievalResult("c", "d", text, 0.9, {"source_type": source_type})


def test_the_users_answer_loses_its_spoken_filler_but_keeps_its_citations():
    cleaned = _without_spoken_filler(USER_ANSWER)
    for gone in ("how will you identify it?", "Right?", "Very good.", "Now we will discuss", "Okay?",
                 "discuss about this later"):
        assert gone not in cleaned, gone
    assert cleaned.startswith("Referential constraints, also known as foreign key constraints")
    assert "very important from the interview perspective. [1] [2]" in cleaned


def test_content_sentences_are_never_removed():
    for answer in ["Atomicity means all or nothing. [1]",
                   "Yes. A table can have only one primary key. [1]",
                   "We will see that atomicity prevents partial updates. [1]",
                   "Let's look at an example: a transfer of 50 rupees from A to B. [1]",
                   "We will discuss three properties of transactions in detail: atomicity, consistency and "
                   "isolation, each with an example from banking. [1]",
                   "The right operation writes the buffer to disk. [1]",
                   "What is atomicity? It means all or nothing. [1]",
                   "- Atomicity: all or nothing.\n- Durability: changes survive crashes. [1]"]:
        assert _without_spoken_filler(answer) == answer, answer


def test_markers_and_line_breaks_are_kept():
    answer = "Okay? Atomicity means all or nothing [1].\n\nRight? Durability means changes are permanent. [2] Very good."
    assert _without_spoken_filler(answer) == ("Atomicity means all or nothing [1].\n\n"
                                              "Durability means changes are permanent. [2]")
    assert _without_spoken_filler("Okay? [1]") == "Okay? [1]"          # nothing but filler: unchanged


def test_filler_is_removed_from_lecture_text_the_model_reads():
    spoken = ("If you have nulled the primary Then how will you identify it? Right? Very good Now we will discuss "
              "the referential constraint This constraint is very important From the interview perspective Okay? "
              "We will discuss about this later")
    text = _speech_text(media(spoken))
    assert "Right?" not in text and "Very good" not in text and "Okay?" not in text
    assert "Now we will discuss the referential constraint" in text
    assert _speech_text(media("The right operation is a buffer. Is that right?")) == \
        "The right operation is a buffer. Is that right?"                 # lowercase words are content
    assert _speech_text(media("Okay? Right?", "pdf")) == "Okay? Right?"    # PDF text is never changed
    assert _speech_text(media("Okay?")) == "Okay?"                         # never left empty


def test_prompt_asks_for_own_words():
    assert "explain in your own clear words" in SYSTEM and "never copy spoken filler" in SYSTEM


class RecordingChat(FakeChat):
    def __init__(self, raw):
        super().__init__(raw)
        self.evidence = []

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        last = messages[-1]["content"]
        self.evidence = [item["text"] for item in json.loads(last[last.index("["):last.rindex("]") + 1])]
        return await super().generate(query, history, messages=messages, timeout=timeout,
                                      response_format=response_format)


def test_end_to_end_answer_and_evidence_are_cleaned_citation_unchanged(tmp_path):
    lecture = video_chunk(A, "lecture", 0, "Referential constraint keeps the relation between two tables Okay? "
                                           "Right? The foreign key refers to the primary key of the parent table",
                          2063.0, 2100.0)
    raw = answer_json("Referential constraint keeps the relation between two tables, the foreign key refers to the "
                      "primary key of the parent table [C1]. Right? Very good.", ["C1"])
    chat = RecordingChat(raw)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [lecture])
        body = client.post("/api/v1/query", json={"query": "What is referential constraint?",
                                                  "session_id": str(uuid.uuid4()), "retrieval_config": None},
                           headers=auth(A)).json()
    assert "Okay?" not in chat.evidence[0] and "Right?" not in chat.evidence[0]
    assert body["answer"].endswith("parent table [1].")
    assert [a["document_id"] for a in body["source_attributions"]] == ["lecture"]


def test_pdf_answers_are_unchanged(tmp_path):
    notes = pdf_chunk(A, "notes", 0, "Normalization reduces redundancy in tables.", 52)
    raw = answer_json("Normalization reduces redundancy in tables [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(raw)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [notes])
        body = client.post("/api/v1/query", json={"query": "What is normalization?",
                                                  "session_id": str(uuid.uuid4()), "retrieval_config": None},
                           headers=auth(A)).json()
    assert body["answer"] == "Normalization reduces redundancy in tables [1]."
