"""Audit fix: DELETE /v1/documents/{document_id} (P6 contract) removes a document from retrieval.

Found live on 2026-10-29: after Team 4C deleted a file, the backend still answered from it and cited it,
because nothing removed the document from the vector store. Real app, real pypdf, in-memory Qdrant,
fake embedder and model (no network).
"""
import pytest

import app.api.ingest_v1 as ingest_v1
from app.services.ingest_store import IngestStore
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from tests._p8_support import A, B, FakeChat, answer_json, auth, p8_app, query_body
from tests.test_ingest_v1 import DOC, FakeEmbed, Source, ingest_auth, ingest_settings, make_pdf, points, submit

CITED = answer_json("Answer [C1].", ["C1"])


@pytest.fixture
def env(tmp_path, monkeypatch):
    s = ingest_settings(tmp_path)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    monkeypatch.setattr(ingest_v1, "embed", FakeEmbed())
    source = Source()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        app.state.ingest_transport = source.transport()
        yield client, app, vectors, collection, source


def delete(client, document_id=DOC, workspace=A, **kw):
    return client.delete(f"/v1/documents/{document_id}", headers=ingest_auth(workspace, **kw))


def ask(client, workspace=A):
    return client.post("/api/v1/query", json=query_body("Zebra fact"), headers=auth(workspace)).json()


def test_deleted_document_is_no_longer_retrieved_or_cited(env):
    client, app, vectors, collection, source = env
    source.files["doc.pdf"] = make_pdf(["Intro", "Zebra fact on page two"])
    assert submit(client, source, "doc.pdf").status_code == 200
    assert ask(client)["source_attributions"][0]["page_number"] == 2
    r = delete(client)
    assert r.status_code == 200 and r.json() == {"document_id": DOC, "state": "deleted"}
    assert points(vectors, collection) == []                       # chunks physically removed
    body = ask(client)
    assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
    assert body["retrieval_metadata"]["chunks_retrieved"] == 0
    assert app.state.ingest_store.active_generations(A) == {}


def test_delete_is_idempotent_and_unknown_documents_are_fine(env):
    client, *_ = env
    assert delete(client).status_code == 200
    assert delete(client).status_code == 200
    assert delete(client, "never-uploaded").json() == {"document_id": "never-uploaded", "state": "deleted"}


def test_delete_only_touches_the_callers_workspace(env):
    client, app, vectors, collection, source = env
    source.files["a.pdf"] = make_pdf(["Zebra fact for A"])
    source.files["b.pdf"] = make_pdf(["Zebra fact for B"])
    assert submit(client, source, "a.pdf", workspace=A).status_code == 200
    assert submit(client, source, "b.pdf", workspace=B).status_code == 200
    assert delete(client, workspace=B).status_code == 200            # same document id, workspace B
    assert {p.text for p in points(vectors, collection, A)} == {"Zebra fact for A"}
    assert points(vectors, collection, B) == []
    assert ask(client, A)["source_attributions"][0]["document_id"] == DOC


def test_reupload_after_delete_gets_a_new_generation_and_is_citable(env):
    client, app, vectors, collection, source = env
    source.files["v1.pdf"] = make_pdf(["Zebra old"])
    source.files["v2.pdf"] = make_pdf(["Cover", "Zebra fact new"])
    assert submit(client, source, "v1.pdf").json()["generation"] == 1
    assert delete(client).status_code == 200
    r = submit(client, source, "v2.pdf")
    assert r.status_code == 200 and r.json()["generation"] == 2
    [citation] = ask(client)["source_attributions"]
    assert citation["page_number"] == 2 and citation["chunk_id"] == f"{DOC}:g2:1"


@pytest.mark.parametrize("headers", [
    lambda: auth(A),                                               # query token (team4b-query / query)
    lambda: auth(A, aud="team4a-ingestion", scope="query"),        # right audience, wrong scope
    lambda: {"Authorization": "Bearer not-a-token"},
    lambda: {},
])
def test_delete_requires_an_ingestion_token(env, headers):
    client, app, vectors, collection, source = env
    source.files["doc.pdf"] = make_pdf(["Zebra fact"])
    assert submit(client, source, "doc.pdf").status_code == 200
    assert client.delete(f"/v1/documents/{DOC}", headers=headers()).status_code in (401, 403)
    assert len(points(vectors, collection)) == 1                       # nothing removed
    assert app.state.ingest_store.active_generations(A) == {DOC: 1}


@pytest.mark.parametrize("bad", ["bad%20id", "a" * 129, "..%2Fx"])
def test_invalid_document_ids_are_rejected(env, bad):
    client, *_ = env
    assert delete(client, bad).status_code in (404, 422)


def test_vector_store_outage_defers_cleanup_but_document_is_already_unretrievable(env, monkeypatch):
    client, app, vectors, collection, source = env
    source.files["doc.pdf"] = make_pdf(["Zebra fact"])
    assert submit(client, source, "doc.pdf").status_code == 200
    from app.services.vector_store import VectorStoreUnavailable

    def down(*a, **k):
        raise VectorStoreUnavailable("qdrant down")
    monkeypatch.setattr(vectors, "delete_tenant_document", down)
    assert delete(client).status_code == 200
    assert len(points(vectors, collection)) == 1                       # still on disk ...
    assert ask(client)["source_attributions"] == []                    # ... but never retrieved (P9b)
    assert [t.document_id for t in app.state.ingest_store.pending_cleanups()] == [DOC]
