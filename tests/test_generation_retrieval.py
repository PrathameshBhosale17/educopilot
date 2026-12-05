"""P9b: generation-aware retrieval.

Only a document's ACTIVE generation (from the P9a ingest registry) is retrievable and citable.
Stale, superseded, unpublished and deleted generations never reach ranking, the prompt or a
citation. Legacy chunks (no ``generation``) stay retrievable unless their document has an
active generation. A corrupt registry fails closed (503). No network, no model.
"""
import hashlib
from unittest.mock import AsyncMock

import pytest
from qdrant_client import QdrantClient

from app.api.ingestion import tenant_embedding_collection
from app.core.config import Settings
from app.main import create_app
from app.models.schemas import RetrievalConfig, RetrievalResult
from app.services.hybrid_retriever import HybridRetriever
from app.services.ingest_store import IngestStore
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from app.services.vector_store import ChunkPayload, ChunkValidationError, RetrievalScope, VectorStoreManager
from tests._p8_support import A, B, FakeChat, answer_json, auth, p8_app, query_body, settings_for

MODES = ["keyword", "semantic", "hybrid"]
# Task 7: was "Zebra facts [C1]." for the query "Zebra facts" - an exact echo of the query, which is now withheld as
# a non-answer (canonical_query._echoes_question). Same content words ("zebra", "facts"; "here" is a stopword), so
# every support-check result in this file is unchanged; these tests are about generation scoping, not wording.
CITED = answer_json("Zebra facts are here [C1].", ["C1"])


# ----------------------------------------------------------------- helpers
def gen_chunk(ws, doc, generation, index, text, page, vector=(1.0, 0.0)):
    """A chunk as P9c will write it: chunk ids are unique per generation."""
    metadata = {"index": index, "source_type": "pdf", "title": f"{doc}.pdf", "page_number": page}
    if generation is not None:
        metadata["generation"] = generation
        chunk_id = f"{doc}:g{generation}:{index}"
    else:
        chunk_id = f"{doc}:{index}"
    return ChunkPayload(chunk_id, doc, text, list(vector), metadata, ws)


def register(store, ws, doc, *, activate=True):
    """Run one job through the P9a store; returns its generation (activated unless told not to)."""
    job = store.create_job(ws, doc, "pdf", queue_max=50)
    store.mark_spooled(ws, job.job_id, hashlib.sha256(b"x").hexdigest(), 1)
    store.start_processing(ws, job.job_id)
    store.complete(ws, job.job_id, 1)
    if activate:
        assert store.activate(ws, doc, job.generation)
    return job.generation


def settings():
    return Settings(_env_file=None, vector_size=2, top_k_default=3, top_k_max=10, window_size_default=1)


def config(mode, top_k=3, window_size=1):
    return RetrievalConfig(search_mode=mode, top_k=top_k, score_threshold=0.0, window_size=window_size)


def texts(*groups):
    return {item.text for group in groups for item in group}


@pytest.fixture
def env(tmp_path):
    s = settings()
    vectors = VectorStoreManager(QdrantClient(":memory:"), s)
    collection = tenant_embedding_collection(s)
    vectors.ensure_tenant_collection(collection)
    embedder = AsyncMock()
    embedder.encode.return_value = [1.0, 0.0]
    retriever = HybridRetriever(vectors, embedder, s)
    store = IngestStore(tmp_path / "ingest")
    yield vectors, collection, retriever, store
    vectors.close()


def result(ws, doc, generation=None):
    metadata = {"workspace_id": ws}
    if generation is not None:
        metadata["generation"] = generation
    return RetrievalResult(chunk_id="c", document_id=doc, text="t", score=0.5, metadata=metadata)


# ----------------------------------------------------------------- scope validation
def test_scope_normalises_generations_and_keeps_old_behaviour_by_default():
    scope = RetrievalScope(A, generations={"docB": 2, "docA": 1})
    assert scope.generations == (("docA", 1), ("docB", 2))
    assert scope == RetrievalScope(A, generations=[("docB", 2), ("docA", 1)])
    assert scope.active_generation("docA") == 1 and scope.active_generation("other") is None
    legacy = RetrievalScope(A)
    assert legacy.generations is None and legacy.allows(result(A, "docA", 7))   # pre-P9b: no generation check


