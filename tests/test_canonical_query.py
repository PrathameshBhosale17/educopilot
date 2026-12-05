"""P8: Team 4C query routes - contract, scope, citations, auth and workspace isolation."""
import uuid

import pytest

from app.api.canonical_query import WIRE_ATTRIBUTION_FIELDS
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from app.services.vector_store import ChunkPayload
from tests._p8_support import (A, B, FakeChat, answer_json, auth, ndjson, p8_app, pdf_chunk, query_body,
                               video_chunk)

CITED = answer_json("Atlas stores documents [C1].", ["C1"])


def seed_a(store, collection):
    store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "docA", 0, "Atlas stores documents", 3)])


def test_query_matches_team4c_contract(tmp_path):
    chat = FakeChat(CITED)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed_a(store, collection)
        r = client.post("/api/v1/query", json=query_body(), headers=auth(A))
        assert r.status_code == 200, r.text
        body = r.json()
        assert set(body) == {"answer", "session_id", "source_attributions", "retrieval_metadata"}
        assert uuid.UUID(body["session_id"]).version == 4
        assert body["answer"] == "Atlas stores documents [1]."
        [attribution] = body["source_attributions"]
        assert tuple(attribution) == WIRE_ATTRIBUTION_FIELDS            # exactly 4C's fields
        assert attribution["document_id"] == "docA" and attribution["document_title"] == "docA.pdf"
        assert attribution["page_number"] == 3 and attribution["start_timestamp"] is None
        assert 0 <= attribution["relevance_score"] <= 1
        meta = body["retrieval_metadata"]
        assert meta["grounded"] is True and meta["chunks_retrieved"] >= 1 and meta["model"] == "llama3:latest"


def test_video_citation_uses_timestamps(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [video_chunk(A, "vidA", 0, "Atlas stores documents", 12.5, 30.0)])
        [a] = client.post("/api/v1/query", json=query_body(), headers=auth(A)).json()["source_attributions"]
        assert (a["page_number"], a["section_heading"], a["start_timestamp"], a["end_timestamp"]) == (None, None, 12.5, 30.0)


