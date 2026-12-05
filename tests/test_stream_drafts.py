"""Opt-in draft events on POST /api/v1/query/stream?draft=1 (agreed Team 4C contract).

Drafts are the generator's provisional answer text, forwarded while the model writes. They are never the
answer: the verified answer still comes only from the final generator output through _build_response
(decline, support, scope and citation checks) and _save, and is sent as the unchanged delta/done events.
Without the parameter the stream is exactly as before. Deterministic: FakeChat, demo storage, no network.
"""
import asyncio
import json
import uuid

import pytest
from starlette.requests import Request

from app.api.canonical_query import query_stream
from app.core.auth import ServicePrincipal
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from tests._p8_support import A, FakeChat, answer_json, auth, ndjson, p8_app, pdf_chunk, query_body

CITED_TEXT = "Atlas stores documents [C1]."
CITED = answer_json(CITED_TEXT, ["C1"])


def seed(store, collection, page=3, text="Atlas stores documents"):
    store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "docA", 0, text, page)])


def chunked(raw, size=4):
    return [raw[i:i + size] for i in range(0, len(raw), size)]


def stream(client, path="/api/v1/query/stream?draft=1", **body):
    return ndjson(client.post(path, json=query_body(**body), headers=auth(A)))


def types(events):
    return [event["type"] for event in events]


def history(client, sid):
    return client.get(f"/api/v1/sessions/{sid}/history", headers=auth(A)).json()


# ----------------------------------------------------------------- enabled: ordering and shape
def test_draft_mode_emits_drafts_during_generation_then_verified_deltas_and_done(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED, pieces=chunked(CITED))) as (client, _, store, collection):
        seed(store, collection)
        events = stream(client)

        kinds = types(events)
        first_delta = kinds.index("delta")
        assert kinds[0] == "draft" and set(kinds[:first_delta]) == {"draft"}
        assert set(kinds[first_delta:-1]) == {"delta"} and kinds[-1] == "done"
        drafts = [e for e in events if e["type"] == "draft"]
        assert all(set(e) == {"type", "text"} and e["text"] for e in drafts)
        draft_text = "".join(e["text"] for e in drafts)
        assert draft_text == "Atlas stores documents [1]."              # provisional, never raw JSON
        assert "{" not in draft_text and "citations" not in draft_text
        verified = "".join(e["text"] for e in events if e["type"] == "delta")
        assert verified == events[-1]["answer"] == "Atlas stores documents [1]."
        assert [a["page_number"] for a in events[-1]["source_attributions"]] == [3]


def test_draft_mode_done_is_identical_to_the_non_draft_stream(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED, pieces=chunked(CITED))) as (client, _, store, collection):
        seed(store, collection)
        with_drafts = stream(client)
        without = stream(client, path="/api/v1/query/stream")

        strip = lambda e: {k: v for k, v in e.items() if k != "session_id"}  # noqa: E731 - fresh session each call
        assert strip(with_drafts[-1]) == strip(without[-1])
        assert [e for e in with_drafts if e["type"] == "delta"] == [e for e in without if e["type"] == "delta"]


# ----------------------------------------------------------------- disabled: unchanged contract
@pytest.mark.parametrize("path", [
    "/api/v1/query/stream",
    "/api/v1/query/stream?draft=0",
    "/api/v1/query/stream?draft=false",
    "/api/v1/query/stream?draft=true",
    "/api/v1/query/stream?draft=TRUE",
    "/api/v1/query/stream?draft=yes",
    "/api/v1/query/stream?draft=",
    "/api/v1/query/stream?draft=%201",
    "/api/v1/query/stream?draft=01",
])
def test_without_draft_1_no_draft_events_and_the_old_sequence(tmp_path, path):
    with p8_app(tmp_path, FakeChat(CITED, pieces=chunked(CITED))) as (client, _, store, collection):
        seed(store, collection)
        events = stream(client, path=path)

        assert "draft" not in types(events)
        assert types(events) == ["delta"] * (len(events) - 1) + ["done"]
        assert "".join(e["text"] for e in events[:-1]) == events[-1]["answer"] == "Atlas stores documents [1]."