@pytest.mark.parametrize("generations", [
    {"docA": 0}, {"docA": -1}, {"docA": True}, {"docA": "1"}, {"docA": 1.0}, {"docA": 1_000_001},
    {"bad id!": 1}, {"": 1}, [("docA", 1), ("docA", 2)], [("docA",)], ["docA"], "docA", 5,
])
def test_scope_rejects_invalid_generations(generations):
    with pytest.raises(ChunkValidationError):
        RetrievalScope(A, generations=generations)


def test_scope_rejects_oversized_generation_map():
    with pytest.raises(ChunkValidationError):
        RetrievalScope(A, generations={f"d{i}": 1 for i in range(10_001)})


def test_allows_applies_the_generation_rule():
    scope = RetrievalScope(A, generations={"docA": 2})
    assert scope.allows(result(A, "docA", 2))                  # active generation
    assert not scope.allows(result(A, "docA", 1))              # stale
    assert not scope.allows(result(A, "docA", 3))              # unpublished / newer than active
    assert not scope.allows(result(A, "docA", True))           # malformed generation
    assert not scope.allows(result(A, "docA", "2"))
    assert not scope.allows(result(A, "docA"))                 # legacy chunk of a tracked document
    assert scope.allows(result(A, "legacy"))                   # legacy chunk of an untracked document
    assert not scope.allows(result(A, "other", 1))             # tagged chunk of an inactive document
    assert not scope.allows(result(B, "docA", 2))              # another workspace
    subset = RetrievalScope(A, ("legacy",), generations={"docA": 2})
    assert not subset.allows(result(A, "docA", 2)) and subset.allows(result(A, "legacy"))


def test_tenant_filter_carries_the_generation_clauses():
    flt = VectorStoreManager.tenant_filter(RetrievalScope(A, ("docA",), generations={"docA": 2, "docB": 1}))
    assert flt.should is not None and len(flt.should) == 2   # docA@2 (docB is outside the subset) + legacy
    assert VectorStoreManager.tenant_filter(RetrievalScope(A)).should is None


# ----------------------------------------------------------------- retrieval
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_stale_generation_is_never_retrieved(env, mode):
    vectors, collection, retriever, store = env
    register(store, A, "docA")                                  # gen 1 (later superseded)
    active = register(store, A, "docA")                         # gen 2
    vectors.upsert_tenant_batch(collection, A, [
        gen_chunk(A, "docA", 1, 0, "Zebra stale old content", 1),
        gen_chunk(A, "docA", active, 0, "Zebra fresh new content", 4),
    ])
    scope = RetrievalScope(A, generations=store.active_generations(A))
    hits, context = await retriever.retrieve_scoped("Zebra content", config(mode), scope)
    assert texts(hits, context) == {"Zebra fresh new content"}
    assert {h.metadata["generation"] for h in hits} == {active}


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_unactivated_generation_is_not_retrievable(env, mode):
    vectors, collection, retriever, store = env
    active = register(store, A, "docA")
    pending = register(store, A, "docA", activate=False)        # indexed but not yet published
    vectors.upsert_tenant_batch(collection, A, [
        gen_chunk(A, "docA", active, 0, "Zebra published", 1),
        gen_chunk(A, "docA", pending, 0, "Zebra unpublished draft", 1),
    ])
    scope = RetrievalScope(A, generations=store.active_generations(A))
    hits, context = await retriever.retrieve_scoped("Zebra", config(mode), scope)
    assert texts(hits, context) == {"Zebra published"}


@pytest.mark.asyncio
async def test_stale_chunks_do_not_consume_top_k(env):
    vectors, collection, retriever, store = env
    register(store, A, "docA")
    active = register(store, A, "docA")
    stale = [gen_chunk(A, "docA", 1, i, f"Zebra stale {i}", 1, vector=(1.0, 0.0)) for i in range(10)]
    vectors.upsert_tenant_batch(collection, A, stale + [
        gen_chunk(A, "docA", active, 0, "Zebra active answer", 2, vector=(0.6, 0.8))])
    scope = RetrievalScope(A, generations=store.active_generations(A))
    # The stale chunks are closer to the query vector; the server-side filter must exclude them.
    assert [r.text for r in vectors.search_tenant(collection, [1.0, 0.0], 3, scope)] == ["Zebra active answer"]
    hits, _ = await retriever.retrieve_scoped("Zebra", config("semantic", top_k=3), scope)
    assert [h.text for h in hits] == ["Zebra active answer"]