def test_empty_document_scope_answers_without_retrieval_or_model(tmp_path):
    chat = FakeChat(CITED)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed_a(store, collection)
        body = client.post("/api/v1/query", json=query_body(retrieval_config={"document_ids": []}),
                           headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
        assert body["retrieval_metadata"]["grounded"] is False and body["retrieval_metadata"]["chunks_retrieved"] == 0
        assert chat.calls == 0


@pytest.mark.parametrize("config", [None, {"document_ids": ["docA"]}])
def test_workspace_b_cannot_retrieve_or_cite_workspace_a(tmp_path, config):
    chat = FakeChat(CITED)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed_a(store, collection)
        body = client.post("/api/v1/query", json=query_body(retrieval_config=config), headers=auth(B)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
        assert body["retrieval_metadata"]["chunks_retrieved"] == 0 and chat.calls == 0
        assert "Atlas" not in str(body)


@pytest.mark.parametrize("raw", [answer_json("Made up [C9].", ["C9"]), answer_json("No citations.", []),
                                 "not json at all", answer_json("Atlas [C1]", ["C1", "C2"])])
def test_unverifiable_model_output_fails_closed(tmp_path, raw):
    with p8_app(tmp_path, FakeChat(raw)) as (client, _, store, collection):
        seed_a(store, collection)
        body = client.post("/api/v1/query", json=query_body(), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
        assert body["retrieval_metadata"]["grounded"] is False


@pytest.mark.parametrize("metadata", [
    {"index": 0, "title": "x.pdf", "page_number": 3},                           # no source_type
    {"index": 0, "source_type": "pdf", "title": "x.pdf"},                       # pdf without page
    {"index": 0, "source_type": "pdf", "page_number": 3},                       # no title
    {"index": 0, "source_type": "video", "title": "x.mp4"},                     # video without start
    {"index": 0, "source_type": "pdf", "title": "x.pdf", "page_number": 0},     # invalid page
])
def test_cited_chunk_without_valid_source_metadata_fails_closed(tmp_path, metadata):
    with p8_app(tmp_path, FakeChat(CITED)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [ChunkPayload("docA:0", "docA", "Atlas stores documents",
                                                               [1.0, 0.0], metadata, A)])
        body = client.post("/api/v1/query", json=query_body(), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []


def test_turns_are_saved_in_the_workspace_scoped_session(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, store, collection):
        seed_a(store, collection)
        sid = str(uuid.uuid4())
        for _ in range(2):
            assert client.post("/api/v1/query", json=query_body(session_id=sid), headers=auth(A)).status_code == 200
        history = client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()
        assert len(history["turns"]) == 2 and history["turns"][0]["answer"] == "Atlas stores documents [1]."
        keys = set(app.state.conversations.client.keys("*"))
        assert f"tenant_session:{A}:{sid}" in keys and f"session:{sid}" not in keys


def test_foreign_session_id_in_query_never_touches_the_other_workspace(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED)) as (client, _, store, collection):
        seed_a(store, collection)
        sid = str(uuid.uuid4())
        client.post("/api/v1/query", json=query_body(session_id=sid), headers=auth(A))
        r = client.post("/api/v1/query", json=query_body(session_id=sid), headers=auth(B))
        assert r.status_code == 200 and r.json()["answer"] == INSUFFICIENT_CONTEXT
        assert len(client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()["turns"]) == 1
        assert len(client.get(f"/api/v1/sessions/{sid}/history", headers=auth(B)).json()["turns"]) == 1


def routes(sid):
    seed = {"turns": [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}]}
    return [("post", "/api/v1/query", query_body()), ("post", "/api/v1/query/stream", query_body()),
            ("get", f"/api/v1/sessions/{sid}/history", None), ("post", f"/api/v1/sessions/{sid}/seed", seed),
            ("delete", f"/api/v1/sessions/{sid}", None)]


def call(client, method, path, body, headers):
    return client.request(method.upper(), path, json=body, headers=headers)


@pytest.mark.parametrize("index", range(5))
def test_every_route_rejects_bad_credentials(tmp_path, index):
    sid = str(uuid.uuid4())
    method, path, body = routes(sid)[index]
    with p8_app(tmp_path, FakeChat(CITED)) as (client, *_):
        cases = [({"Authorization": "Bearer not-a-token"}, 401, "unauthorized"),
                 ({"Authorization": "Basic abc"}, 401, "unauthorized"),
                 (auth(A, aud="team4a-ingestion", scope="ingest"), 403, "forbidden"),
                 (auth(A, scope="ingest"), 403, "forbidden"),
                 (auth(A, iat=1, exp=2), 401, "unauthorized")]
        if "history" not in path:                       # history without a header is the legacy route
            cases.append(({}, 401, "unauthorized"))
        for headers, status, code in cases:
            r = call(client, method, path, body, headers)
            assert r.status_code == status, (path, headers, r.text)
            assert r.json()["error"]["code"] == code
        replay = auth(A)
        assert call(client, method, path, body, replay).status_code != 401
        r = call(client, method, path, body, replay)
        assert r.status_code == 401 and r.json()["error"]["code"] == "unauthorized"


@pytest.mark.parametrize("index", range(5))
def test_every_route_fails_closed_without_keys(tmp_path, index):
    method, path, body = routes(str(uuid.uuid4()))[index]
    with p8_app(tmp_path, FakeChat(CITED), with_keys=False) as (client, *_):
        r = call(client, method, path, body, auth(A))
        assert r.status_code == 503 and r.json()["error"]["code"] == "auth_unavailable"


def test_workspace_in_body_is_rejected(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED)) as (client, *_):
        r = client.post("/api/v1/query", json={**query_body(), "workspace_id": B}, headers=auth(A))
        assert r.status_code == 422 and "body.workspace_id" in r.json()["error"]["fields"]
        r = client.post("/api/v1/query", json=query_body(retrieval_config={"collection_filter": "x"}), headers=auth(A))
        assert r.status_code == 422
        r = client.post("/api/v1/query", json=query_body(session_id="00000000-0000-1000-8000-000000000000"),
                        headers=auth(A))
        assert r.status_code == 422


def test_model_failure_is_generic_503(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED, fail_at=0)) as (client, _, store, collection):
        seed_a(store, collection)
        r = client.post("/api/v1/query", json=query_body(), headers=auth(A))
        assert r.status_code == 503 and r.json()["error"]["code"] == "llm_unavailable"
        assert "secret" not in r.text


