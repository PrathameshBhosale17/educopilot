"""Round-5 audit fix: concurrent ingestion/deletion against the embedded (local-path) Qdrant.

Found live on 2026-10-29 (.work\\logs\\audit4-20261029-145225\\backend-8001.log): Team 4C deleted a workspace,
sent its DELETE /v1/documents calls in parallel, and one of them answered 500 with
``sqlite3.OperationalError: not an error`` (embedded Qdrant is not thread-safe), so the workspace delete
failed with 502. These tests use a real ``QdrantClient(path=...)`` on disk, real threads, the real app.
"""
import threading
import uuid
from contextlib import contextmanager
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from qdrant_client import QdrantClient, models

import app.api.ingest_v1 as ingest_v1
from app.api.ingestion import tenant_embedding_collection
from app.core.config import Settings
from app.main import create_app
from app.services.llm_generator import INSUFFICIENT_CONTEXT, LLMGenerator
from app.services.local_qdrant import SerializedQdrantClient, serialized
from tests._p8_support import A, B, FakeChat, answer_json, auth, query_body
from tests.test_ingest_v1 import FakeEmbed, Source, ingest_auth, ingest_settings, make_pdf, points

THREADS = 8


def _run_parallel(fn, args):
    errors, results = [], [None] * len(args)
    barrier = threading.Barrier(len(args))

    def worker(i, arg):
        barrier.wait()
        try:
            results[i] = fn(arg)
        except Exception as exc:  # noqa: BLE001 - collected and asserted
            errors.append(f"{type(exc).__name__}: {exc}")

    threads = [threading.Thread(target=worker, args=(i, a)) for i, a in enumerate(args)]
    [t.start() for t in threads]
    [t.join(60) for t in threads]
    return results, errors


def _fill(client, docs, per_doc=200):
    client.create_collection("x", vectors_config=models.VectorParams(size=4, distance=models.Distance.COSINE))
    for doc in range(docs):
        client.upsert("x", points=[models.PointStruct(id=str(uuid.uuid4()), vector=[1.0, float(i % 5), 0.5, 1.0],
                                                      payload={"doc": doc}) for i in range(per_doc)])


def _delete_doc(client):
    def run(doc):
        client.delete("x", points_selector=models.FilterSelector(filter=models.Filter(
            must=[models.FieldCondition(key="doc", match=models.MatchValue(value=doc))])))
    return run


def test_serialized_client_survives_parallel_deletes_and_disk_matches_memory(tmp_path):
    path = str(tmp_path / "q")
    client = serialized(QdrantClient(path=path))
    _fill(client, THREADS)
    _, errors = _run_parallel(_delete_doc(client), list(range(THREADS)))
    assert errors == []
    assert client.count("x").count == 0
    client.close()
    reopened = QdrantClient(path=path)                     # what a backend restart would load from disk
    try:
        assert reopened.count("x").count == 0
    finally:
        reopened.close()


def test_serialized_is_idempotent_and_hides_nothing_public(tmp_path):
    raw = QdrantClient(":memory:")
    wrapped = serialized(raw)
    assert serialized(wrapped) is wrapped and isinstance(wrapped, SerializedQdrantClient)
    assert wrapped.inner is raw
    assert wrapped.get_collections().collections == []


# ----------------------------------------------------------------- the real app on a local-path Qdrant
@contextmanager
def local_app(tmp_path, monkeypatch):
    base = ingest_settings(tmp_path)
    s = Settings(**{**base.model_dump(), "storage_mode": "local", "qdrant_local_path": str(tmp_path / "qdrant")},
                 _env_file=None)
    monkeypatch.setattr(ingest_v1, "embed", FakeEmbed())
    app = create_app(s)
    source = Source()
    with TestClient(app, raise_server_exceptions=False) as client:
        app.state.generator = LLMGenerator(FakeChat(answer_json("Answer [C1].", ["C1"])), s)
        embedder = AsyncMock()
        embedder.encode.return_value = [1.0, 0.0]
        app.state.retriever.embedder = embedder
        app.state.ingest_transport = source.transport()
        collection = tenant_embedding_collection(s)
        yield client, app, collection, source, s


