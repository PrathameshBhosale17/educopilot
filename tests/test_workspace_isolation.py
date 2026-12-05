"""P7: workspace isolation for Team 4C (tenant) data and the legacy tenant-collection guard.

Workspaces A and B deliberately hold IDENTICAL document ids and IDENTICAL content,
so any leak or overwrite between them is visible.
"""
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient
from qdrant_client import QdrantClient
from qdrant_client.models import FieldCondition, Filter, MatchValue

from app.api.ingestion import embedding_collection, tenant_embedding_collection
from app.core.auth import WORKSPACE_ID_RE
from app.core.config import Settings
from app.main import create_app
from app.models.schemas import RetrievalConfig
from app.services.hybrid_retriever import HybridRetriever
from app.services.vector_store import (_WORKSPACE_ID_RE, ChunkPayload, ChunkValidationError, RetrievalScope,
                                       VectorStoreManager)

A, B = "ws-a", "ws-b"
MODES = ["keyword", "semantic", "hybrid"]


def settings():
    return Settings(_env_file=None, vector_size=2, top_k_default=3, top_k_max=10, window_size_default=1)


def chunks_for(ws, extra_secret):
    shared = [
        ChunkPayload("doc1:0", "doc1", "Atlas stores documents", [1.0, 0.0], {"index": 0}, ws),
        ChunkPayload("doc1:1", "doc1", "Bananas are yellow", [0.0, 1.0], {"index": 1}, ws),
        ChunkPayload("doc2:0", "doc2", f"{extra_secret} secret plan", [0.7, 0.7], {"index": 0}, ws),
        ChunkPayload("okf:a", "okfdoc", "Atlas see [b](b.md)", [0.9, 0.1],
                     {"okf_bundle": "bundle1", "okf_path": "a.md"} if ws == A else
                     {"okf_bundle": "bundle1", "okf_path": "b.md"}, ws),
    ]
    return shared


@pytest.fixture
def env():
    s = settings()
    raw = QdrantClient(":memory:")
    store = VectorStoreManager(raw, s)
    tenant = tenant_embedding_collection(s)
    store.ensure_tenant_collection(tenant)
    assert store.upsert_tenant_batch(tenant, A, chunks_for(A, "Alpha")) == 4
    assert store.upsert_tenant_batch(tenant, B, chunks_for(B, "Beta")) == 4
    embedder = AsyncMock()
    embedder.encode.return_value = [1.0, 0.0]
    retriever = HybridRetriever(store, embedder, s)
    yield s, raw, store, tenant, retriever
    store.close()


def config(mode, **kw):
    return RetrievalConfig(search_mode=mode, top_k=3, score_threshold=0.0, window_size=1, **kw)


def workspaces(results):
    return {r.metadata.get("workspace_id") for r in results}


def count(raw, tenant, ws=None):
    flt = Filter(must=[FieldCondition(key="workspace_id", match=MatchValue(value=ws))]) if ws else None
    return raw.count(collection_name=tenant, count_filter=flt, exact=True).count


# ----------------------------------------------------------------- retrieval isolation
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_workspace_a_never_sees_workspace_b(env, mode):
    _, _, _, _, retriever = env
    for query in ("Atlas", "secret", "Bananas", "plan"):
        hits, context = await retriever.retrieve_scoped(query, config(mode), RetrievalScope(A))
        assert workspaces(hits) <= {A} and workspaces(context) <= {A}
        assert not any("Beta" in r.text for r in hits + context)
        hits, context = await retriever.retrieve_scoped(query, config(mode), RetrievalScope(B))
        assert workspaces(hits) <= {B} and workspaces(context) <= {B}
        assert not any("Alpha" in r.text for r in hits + context)


@pytest.mark.asyncio
async def test_keyword_finds_own_secret_only(env):
    _, _, _, _, retriever = env
    hits, _ = await retriever.retrieve_scoped("secret", config("keyword"), RetrievalScope(A))
    assert [h.text for h in hits] == ["Alpha secret plan"]


