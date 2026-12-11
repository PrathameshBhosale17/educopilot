"""T4AB-01: different follow-up questions in one session returned exactly the previous answer.

Follow-ups carry an instruction to do what they ask; an answer that still repeats an earlier answer to a
different question is generated once more with a firmer instruction. Synthetic: fake model, real app.
"""
import uuid

from app.api.canonical_query import FOLLOWUP_NOTE, REPEAT_NOTE, _is_followup
from app.services.llm_generator import LLMGenerator
from tests._p8_support import A, FakeChat, answer_json, auth, ndjson, p8_app, pdf_chunk, query_body

FIRST = answer_json("Atlas stores documents and indexes them for fast semantic search [C1].", ["C1"])
MORE = answer_json("Atlas also keeps every document's pages so citations point to the exact page [C1].", ["C1"])


class ScriptedChat(FakeChat):
    """Returns the scripted outputs in order (the last one repeats) and records every prompt."""

    def __init__(self, *outputs):
        super().__init__(outputs[0])
        self.outputs, self.prompts = list(outputs), []

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        self.prompts.append(messages[-1]["content"])
        self.raw = self.outputs[min(self.calls, len(self.outputs) - 1)]
        return await super().generate(query, history, messages=messages, timeout=timeout,
                                      response_format=response_format)

    async def stream_messages(self, messages, timeout=None, response_format=None):
        self.prompts.append(messages[-1]["content"])
        self.raw = self.outputs[min(self.calls, len(self.outputs) - 1)]
        async for piece in super().stream_messages(messages, timeout, response_format):
            yield piece


def seed(store, collection):
    store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "docA", 0, "Atlas stores documents and indexes them for fast semantic search. It also keeps every document page so citations point to the exact page.", 3)])


def ask(client, question, sid, stream=False):
    path = "/api/v1/query/stream" if stream else "/api/v1/query"
    r = client.post(path, json=query_body(question, session_id=sid), headers=auth(A))
    assert r.status_code == 200, r.text
    return ndjson(r)[-1] if stream else r.json()


def test_follow_up_that_repeats_is_generated_again_with_a_firmer_instruction(tmp_path):
    chat = ScriptedChat(FIRST, FIRST, MORE)            # the follow-up's first draft copies the first answer
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        first = ask(client, "What is Atlas?", sid)
        second = ask(client, "Can you say more about that?", sid)
    assert first["answer"].startswith("Atlas stores documents")
    assert second["answer"].startswith("Atlas also keeps") and second["source_attributions"]
    assert chat.calls == 3
    assert FOLLOWUP_NOTE not in chat.prompts[0]                 # an independent question gets no instruction
    assert FOLLOWUP_NOTE in chat.prompts[1] and REPEAT_NOTE in chat.prompts[2]


def test_streamed_follow_up_that_repeats_is_replaced_before_it_is_verified(tmp_path):
    chat = ScriptedChat(FIRST, FIRST, MORE)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        ask(client, "What is Atlas?", sid, stream=True)
        done = ask(client, "Summarize the key point.", sid, stream=True)
    assert done["type"] == "done" and done["answer"].startswith("Atlas also keeps")
    assert REPEAT_NOTE in chat.prompts[2]


def test_asking_the_same_question_again_may_get_the_same_answer(tmp_path):
    chat = ScriptedChat(FIRST)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        ask(client, "What is Atlas?", sid)
        again = ask(client, "What is Atlas?", sid)
    assert again["answer"].startswith("Atlas stores documents") and chat.calls == 2


def test_a_different_answer_is_not_regenerated(tmp_path):
    chat = ScriptedChat(FIRST, MORE)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        ask(client, "What is Atlas?", sid)
        ask(client, "Give me an example.", sid)
    assert chat.calls == 2 and FOLLOWUP_NOTE in chat.prompts[1]


def test_summary_requests_are_follow_ups_but_real_subjects_are_not():
    assert _is_followup("Summarize the key point.") and _is_followup("What are the main ideas?")
    for question in ["What is a primary key?", "What is a foreign key in DBMS?",
                     "What are the key points of deadlock avoidance?"]:
        assert not _is_followup(question), question


def test_caption_timeline_never_reaches_the_prompt(tmp_path):
    chat = ScriptedChat(FIRST)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "docA", 0, "Atlas stores documents", 3,
                                                            segment_times=[[0, 1.0], [10, 2.0]])])
        ask(client, "What is Atlas?", str(uuid.uuid4()))
    assert "segment_times" not in chat.prompts[0] and "Atlas stores documents" in chat.prompts[0]


def test_note_is_appended_after_the_question():
    from types import SimpleNamespace
    from app.services.conversation import ConversationHistory
    gen = LLMGenerator(FakeChat(FIRST), SimpleNamespace(ollama_context_tokens=8192, ollama_max_tokens=512,
                                                        max_answer_length=20000))
    chunk = SimpleNamespace(metadata={"source_type": "pdf"}, text="Atlas stores documents")
    messages, *_ = gen._prepare("Why?", ConversationHistory(session_id=uuid.uuid4()), [chunk], note="Be brief.")
    assert messages[-1]["content"].endswith("Question:\nWhy?\nInstruction:\nBe brief.")


def test_each_answer_logs_its_outcome_without_user_text(tmp_path, caplog):
    chat = ScriptedChat(FIRST)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        from app.api.canonical_query import outcome_logger
        outcome_logger.addHandler(caplog.handler)          # it does not propagate (own console handler)
        try:
            ask(client, "What is Atlas?", str(uuid.uuid4()))
        finally:
            outcome_logger.removeHandler(caplog.handler)
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("query outcome=")]
    assert len(lines) == 1 and "outcome=answered" in lines[0] and "citations=1" in lines[0]
    assert "Atlas" not in lines[0]