def test_stream_done_matches_non_streaming_response(tmp_path):
    chat = FakeChat(CITED, pieces=[CITED[i:i + 3] for i in range(0, len(CITED), 3)])
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed_a(store, collection)
        plain = client.post("/api/v1/query", json=query_body(), headers=auth(A)).json()
        r = client.post("/api/v1/query/stream", json=query_body(), headers=auth(A))
        assert r.status_code == 200 and r.headers["content-type"].startswith("application/x-ndjson")
        events = ndjson(r)
        assert [e["type"] for e in events[:-1]] == ["delta"] * (len(events) - 1) and events[-1]["type"] == "done"
        assert all(set(e) == {"type", "text"} for e in events[:-1])
        streamed = "".join(e["text"] for e in events[:-1])
        assert streamed == "Atlas stores documents [1]." and "citations" not in streamed and "{" not in streamed
        done = {k: v for k, v in events[-1].items() if k not in ("type", "session_id")}
        assert done == {k: v for k, v in plain.items() if k != "session_id"}


def test_stream_mid_failure_emits_one_error_and_saves_nothing(tmp_path):
    chat = FakeChat(CITED, pieces=[CITED[:10], CITED[10:20], CITED[20:]], fail_at=2)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed_a(store, collection)
        sid = str(uuid.uuid4())
        events = ndjson(client.post("/api/v1/query/stream", json=query_body(session_id=sid), headers=auth(A)))
        assert events[-1] == {"type": "error", "detail": events[-1]["detail"]} and set(events[-1]) == {"type", "detail"}
        assert "secret" not in events[-1]["detail"] and not any(e["type"] == "done" for e in events)
        assert client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()["turns"] == []
        assert chat.closed == 1


def test_stream_scope_and_isolation(tmp_path):
    chat = FakeChat(CITED)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed_a(store, collection)
        for headers, config in ((auth(B), None), (auth(A), {"document_ids": []})):
            events = ndjson(client.post("/api/v1/query/stream", json=query_body(retrieval_config=config), headers=headers))
            assert len(events) == 1 and events[0]["type"] == "done"
            assert events[0]["answer"] == INSUFFICIENT_CONTEXT and events[0]["source_attributions"] == []
        assert chat.calls == 0


# ----------------------------------------------------------------- DF-01: follow-up questions (2026-11-18)
# Follow-ups such as "Give me an example." searched without the conversation's topic (the old keyword regex
# missed them, and only the previous raw question was ever carried), and stored answers with display markers
# ("[1]") were handed to the model, which copied them into answers that were then discarded. The DF-01 helpers
# are imported inside each test so that a run against the pre-DF-01 module reports per test.
import re  # noqa: E402

FOLLOWUPS = [
    "Summarize in 3 bullet points.", "Give me an example.", "Explain in simpler words.", "Translate to Hindi.",
    "Continue.", "Can you elaborate?", "Tell me more", "What are its advantages?", "What about the second one?",
    "Compare with paging", "Explain that with a diagram", "Write code for this", "Make it shorter", "Why?",
    "And segmentation?", "What does that mean?", "Explain this in Hindi", "इसे सरल शब्दों में समझाइए",
    "Give another example", "Go on",
]
INDEPENDENT = [
    "Why is the sky blue?", "What is deadlock?", "What is it called when a process waits forever for a resource?",
    "Compare paging and segmentation", "Explain recursion", "What is a page table?",
    "How does round robin scheduling work?", "Give me an example of a deadlock in a database system",
    "Why do we need virtual memory in operating systems?", "What is the difference between paging and segmentation?",
    "Summarize the chapter on process synchronization", "डेडलॉक क्या है?",
    "what is instance of DB", "What is an OS?", "What is a DB instance?",
]
_DISPLAY_MARK = re.compile(r"\[\d+\]")


