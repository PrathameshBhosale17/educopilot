"""Decision-layer behavior without downloading model weights."""
import asyncio
from unittest.mock import Mock
from unittest.mock import AsyncMock

import pytest

from app.core.config import Settings
from app.models.schemas import RetrievalResult
from app.models.schemas import RetrievalConfig
from app.services.hybrid_retriever import HybridRetriever
from app.services.laya_decision import LayaDecision
from app.services.vector_store import VectorStoreManager, ChunkPayload
from qdrant_client import QdrantClient


def hit(name):
    return RetrievalResult(name, "doc", f"Passage {name}", 0.8, {})


@pytest.mark.asyncio
async def test_laya_can_replace_baseline_hits():
    decision = LayaDecision(Settings(_env_file=None, laya_enabled=True))
    decision.router = Mock()
    decision.router.predict_batch.return_value = [
        {"answers": {"relevant": {"noul": value}}} for value in [.1, .2, .9]
    ]
    selected, report = await decision.select("Where?", [hit("a"), hit("b"), hit("c")], 2)
    assert [item.chunk_id for item in selected] == ["c", "b"]
    assert report["status"] == "applied"
    assert report["baseline_ids"] == ["a", "b"]
    assert report["membership_changed"] is True
    assert report["scores"][2]["probability"] == .9
    assert decision.router.predict_batch.call_count == 1
    decision.close()


@pytest.mark.asyncio
async def test_laya_failure_uses_baseline():
    decision = LayaDecision(Settings(_env_file=None, laya_enabled=True))
    decision.router = Mock()
    decision.router.predict_batch.side_effect = RuntimeError("model unavailable")
    selected, report = await decision.select("Where?", [hit("a"), hit("b")], 1)
    assert [item.chunk_id for item in selected] == ["a"]
    assert report["status"] == "unavailable"
    decision.close()


@pytest.mark.asyncio
async def test_laya_timeout_does_not_queue_more_inference():
    decision = LayaDecision(Settings(_env_file=None, laya_enabled=True, laya_timeout_seconds=.01))
    decision.router = Mock()
    def slow(*args, **kwargs):
        import time
        time.sleep(.05)
        return [{"answers": {"relevant": {"noul": .8}}}]
    decision.router.predict_batch.side_effect = slow
    first, report = await decision.select("Where?", [hit("a")], 1)
    second, busy = await decision.select("Where?", [hit("a")], 1)
    assert first == second
    assert report["status"] == "unavailable"
    assert busy["status"] == "busy"
    await asyncio.sleep(.06)
    decision.close()


@pytest.mark.asyncio
async def test_retriever_applies_decision_before_context_expansion():
    settings = Settings(_env_file=None, vector_size=2, top_k_default=1, top_k_max=5,
                        laya_enabled=True)
    store = VectorStoreManager(QdrantClient(':memory:'), settings)
    store.ensure_collection('chosen')
    store.upsert_batch([ChunkPayload('a', 'doc-a', 'alpha apples', [1., 0.], {}),
                        ChunkPayload('b', 'doc-b', 'alpha bananas', [.9, .1], {}),
                        ChunkPayload('c', 'doc-c', 'alpha cherries', [.8, .2], {})], 'chosen')
    embedder = AsyncMock()
    embedder.encode.return_value = [1., 0.]
    decision = LayaDecision(settings)
    decision.router = Mock()
    decision.router.predict_batch.return_value = [
        {'answers': {'relevant': {'noul': value}}} for value in [.1, .2, .9]]
    hits, context, report = await HybridRetriever(store, embedder, settings).retrieve(
        'alpha', RetrievalConfig(search_mode='semantic', collection_filter='chosen',
                                 top_k=2, score_threshold=0, window_size=0), decision)
    assert [h.chunk_id for h in hits] == ['c', 'b']
    assert [h.chunk_id for h in context] == ['c', 'b']
    assert report['baseline_ids'] == ['a', 'b']
    decision.close()
    store.close()


@pytest.mark.asyncio
async def test_laya_can_change_single_passage_selection():
    decision = LayaDecision(Settings(_env_file=None, laya_enabled=True))
    decision.router = Mock()
    decision.router.predict_batch.return_value = [
        {'answers': {'relevant': {'noul': value}}} for value in [.01, .8]]
    selected, report = await decision.select('Where?', [hit('a'), hit('b')], 1)
    assert [item.chunk_id for item in selected] == ['b']
    assert report['baseline_ids'] == ['a']
    decision.close()