def _doc(i):
    return f"65f0c0ffee00000000{i:06x}"


def _submit(client, source, i, workspace=A):
    return client.post("/v1/ingest", json={"document_id": _doc(i), "file_type": "pdf",
                                           "file_url": source.url(f"d{i}.pdf")}, headers=ingest_auth(workspace))


def test_app_uses_the_serialized_client_for_embedded_qdrant(tmp_path, monkeypatch):
    with local_app(tmp_path, monkeypatch) as (client, app, collection, source, s):
        assert isinstance(app.state.vectors._raw_client, SerializedQdrantClient)


def test_parallel_document_deletes_all_succeed_and_nothing_stays_searchable(tmp_path, monkeypatch):
    with local_app(tmp_path, monkeypatch) as (client, app, collection, source, s):
        for i in range(THREADS):
            source.files[f"d{i}.pdf"] = make_pdf([f"Zebra fact {i} page one", f"Zebra fact {i} page two"])
            assert _submit(client, source, i).status_code == 200
        assert len(points(app.state.vectors, collection)) == 2 * THREADS

        results, errors = _run_parallel(
            lambda i: client.delete(f"/v1/documents/{_doc(i)}", headers=ingest_auth(A)), list(range(THREADS)))
        assert errors == []
        assert [r.status_code for r in results] == [200] * THREADS
        assert points(app.state.vectors, collection) == []
        assert app.state.ingest_store.pending_cleanups() == []          # nothing was deferred
        body = client.post("/api/v1/query", json=query_body("Zebra fact"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
    reopened = QdrantClient(path=s.qdrant_local_path)                    # restart: disk agrees
    try:
        assert reopened.count(collection).count == 0
    finally:
        reopened.close()


def test_parallel_ingest_and_delete_in_two_workspaces(tmp_path, monkeypatch):
    with local_app(tmp_path, monkeypatch) as (client, app, collection, source, s):
        for i in range(THREADS):
            source.files[f"d{i}.pdf"] = make_pdf([f"Zebra fact {i}"])
        for i in range(0, THREADS, 2):                                    # even docs exist in A first
            assert _submit(client, source, i, A).status_code == 200

        def op(i):
            if i % 2 == 0:
                return client.delete(f"/v1/documents/{_doc(i)}", headers=ingest_auth(A))
            return _submit(client, source, i, B)                         # odd docs ingested into B meanwhile
        results, errors = _run_parallel(op, list(range(THREADS)))
        assert errors == []
        assert [r.status_code for r in results] == [200] * THREADS, [r.text for r in results if r.status_code != 200]
        assert points(app.state.vectors, collection, A) == []
        assert sorted(p.document_id for p in points(app.state.vectors, collection, B)) == \
            [_doc(i) for i in range(1, THREADS, 2)]
        assert app.state.ingest_store.active_generations(B) == {_doc(i): 1 for i in range(1, THREADS, 2)}


def test_unexpected_vector_store_error_on_delete_defers_cleanup_instead_of_500(tmp_path, monkeypatch):
    import sqlite3
    with local_app(tmp_path, monkeypatch) as (client, app, collection, source, s):
        source.files["d0.pdf"] = make_pdf(["Zebra fact"])
        assert _submit(client, source, 0).status_code == 200

        def broken(*a, **k):
            raise sqlite3.OperationalError("not an error")
        monkeypatch.setattr(app.state.vectors, "delete_tenant_document", broken)
        r = client.delete(f"/v1/documents/{_doc(0)}", headers=ingest_auth(A))
        assert r.status_code == 200 and r.json()["state"] == "deleted"
        assert [t.document_id for t in app.state.ingest_store.pending_cleanups()] == [_doc(0)]
        body = client.post("/api/v1/query", json=query_body("Zebra fact"), headers=auth(A)).json()
        assert body["source_attributions"] == []                          # never citable again (P9b)
