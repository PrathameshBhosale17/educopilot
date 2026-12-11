"""General-knowledge answer when the uploaded materials cannot answer a question (setting general_answer_fallback).

Only the reply that would otherwise be INSUFFICIENT_CONTEXT is replaced; it is clearly labelled, has no citations and
keeps grounded: false. Grounded answers are unchanged. Synthetic: fake model, real app.
"""
import uuid

from app.services.llm_generator import GENERAL_ANSWER_LABEL, INSUFFICIENT_CONTEXT
from app.services.ollama import LLMUnavailable
from tests._p8_support import A, FakeChat, answer_json, auth, ndjson, p8_app, pdf_chunk, query_body

GROUNDED = answer_json("Atlas stores documents and indexes them for fast semantic search [C1].", ["C1"])
GENERAL_TEXT = "Photosynthesis is how plants turn light, water and carbon dioxide into sugar and oxygen."


class GeneralChat(FakeChat):
    """FakeChat plus the plain-text call used for general answers; records those prompts."""

    def __init__(self, raw="", general=GENERAL_TEXT, general_fails=False):
        super().__init__(raw)
        self.general, self.general_fails, self.general_prompts = general, general_fails, []

    async def send_messages(self, messages, timeout=None, response_format=None):
        self.general_prompts.append(messages)
        if self.general_fails:
            raise LLMUnavailable("model failed")
        return self.general


def seed(store, collection):
    store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "docA", 0, "Atlas stores documents and indexes them "
                                                        "for fast semantic search.", 3)])


def ask(client, question, sid=None, stream=False):
    path = "/api/v1/query/stream" if stream else "/api/v1/query"
    r = client.post(path, json=query_body(question, session_id=sid or str(uuid.uuid4())), headers=auth(A))
    assert r.status_code == 200, r.text
    return ndjson(r)[-1] if stream else r.json()


def test_question_the_materials_cannot_answer_gets_a_labelled_general_answer(tmp_path):
    chat = GeneralChat(answer_json("Not covered.", []))           # the grounded attempt has no citations
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "What is photosynthesis?")
    assert body["answer"] == GENERAL_ANSWER_LABEL + GENERAL_TEXT
    assert body["answer"].startswith("**General answer — not from your uploaded materials.**")
    assert body["source_attributions"] == [] and body["retrieval_metadata"]["grounded"] is False
    system = chat.general_prompts[0][0]["content"]
    assert "general knowledge" in system and chat.general_prompts[0][-1]["content"] == "What is photosynthesis?"


def test_grounded_answer_is_unchanged_and_no_general_answer_is_asked_for(tmp_path):
    chat = GeneralChat(GROUNDED)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "What does Atlas do?")
        streamed = ask(client, "What does Atlas do?", stream=True)
    for reply in (body, streamed):
        assert reply["answer"].startswith("Atlas stores documents") and reply["source_attributions"]
        assert not reply["answer"].startswith("**General answer")
    assert chat.general_prompts == []


def test_unsupported_answer_is_replaced_by_the_general_answer_not_shown(tmp_path):
    unsupported = answer_json("Mitochondria produce energy for the cell through respiration [C1].", ["C1"])
    chat = GeneralChat(unsupported)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "What do mitochondria do?")
    assert body["answer"].startswith(GENERAL_ANSWER_LABEL) and "Mitochondria produce" not in body["answer"]
    assert body["source_attributions"] == []


def test_empty_workspace_gets_a_general_answer(tmp_path):
    chat = GeneralChat()
    with p8_app(tmp_path, chat) as (client, _, _store, _collection):
        body = ask(client, "What is photosynthesis?")
    assert body["answer"] == GENERAL_ANSWER_LABEL + GENERAL_TEXT and chat.calls == 0


def test_streamed_reply_carries_the_general_answer(tmp_path):
    chat = GeneralChat(answer_json("Not covered.", []))
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        done = ask(client, "What is photosynthesis?", stream=True)
    assert done["type"] == "done" and done["answer"] == GENERAL_ANSWER_LABEL + GENERAL_TEXT
    assert done["source_attributions"] == [] and done["retrieval_metadata"]["grounded"] is False


def test_setting_off_keeps_the_insufficient_context_reply(tmp_path):
    chat = GeneralChat(answer_json("Not covered.", []))
    with p8_app(tmp_path, chat) as (client, app, store, collection):
        app.state.settings.general_answer_fallback = False
        seed(store, collection)
        body = ask(client, "What is photosynthesis?")
        done = ask(client, "What is photosynthesis?", stream=True)
    assert body["answer"] == INSUFFICIENT_CONTEXT and done["answer"] == INSUFFICIENT_CONTEXT
    assert chat.general_prompts == []


def test_model_failure_keeps_the_insufficient_context_reply(tmp_path):
    for chat in (GeneralChat(answer_json("Not covered.", []), general_fails=True),
                 GeneralChat(answer_json("Not covered.", []), general="  [1] ")):
        with p8_app(tmp_path, chat) as (client, _, store, collection):
            seed(store, collection)
            assert ask(client, "What is photosynthesis?")["answer"] == INSUFFICIENT_CONTEXT
            assert ask(client, "What is photosynthesis?", stream=True)["answer"] == INSUFFICIENT_CONTEXT


def test_failed_general_answer_does_not_block_the_next_question(tmp_path):
    chat = GeneralChat(answer_json("Not covered.", []), general_fails=True)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        ask(client, "What is photosynthesis?")
        chat.raw = GROUNDED
        assert ask(client, "What does Atlas do?")["answer"].startswith("Atlas stores documents")


def test_invented_citation_markers_are_removed(tmp_path):
    chat = GeneralChat(answer_json("Not covered.", []), general="Plants make sugar from light [1]. Also oxygen [C2, C3].")
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "What is photosynthesis?")
    assert body["answer"] == GENERAL_ANSWER_LABEL + "Plants make sugar from light. Also oxygen."


def test_general_answer_is_saved_and_follow_ups_see_earlier_turns(tmp_path):
    chat = GeneralChat(answer_json("Not covered.", []))
    sid = str(uuid.uuid4())
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        ask(client, "What is photosynthesis?", sid)
        ask(client, "Explain that more simply.", sid)
        history = client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()
    assert history["turns"][0]["answer"] == GENERAL_ANSWER_LABEL + GENERAL_TEXT
    follow_up = chat.general_prompts[1]
    assert [m["role"] for m in follow_up] == ["system", "user", "assistant", "user"]
    assert follow_up[1]["content"] == "What is photosynthesis?"
    assert follow_up[2]["content"] == GENERAL_TEXT                 # earlier answer shown without its label
    assert follow_up[-1]["content"] == "Explain that more simply."


def test_label_appears_once_even_if_the_model_copies_it(tmp_path):
    copied = GENERAL_ANSWER_LABEL + "Python is a programming language."
    chat = GeneralChat(answer_json("Not covered.", []), general=copied)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        body = ask(client, "What is Python?")
    assert body["answer"] == GENERAL_ANSWER_LABEL + "Python is a programming language."
    assert body["answer"].count("General answer") == 1