class RecordingChat(FakeChat):
    """FakeChat that keeps the messages the generator sent (both the normal and the streamed path)."""

    def __init__(self, raw):
        super().__init__(raw)
        self.messages = []

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        self.messages.append(messages)
        return await super().generate(query, history, messages=messages, timeout=timeout,
                                      response_format=response_format)

    async def stream_messages(self, messages, timeout=None, response_format=None):
        self.messages.append(messages)
        async for piece in super().stream_messages(messages, timeout=timeout, response_format=response_format):
            yield piece


def spy_retrieval(app, monkeypatch):
    """Records (workspace, query) for every scoped retrieval the query routes run."""
    seen = []
    original = app.state.retriever.retrieve_scoped

    async def spy(query, config, scope, *args, **kwargs):
        seen.append((scope.workspace_id, query))
        return await original(query, config, scope, *args, **kwargs)
    monkeypatch.setattr(app.state.retriever, "retrieve_scoped", spy)
    return seen


def ask(client, question, sid, workspace=A, stream=False):
    if stream:
        r = client.post("/api/v1/query/stream", json=query_body(question, session_id=sid), headers=auth(workspace))
        assert r.status_code == 200 and ndjson(r)[-1]["type"] == "done", r.text
        return ndjson(r)[-1]
    r = client.post("/api/v1/query", json=query_body(question, session_id=sid), headers=auth(workspace))
    assert r.status_code == 200, r.text
    return r.json()


def history_of(question, *earlier, summary=""):
    from app.services.conversation import ConversationHistory, Turn
    return ConversationHistory(session_id=uuid.uuid4(), exists=True, summary=summary,
                               turns=[Turn(query=q, answer="Answer [1].") for q in earlier])


@pytest.mark.parametrize("question", FOLLOWUPS)
def test_followup_requests_are_detected(question):
    from app.api.canonical_query import _is_followup
    assert _is_followup(question)


@pytest.mark.parametrize("question", INDEPENDENT)
def test_independent_questions_are_not_followups(question):
    from app.api.canonical_query import _is_followup
    assert not _is_followup(question)


def test_independent_question_is_searched_on_its_own_even_after_a_conversation():
    from app.api.canonical_query import _retrieval_query
    history = history_of(None, "What is deadlock?", "Give me an example.")
    assert _retrieval_query("Why is the sky blue?", history, 2000) == "Why is the sky blue?"


def test_original_topic_is_recovered_from_the_rolling_summary():
    from app.api.canonical_query import _retrieval_query
    summary = ("User: What is a semaphore? | Assistant: A semaphore is an integer variable [1].\n"
               "User: Give me an example. | Assistant: For example [1].")
    history = history_of(None, "Continue.", "Explain it in simpler words.", summary=summary)
    query = _retrieval_query("Translate to Hindi.", history, 2000)
    assert query.startswith("What is a semaphore?") and query.endswith("Translate to Hindi.")


@pytest.mark.parametrize("max_length", [60, 120, 300])
def test_retrieval_query_respects_max_query_length_and_keeps_the_topic(max_length):
    from app.api.canonical_query import _retrieval_query
    history = history_of(None, "What is deadlock?", "Give me an example with " + "many words " * 20,
                         "Explain it in simpler words.", "Continue with more detail please.")
    query = _retrieval_query("Summarize in 3 bullet points.", history, max_length)
    assert len(query) <= max_length
    assert query.startswith("What is deadlock?") and query.endswith("Summarize in 3 bullet points.")


def test_topic_too_long_for_the_limit_is_truncated_never_the_question():
    from app.api.canonical_query import _retrieval_query
    history = history_of(None, "What is deadlock in an operating system with " + "x" * 200)
    query = _retrieval_query("Give me an example.", history, 80)
    assert len(query) <= 80 and query.startswith("What is deadlock") and query.endswith("Give me an example.")