# ----------------------------------------------------------------- verification is not bypassed
def test_a_declined_answer_stays_withheld_despite_its_drafts(tmp_path):
    raw = answer_json("The provided context does not mention the capital of France [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(raw, pieces=chunked(raw))) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        events = stream(client, query="Capital of France?", session_id=sid)

        assert "capital of france" in "".join(e["text"] for e in events if e["type"] == "draft").lower()
        assert "".join(e["text"] for e in events if e["type"] == "delta") == INSUFFICIENT_CONTEXT
        assert events[-1]["answer"] == INSUFFICIENT_CONTEXT and events[-1]["source_attributions"] == []
        assert events[-1]["retrieval_metadata"]["grounded"] is False
        saved = history(client, sid)
        assert [t["answer"] for t in saved["turns"]] == [INSUFFICIENT_CONTEXT]
        # The turn stores the user's question and the withheld answer; no draft-only wording.
        assert "does not mention" not in json.dumps(saved)


def test_an_unsupported_answer_stays_withheld_and_drafts_are_not_saved(tmp_path):
    raw = answer_json("A copy constructor initializes an object by copying another object of the same class [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(raw, pieces=chunked(raw, 7))) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        events = stream(client, query="Copy constructor?", session_id=sid)

        assert "copy constructor" in "".join(e["text"] for e in events if e["type"] == "draft").lower()
        verified = "".join(e["text"] for e in events if e["type"] == "delta")
        assert verified == INSUFFICIENT_CONTEXT and "copy constructor" not in verified.lower()
        assert events[-1]["answer"] == INSUFFICIENT_CONTEXT and events[-1]["source_attributions"] == []
        saved = history(client, sid)
        assert [t["answer"] for t in saved["turns"]] == [INSUFFICIENT_CONTEXT]
        # The turn stores the user's question and the withheld answer; no draft-only wording.
        assert "initializes an object" not in json.dumps(saved).lower()


def test_citation_validation_still_runs_before_verified_deltas(tmp_path):
    # The cited chunk has no valid page number: its citation cannot be built truthfully, so the answer is
    # withheld (fails closed) even though its drafts were already streamed.
    with p8_app(tmp_path, FakeChat(CITED, pieces=chunked(CITED))) as (client, _, store, collection):
        seed(store, collection, page=None)
        events = stream(client)

        assert "".join(e["text"] for e in events if e["type"] == "draft") == "Atlas stores documents [1]."
        assert "".join(e["text"] for e in events if e["type"] == "delta") == INSUFFICIENT_CONTEXT
        assert events[-1]["answer"] == INSUFFICIENT_CONTEXT and events[-1]["source_attributions"] == []


def test_an_invented_evidence_label_stays_withheld(tmp_path):
    raw = answer_json("Atlas stores documents [C9].", ["C9"])
    with p8_app(tmp_path, FakeChat(raw, pieces=chunked(raw))) as (client, _, store, collection):
        seed(store, collection)
        events = stream(client)

        assert "".join(e["text"] for e in events if e["type"] == "draft") == "Atlas stores documents [C9]."
        assert events[-1]["answer"] == INSUFFICIENT_CONTEXT and events[-1]["source_attributions"] == []


# ----------------------------------------------------------------- persistence
def test_a_verified_answer_is_saved_once_and_only_from_the_verified_output(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED, pieces=chunked(CITED))) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        events = stream(client, session_id=sid)

        turns = history(client, sid)["turns"]
        assert len(turns) == 1 and turns[0]["answer"] == events[-1]["answer"]


# ----------------------------------------------------------------- failures
def test_a_generation_error_after_drafts_emits_only_the_error_and_saves_nothing(tmp_path):
    chat = FakeChat(CITED, pieces=[CITED[:16], CITED[16:24], CITED[24:]], fail_at=2)
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        events = stream(client, session_id=sid)

        assert "draft" in types(events)
        assert types(events)[-1] == "error" and set(events[-1]) == {"type", "detail"}
        assert "delta" not in types(events) and "done" not in types(events)
        assert "secret" not in events[-1]["detail"]
        assert history(client, sid)["turns"] == []
        assert chat.closed == 1


def test_empty_model_pieces_create_no_draft_events(tmp_path):
    pieces = ["", CITED[:12], "", "", CITED[12:30], "", CITED[30:], ""]
    with p8_app(tmp_path, FakeChat(CITED, pieces=pieces)) as (client, _, store, collection):
        seed(store, collection)
        events = stream(client)

        drafts = [e for e in events if e["type"] == "draft"]
        assert drafts and all(e["text"] for e in drafts)
        assert events[-1]["answer"] == "Atlas stores documents [1]."


class _EmptyDeltaGenerator:
    """Wraps the real generator and injects empty provisional deltas (the route must not forward them)."""

    def __init__(self, inner):
        self.inner = inner

    async def generate_stream(self, query, history, chunks):
        yield ("delta", "")
        async for event in self.inner.generate_stream(query, history, chunks):
            if event[0] == "delta":
                yield ("delta", "")
            yield event


def test_empty_provisional_deltas_are_never_forwarded_as_drafts(tmp_path):
    with p8_app(tmp_path, FakeChat(CITED, pieces=chunked(CITED))) as (client, app, store, collection):
        seed(store, collection)
        app.state.generator = _EmptyDeltaGenerator(app.state.generator)
        events = stream(client)

        assert all(e["text"] for e in events if e["type"] in ("draft", "delta"))
        assert events[-1]["type"] == "done" and events[-1]["answer"] == "Atlas stores documents [1]."


# ----------------------------------------------------------------- cancellation
def _stream_request(app, query_string: bytes, payload: dict) -> Request:
    body = json.dumps(payload).encode()

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    scope = {"type": "http", "method": "POST", "path": "/api/v1/query/stream", "query_string": query_string,
             "headers": [(b"content-type", b"application/json")], "app": app}
    return Request(scope, receive)


def test_cancelling_during_drafts_closes_the_model_stream_and_saves_nothing(tmp_path):
    # The client disconnects after the first draft: the response's event generator is closed at that point
    # (what Starlette does on disconnect). The model stream must be closed and no turn may be saved.
    chat = FakeChat(CITED, pieces=chunked(CITED))
    with p8_app(tmp_path, chat) as (client, app, store, collection):
        seed(store, collection)
        sid = str(uuid.uuid4())
        principal = ServicePrincipal(subject="user-1", workspace_id=A, scope="query", audience="team4b-query",
                                     token_id="t-1", expires_at=0)

        async def run():
            response = await query_stream(_stream_request(app, b"draft=1", query_body(session_id=sid)), principal)
            iterator = response.body_iterator
            first = json.loads(await iterator.__anext__())
            await iterator.aclose()
            return first

        first = asyncio.run(run())

        assert first["type"] == "draft" and first["text"]
        assert chat.closed == 1
        assert history(client, sid)["turns"] == []