@pytest.mark.asyncio
async def test_neighbour_and_okf_expansion_stay_in_workspace(env):
    _, _, _, _, retriever = env
    hits, context = await retriever.retrieve_scoped("Atlas stores", config("keyword"), RetrievalScope(A))
    assert hits and workspaces(context) == {A}
    # Neighbour of doc1:0 is doc1:1 in A; B's identical doc1:1 must not be added.
    assert sum(1 for c in context if c.chunk_id == "doc1:1") <= 1
    # B owns bundle1/b.md (same bundle name); A's link to b.md must not pull it in.
    assert not any(c.metadata.get("okf_path") == "b.md" for c in context)


@pytest.mark.asyncio
async def test_document_scope_limits_and_does_not_widen(env):
    _, _, _, _, retriever = env
    hits, context = await retriever.retrieve_scoped("secret Atlas", config("hybrid"), RetrievalScope(A, ("doc2",)))
    assert {r.document_id for r in hits + context} == {"doc2"} and workspaces(hits + context) == {A}
    hits, _ = await retriever.retrieve_scoped("Atlas", config("hybrid"), RetrievalScope(A, ("doc1",)))
    assert workspaces(hits) == {A}


@pytest.mark.asyncio
async def test_unknown_workspace_gets_nothing(env):
    _, _, _, _, retriever = env
    for mode in MODES:
        assert await retriever.retrieve_scoped("Atlas", config(mode), RetrievalScope("ws-c")) == ([], [])


def test_identical_content_in_two_workspaces_does_not_collide(env):
    _, raw, _, tenant, _ = env
    assert count(raw, tenant) == 8 and count(raw, tenant, A) == 4 and count(raw, tenant, B) == 4


# ----------------------------------------------------------------- empty scope / fail closed
@pytest.mark.asyncio
async def test_empty_document_scope_queries_nothing():
    store, embedder = MagicMock(), AsyncMock()
    retriever = HybridRetriever(store, embedder, settings())
    assert await retriever.retrieve_scoped("Atlas", config("hybrid"), RetrievalScope(A, ())) == ([], [])
    assert store.method_calls == [] and embedder.encode.await_count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", [None, "ws-a", {"workspace_id": A}])
async def test_missing_or_unverified_scope_fails_closed(scope):
    store = MagicMock()
    retriever = HybridRetriever(store, AsyncMock(), settings())
    with pytest.raises(ValueError):
        await retriever.retrieve_scoped("Atlas", config("hybrid"), scope)
    assert store.method_calls == []


@pytest.mark.parametrize("workspace", ["", "../x", "a b", "w" * 129, None, 7])
def test_invalid_workspace_rejected(workspace):
    with pytest.raises(ChunkValidationError):
        RetrievalScope(workspace)


def test_scope_document_ids_must_be_valid_tuple():
    for ids in (["doc1"], ("../x",), tuple(f"d{i}" for i in range(101))):
        with pytest.raises(ChunkValidationError):
            RetrievalScope(A, ids)


@pytest.mark.asyncio
async def test_scope_with_collection_filter_is_refused(env):
    _, _, _, _, retriever = env
    with pytest.raises(ValueError):
        await retriever.retrieve_scoped("Atlas", config("hybrid", collection_filter="documents"), RetrievalScope(A))


def test_tenant_writes_require_matching_workspace(env):
    _, _, store, tenant, _ = env
    good = ChunkPayload("x:0", "x", "text", [1.0, 0.0], {}, A)
    with pytest.raises(ChunkValidationError):
        store.upsert_tenant_batch(tenant, B, [good])                                   # chunk of A sent as B
    with pytest.raises(ChunkValidationError):
        store.upsert_tenant_batch(tenant, A, [ChunkPayload("x:0", "x", "t", [1.0, 0.0], {})])   # no workspace
    with pytest.raises(ChunkValidationError):
        store.upsert_tenant_batch(tenant, A, [ChunkPayload("x:0", "x", "t", [1.0, 0.0], {"workspace_id": B}, A)])
    with pytest.raises(ChunkValidationError):
        store.upsert_tenant_batch(tenant, "../x", [good])
    with pytest.raises(ChunkValidationError):
        store.upsert_tenant_batch("documents", A, [good])                              # not a tenant collection
    with pytest.raises(ChunkValidationError):
        store.upsert_batch([good], "documents")                                        # workspace chunk via legacy path
    with pytest.raises(ChunkValidationError):
        store.tenant_filter(None)