@pytest.mark.asyncio
async def test_neighbour_expansion_stays_in_the_active_generation(env):
    vectors, collection, retriever, store = env
    register(store, A, "docA")
    active = register(store, A, "docA")
    vectors.upsert_tenant_batch(collection, A, [
        gen_chunk(A, "docA", 1, 1, "stale neighbour paragraph", 1),
        gen_chunk(A, "docA", active, 0, "Zebra active start", 1),
        gen_chunk(A, "docA", active, 1, "active neighbour paragraph", 2),
    ])
    scope = RetrievalScope(A, generations=store.active_generations(A))
    hits, context = await retriever.retrieve_scoped("Zebra", config("keyword", top_k=1, window_size=1), scope)
    assert [h.text for h in hits] == ["Zebra active start"]
    assert "active neighbour paragraph" in texts(context) and "stale neighbour paragraph" not in texts(context)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_deleted_document_is_not_retrievable(env, mode):
    vectors, collection, retriever, store = env
    generation = register(store, A, "docA")
    vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", generation, 0, "Zebra deleted", 1)])
    store.mark_deleted(A, "docA")
    scope = RetrievalScope(A, generations=store.active_generations(A))
    assert await retriever.retrieve_scoped("Zebra", config(mode), scope) == ([], [])


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_generations_are_per_workspace(env, mode):
    vectors, collection, retriever, store = env
    register(store, A, "docA")                                  # A: gen 1 active
    register(store, B, "docA")
    b_active = register(store, B, "docA")                       # B: same doc id, gen 2 active
    for ws in (A, B):
        vectors.upsert_tenant_batch(collection, ws, [
            gen_chunk(ws, "docA", 1, 0, f"Zebra {ws} gen one", 1),
            gen_chunk(ws, "docA", 2, 0, f"Zebra {ws} gen two", 2),
        ])
    a_hits, a_ctx = await retriever.retrieve_scoped(
        "Zebra", config(mode), RetrievalScope(A, generations=store.active_generations(A)))
    b_hits, b_ctx = await retriever.retrieve_scoped(
        "Zebra", config(mode), RetrievalScope(B, generations=store.active_generations(B)))
    assert texts(a_hits, a_ctx) == {"Zebra ws-a gen one"}       # A's gen 2 was never activated
    assert texts(b_hits, b_ctx) == {"Zebra ws-b gen two"} and b_active == 2
    # B's registry never makes A's chunks eligible, and vice versa.
    cross = RetrievalScope(A, generations=store.active_generations(B))
    hits, ctx = await retriever.retrieve_scoped("Zebra", config(mode), cross)
    assert texts(hits, ctx) == {"Zebra ws-a gen two"}            # still only workspace A's data


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_legacy_chunks_remain_retrievable_unless_superseded(env, mode):
    vectors, collection, retriever, store = env
    vectors.upsert_tenant_batch(collection, A, [
        gen_chunk(A, "legacyDoc", None, 0, "Zebra legacy untracked", 1),
        gen_chunk(A, "docA", None, 0, "Zebra legacy superseded", 1),
    ])
    empty = RetrievalScope(A, generations={})
    hits, ctx = await retriever.retrieve_scoped("Zebra", config(mode), empty)
    assert texts(hits, ctx) == {"Zebra legacy untracked", "Zebra legacy superseded"}
    generation = register(store, A, "docA")
    vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", generation, 0, "Zebra regenerated", 2)])
    scope = RetrievalScope(A, generations=store.active_generations(A))
    hits, ctx = await retriever.retrieve_scoped("Zebra", config(mode), scope)
    assert texts(hits, ctx) == {"Zebra legacy untracked", "Zebra regenerated"}


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", MODES)
async def test_tagged_chunks_without_a_registry_entry_fail_closed(env, mode):
    vectors, collection, retriever, _ = env
    vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", 1, 0, "Zebra orphan", 1)])
    assert await retriever.retrieve_scoped("Zebra", config(mode), RetrievalScope(A, generations={})) == ([], [])


# ----------------------------------------------------------------- query route
class RecordingChat(FakeChat):
    def __init__(self, raw):
        super().__init__(raw)
        self.prompts = []

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        self.prompts.append(str(messages))
        return await super().generate(query, history, messages=messages, timeout=timeout,
                                      response_format=response_format)


def test_create_app_accepts_an_injected_ingest_store(tmp_path):
    store = IngestStore(tmp_path / "ingest")
    app = create_app(settings_for(tmp_path), ingest_store=store)
    assert app.state.ingest_store is store
    assert create_app(settings_for(tmp_path)).state.ingest_store is None