@pytest.mark.parametrize("stream", [False, True], ids=["query", "stream"])
def test_chain_of_followups_keeps_the_original_topic(tmp_path, monkeypatch, stream):
    with p8_app(tmp_path, RecordingChat(CITED)) as (client, app, store, collection):
        seed_a(store, collection)
        seen = spy_retrieval(app, monkeypatch)
        sid = str(uuid.uuid4())
        for question in ["What is a deadlock?", "Give me an example.", "Explain it in simpler words.",
                         "Summarize in 3 bullet points.", "Why is the sky blue?"]:
            ask(client, question, sid, stream=stream)
        assert [q for _, q in seen] == [
            "What is a deadlock?",
            "What is a deadlock? Give me an example.",
            "What is a deadlock? Give me an example. Explain it in simpler words.",
            "What is a deadlock? Give me an example. Explain it in simpler words. Summarize in 3 bullet points.",
            "Why is the sky blue?",                             # independent: no carried topic
        ]


@pytest.mark.parametrize("stream", [False, True], ids=["query", "stream"])
def test_topic_is_recovered_once_earlier_turns_are_summarised(tmp_path, monkeypatch, stream):
    with p8_app(tmp_path, RecordingChat(CITED)) as (client, app, store, collection):
        seed_a(store, collection)
        sid = str(uuid.uuid4())
        followups = ["Give me an example.", "Continue.", "Tell me more", "Go on", "Explain in simpler words.",
                     "Make it shorter", "Give another example"]
        turns = []
        for question in ["What is a semaphore?", *followups]:
            turns += [{"role": "user", "content": question}, {"role": "assistant", "content": "Atlas stores documents [1]."}]
        assert client.post(f"/api/v1/sessions/{sid}/seed", json={"turns": turns}, headers=auth(A)).status_code == 200
        # more turns than CONVERSATION_MAX_TURNS: the anchor now lives only in the rolling summary
        stored = client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()["turns"]
        assert "What is a semaphore?" not in [t["query"] for t in stored]
        seen = spy_retrieval(app, monkeypatch)
        ask(client, "Translate to Hindi.", sid, stream=stream)
        [(_, query)] = seen
        assert query.startswith("What is a semaphore?") and query.endswith("Translate to Hindi.")


@pytest.mark.parametrize("stream", [False, True], ids=["query", "stream"])
def test_workspace_b_does_not_inherit_workspace_a_context_with_the_same_session_id(tmp_path, monkeypatch, stream):
    chat = RecordingChat(CITED)
    with p8_app(tmp_path, chat) as (client, app, store, collection):
        seed_a(store, collection)
        store.upsert_tenant_batch(collection, B, [pdf_chunk(B, "docB", 0, "Atlas stores documents", 1)])
        seen = spy_retrieval(app, monkeypatch)
        sid = str(uuid.uuid4())
        ask(client, "What is a deadlock?", sid, workspace=A, stream=stream)
        ask(client, "Give me an example.", sid, workspace=A, stream=stream)
        chat.messages.clear()
        ask(client, "Give me an example.", sid, workspace=B, stream=stream)
        assert seen[-1] == (B, "Give me an example.")                   # no topic from workspace A
        [messages] = chat.messages
        assert "deadlock" not in str(messages).lower()                   # A's conversation never reaches the model
        assert [m["role"] for m in messages] == ["system", "user"]      # B's session starts empty


@pytest.mark.parametrize("stream", [False, True], ids=["query", "stream"])
def test_generator_history_has_no_display_markers_and_stored_history_is_unchanged(tmp_path, stream):
    chat = RecordingChat(CITED)
    with p8_app(tmp_path, chat) as (client, app, store, collection):
        seed_a(store, collection)
        sid = str(uuid.uuid4())
        first = ask(client, "What does Atlas store?", sid, stream=stream)
        assert first["answer"] == "Atlas stores documents [1]."           # grounded, with a display marker
        chat.messages.clear()
        ask(client, "Give me an example.", sid, stream=stream)
        [messages] = chat.messages
        assistant = [m["content"] for m in messages if m["role"] == "assistant"]
        assert assistant == ["Atlas stores documents."]                   # history given, markers removed
        assert not any(_DISPLAY_MARK.search(m["content"]) for m in messages if m["role"] != "system")
        # the stored session keeps exactly what was said: raw questions, answers with their markers
        stored = client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()["turns"]
        assert [(t["query"], t["answer"]) for t in stored] == [
            ("What does Atlas store?", "Atlas stores documents [1]."),
            ("Give me an example.", "Atlas stores documents [1]."),
        ]