def test_workspace_rule_matches_token_verifier():
    assert _WORKSPACE_ID_RE.pattern == WORKSPACE_ID_RE.pattern


# ----------------------------------------------------------------- deletion and re-ingestion
@pytest.mark.asyncio
async def test_delete_in_a_never_touches_b(env):
    _, raw, store, tenant, retriever = env
    store.delete_tenant_document(tenant, A, "doc1")
    assert count(raw, tenant, A) == 2 and count(raw, tenant, B) == 4
    hits, _ = await retriever.retrieve_scoped("Atlas Bananas", config("keyword"), RetrievalScope(B, ("doc1",)))
    assert len(hits) == 2 and workspaces(hits) == {B}
    hits, _ = await retriever.retrieve_scoped("Atlas Bananas", config("keyword"), RetrievalScope(A, ("doc1",)))
    assert hits == []


def test_reingestion_keeps_only_new_generation_in_own_workspace(env):
    _, raw, store, tenant, _ = env
    for ws in (A, B):
        store.upsert_tenant_batch(tenant, ws, [
            ChunkPayload("doc3:g1:0", "doc3", "old text", [1.0, 0.0], {"generation": 1}, ws),
            ChunkPayload("doc3:g2:0", "doc3", "new text", [1.0, 0.0], {"generation": 2}, ws)])
    store.delete_tenant_document(tenant, A, "doc3", keep_generation=2)
    left = lambda ws: sorted(p.payload["generation"] for p in raw.scroll(tenant, scroll_filter=Filter(must=[
        FieldCondition(key="workspace_id", match=MatchValue(value=ws)),
        FieldCondition(key="document_id", match=MatchValue(value="doc3"))]), limit=10)[0])
    assert left(A) == [2] and left(B) == [1, 2]


def test_delete_requires_valid_workspace_and_document(env):
    _, raw, store, tenant, _ = env
    for ws, doc, gen in ((None, "doc1", None), ("../x", "doc1", None), (A, "", None), (A, "doc1", -1), (A, "doc1", True)):
        with pytest.raises(ChunkValidationError):
            store.delete_tenant_document(tenant, ws, doc, gen)
    assert count(raw, tenant) == 8


# ----------------------------------------------------------------- legacy guard on every operation
@pytest.mark.asyncio
async def test_legacy_store_and_client_paths_refuse_tenant_collection(env):
    s, raw, store, tenant, retriever = env
    chunk = ChunkPayload("z", "doc1", "x", [1.0, 0.0], {})
    attempts = [
        lambda: store.ensure_collection(tenant),
        lambda: store.upsert_chunk(chunk, tenant),
        lambda: store.upsert_batch([chunk], tenant),
        lambda: store.delete_by_document("doc1", tenant),
        lambda: store.delete_by_chunk("doc1:0", tenant),
        lambda: store.search_similar([1.0, 0.0], 1, None, tenant),
        lambda: store._client.scroll(collection_name=tenant, limit=10),
        lambda: store._client.search(collection_name=tenant, query_vector=[1.0, 0.0], limit=1),
        lambda: store._client.get_collection(tenant),
        lambda: store._client.count(collection_name=tenant),
        lambda: store._client.delete(collection_name=tenant, points_selector=Filter(must=[])),
        lambda: store._client.upsert(collection_name=tenant, points=[]),
        lambda: store._client.delete_collection(tenant),
        lambda: store._with_retry("scroll", store._client.scroll, collection_name=tenant),
        lambda: retriever.corpus(tenant),
    ]
    for attempt in attempts:
        with pytest.raises(ChunkValidationError):
            attempt()
    with pytest.raises(ValueError):
        await retriever.retrieve("Atlas", config("hybrid", collection_filter=tenant))
    assert count(raw, tenant) == 8                              # nothing was changed