def test_query_cites_only_the_active_generation(tmp_path):
    chat = RecordingChat(CITED)
    store = IngestStore(tmp_path / "ingest")
    with p8_app(tmp_path, chat) as (client, app, vectors, collection):
        app.state.ingest_store = store
        register(store, A, "docA")
        active = register(store, A, "docA")
        vectors.upsert_tenant_batch(collection, A, [
            gen_chunk(A, "docA", 1, 0, "Zebra STALE-TEXT from the old upload", 9),
            gen_chunk(A, "docA", active, 0, "Zebra facts from the new upload", 4),
        ])
        r = client.post("/api/v1/query", json=query_body("Zebra facts"), headers=auth(A))
        assert r.status_code == 200, r.text
        body = r.json()
        [attribution] = body["source_attributions"]
        assert attribution["document_id"] == "docA" and attribution["page_number"] == 4
        assert attribution["chunk_id"] == f"docA:g{active}:0"
        assert body["retrieval_metadata"]["grounded"] is True
        assert chat.prompts and "STALE-TEXT" not in "".join(chat.prompts)
        assert "STALE-TEXT" not in r.text


def test_stream_query_uses_the_same_generation_scope(tmp_path):
    chat = FakeChat(CITED)
    store = IngestStore(tmp_path / "ingest")
    with p8_app(tmp_path, chat) as (client, app, vectors, collection):
        app.state.ingest_store = store
        register(store, A, "docA")
        register(store, A, "docA")
        vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", 1, 0, "Zebra stale only", 9)])
        r = client.post("/api/v1/query/stream", json=query_body("Zebra"), headers=auth(A))
        assert r.status_code == 200 and "Zebra stale only" not in r.text
        assert chat.calls == 0          # nothing eligible: the model is never asked


def test_corrupt_registry_returns_503_without_calling_the_model(tmp_path):
    chat = FakeChat(CITED)
    store = IngestStore(tmp_path / "ingest")
    register(store, A, "docA")
    store._registry_path(A).write_text("{not json", encoding="utf-8")
    with p8_app(tmp_path, chat) as (client, app, vectors, collection):
        app.state.ingest_store = store
        vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", None, 0, "Zebra legacy", 1)])
        for path in ("/api/v1/query", "/api/v1/query/stream"):
            r = client.post(path, json=query_body("Zebra"), headers=auth(A))
            assert r.status_code == 503, r.text
            assert "Zebra" not in r.text and "registry" not in r.text.lower()
        assert chat.calls == 0
        # Another workspace's healthy registry is unaffected.
        r = client.post("/api/v1/query", json=query_body("Zebra"), headers=auth(B))
        assert r.status_code == 200


def test_without_a_registry_p8_behaviour_is_kept_and_nothing_is_created(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)                           # default ingest_data_dir is relative
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        vectors.upsert_tenant_batch(collection, A, [
            gen_chunk(A, "docA", None, 0, "Zebra legacy facts", 3),
            gen_chunk(A, "docT", 1, 0, "Zebra tagged orphan", 5),
        ])
        body = client.post("/api/v1/query", json=query_body("Zebra facts"), headers=auth(A)).json()
        assert [a["page_number"] for a in body["source_attributions"]] == [3]
        assert "orphan" not in str(body)
        assert app.state.ingest_store is None
    assert not (tmp_path / "data").exists()


def test_existing_registry_is_opened_lazily(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    store = IngestStore(tmp_path / "data" / "ingest")     # the default relative location
    generation = register(store, A, "docA")
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", generation, 0, "Zebra lazily found", 6)])
        body = client.post("/api/v1/query", json=query_body("Zebra"), headers=auth(A)).json()
        assert [a["page_number"] for a in body["source_attributions"]] == [6]
        assert isinstance(app.state.ingest_store, IngestStore)


def test_document_subset_with_inactive_document_answers_insufficient(tmp_path):
    chat = FakeChat(CITED)
    store = IngestStore(tmp_path / "ingest")
    with p8_app(tmp_path, chat) as (client, app, vectors, collection):
        app.state.ingest_store = store
        register(store, A, "docA", activate=False)
        vectors.upsert_tenant_batch(collection, A, [gen_chunk(A, "docA", 1, 0, "Zebra pending", 1)])
        body = client.post("/api/v1/query", json=query_body("Zebra", retrieval_config={"document_ids": ["docA"]}),
                           headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
        assert chat.calls == 0