def test_legacy_http_routes_refuse_tenant_collection():
    s = Settings(_env_file=None, storage_mode="demo", vector_size=2, ollama_enabled=False)
    tenant = tenant_embedding_collection(s)
    with TestClient(create_app(s)) as client:
        store = client.app.state.vectors
        store.ensure_tenant_collection(tenant)
        store.upsert_tenant_batch(tenant, A, chunks_for(A, "Alpha"))
        legacy = embedding_collection(s)                       # a legacy collection exists too
        store.ensure_collection(legacy)
        store.upsert_batch([ChunkPayload("l:0", "ldoc", "legacy text", [1.0, 0.0], {})], legacy)
        base = f"/api/v1/collections/{tenant}"
        chunk = {"chunk_id": "z", "document_id": "doc1", "text": "x", "vector": [1, 0], "metadata": {}}
        assert client.post(base + "/chunks", json={"chunks": [chunk]}).status_code == 422
        assert client.post(base + "/search", json={"vector": [1, 0]}).status_code == 422
        assert client.delete(base + "/documents/doc1").status_code == 422
        assert client.delete(base + "/chunks/doc1:0").status_code == 422
        assert client.get("/api/v1/documents/storage", params={"collection": tenant}).status_code == 404
        r = client.post("/api/v1/chat", json={"query": "Atlas", "retrieval_config": {"collection_filter": tenant}})
        assert r.status_code == 422
        listing = client.get("/api/v1/documents/storage").text
        assert "Alpha" not in listing and "legacy text" in listing        # legacy data untouched and visible
        assert store._raw_client.count(collection_name=tenant, exact=True).count == 4


def test_guarded_methods_keep_mock_attributes_and_still_refuse_tenant():
    raw = MagicMock()
    store = VectorStoreManager(raw, settings())
    store._client.upsert.assert_not_called()                                   # mock attributes forwarded
    store.upsert_chunk(ChunkPayload("c1", "doc1", "hello", [1.0, 0.0], {}), "documents")
    store._client.upsert.assert_called_once()
    assert store._client.upsert.call_args.kwargs["collection_name"] == "documents"
    with pytest.raises(ChunkValidationError):
        store._client.upsert(collection_name="tenant_x", points=[])
    with pytest.raises(ChunkValidationError):
        store._client.scroll("tenant_x")
    with pytest.raises(ChunkValidationError):
        store._client.upsert.__call__(collection_name="tenant_x", points=[])
    store._client.upsert.assert_called_once()                                  # refused calls never reached it
    raw.scroll.assert_not_called()
    for name in ("__self__", "__func__", "_mock_children"):                   # no route to the raw method
        with pytest.raises(AttributeError):
            getattr(store._client.upsert, name)
    with pytest.raises(AttributeError):
        getattr(store._client, "_client")                                      # no route to client internals


# ----------------------------------------------------------------- legacy behaviour unchanged
def test_legacy_names_and_payloads_unchanged():
    s = settings()
    assert embedding_collection(s).startswith("embedded_")
    assert tenant_embedding_collection(s) == "tenant_" + embedding_collection(s)[len("embedded_"):]
    store = VectorStoreManager(MagicMock(), s)
    store.upsert_chunk(ChunkPayload("c1", "doc1", "hello", [1.0, 0.0], {"page": 1}), "documents")
    payload = store._raw_client.upsert.call_args.kwargs["points"][0].payload
    assert payload == {"page": 1, "document_id": "doc1", "text": "hello", "chunk_id": "c1"}
