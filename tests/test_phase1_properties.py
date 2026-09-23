"""Phase 1 exit properties 1–3, 13–14, with real local Qdrant and Redis emulation.
Req 1.1–1.6, 4.2–5.4. These supplement mocks with persistence invariants.
"""
import time
from concurrent.futures import ThreadPoolExecutor
from itertools import repeat
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fakeredis import FakeRedis, FakeServer
from hypothesis import given, settings as hypothesis_settings, strategies as st
from qdrant_client import QdrantClient

from app.core.config import Settings
from app.services.conversation import ConversationManager
from app.services.vector_store import ChunkPayload, ChunkValidationError, VectorStoreManager


def settings(**kwargs):
    return Settings(_env_file=None, vector_size=4, **kwargs)


def chunk(identity="chunk-1", doc="doc-1", text="A source chunk", metadata=None):
    return ChunkPayload(identity, doc, text, [1., 0., 0., 0.], metadata or {})


@given(st.integers(min_value=1, max_value=30))
def test_property_1_bounded_iterator_consumption(cap):
    manager = VectorStoreManager(MagicMock(), settings(vector_store_batch_cap=cap))
    consumed = 0
    def infinite_chunks():
        nonlocal consumed
        for item in repeat(chunk()):
            consumed += 1
            yield item
    with pytest.raises(ChunkValidationError):
        manager.upsert_batch(infinite_chunks())
    assert consumed == cap + 1
    manager._client.upsert.assert_not_called()


@given(st.text(alphabet=st.characters(blacklist_categories=('Cs',)), min_size=21, max_size=100))
def test_property_2_invalid_payload_never_written(text):
    client = MagicMock()
    manager = VectorStoreManager(client, settings(max_chunk_text_length=20))
    with pytest.raises(ChunkValidationError):
        manager.upsert_batch([chunk(), chunk(text=text)])
    client.upsert.assert_not_called()


@given(st.text(alphabet='abcdefghijklmnopqrstuvwxyz0123456789', min_size=1, max_size=30))
@hypothesis_settings(max_examples=20, deadline=None)
def test_property_3_collection_and_document_isolation(document):
    client = QdrantClient(':memory:')
    manager = VectorStoreManager(client, settings())
    for name in ['alpha', 'beta']:
        manager.ensure_collection(name)
        manager.upsert_batch([chunk(doc=document), chunk('second', 'other-'+document)], name)
    results = manager.search_similar([1., 0., 0., 0.], 5, collection_name='alpha', document_id=document)
    assert [(r.chunk_id, r.document_id) for r in results] == [('chunk-1', document)]
    manager.delete_by_document(document, 'alpha')
    assert len(manager.search_similar([1., 0., 0., 0.], 5, collection_name='alpha')) == 1
    assert len(manager.search_similar([1., 0., 0., 0.], 5, collection_name='beta')) == 2
    manager.close()


@given(st.lists(st.text(alphabet='abcdefg ', min_size=1, max_size=20).filter(str.strip), min_size=1, max_size=20))
@hypothesis_settings(max_examples=25, deadline=None)
def test_property_13_memory_is_ordered_bounded_isolated(turns):
    client = FakeRedis(decode_responses=True)
    manager = ConversationManager(client, settings(conversation_max_turns=3, conversation_summary_max_chars=100))
    a, b = manager.create_session(), manager.create_session()
    for query in turns:
        result = manager.append_turn(a.session_id, query, 'stored answer')
        assert result.available
    history = manager.get_history(a.session_id)
    assert [t.query for t in history.turns] == [q.strip() for q in turns[-3:]]
    assert len(history.summary) <= 100
    assert bool(history.summary) == (len(turns) > 3)
    assert manager.get_history(b.session_id).turns == []
    assert 0 < client.ttl(f'session:{a.session_id}') <= 1800


def test_property_14_redis_outage_degrades_every_operation():
    server = FakeServer()
    manager = ConversationManager(FakeRedis(server=server), settings())
    session = manager.create_session()
    manager.append_turn(session.session_id, 'What is RAG?', 'Retrieval and generation.')
    server.connected = False
    assert not manager.get_history(session.session_id).available
    assert not manager.append_turn(session.session_id, 'Why?', 'Because.').available
    assert manager.resolve_followup('How does it work?', session.session_id) == 'How does it work?'
    assert not manager.create_session().available


def test_expiry_and_reset_do_not_resurrect_sessions():
    client = FakeRedis(decode_responses=True)
    manager = ConversationManager(client, settings(session_ttl_seconds=30))
    session = manager.create_session()
    key = f'session:{session.session_id}'
    client.expire(key, 1)
    manager.append_turn(session.session_id, 'question', 'answer')
    assert client.ttl(key) > 25
    client.pexpire(key, 1)
    time.sleep(.02)
    assert not manager.get_history(session.session_id).exists
    assert not manager.append_turn(session.session_id, 'question', 'answer').exists
    assert not client.exists(key)


def test_followup_uses_only_its_session():
    manager = ConversationManager(FakeRedis(), settings())
    a, b = manager.create_session(), manager.create_session()
    manager.append_turn(a.session_id, 'What is RAG?', 'Retrieval and generation.')
    assert 'What is RAG?' in manager.resolve_followup('How does it work?', a.session_id)
    assert manager.resolve_followup('How does it work?', b.session_id) == 'How does it work?'
    assert manager.resolve_followup('Define vectors', a.session_id) == 'Define vectors'
    with pytest.raises(ValueError):
        manager.get_history('session:another-user')
    assert not manager.append_turn(uuid4(), 'query', 'answer').exists


def test_concurrent_appends_do_not_overwrite_accepted_turns():
    manager = ConversationManager(FakeRedis(), settings(conversation_max_turns=50))
    session = manager.create_session()
    def append(i):
        return i, manager.append_turn(session.session_id, f'query-{i}', 'answer')
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(append, range(20)))
    accepted = {f'query-{i}' for i, result in results if result.available}
    assert accepted
    assert {t.query for t in manager.get_history(session.session_id).turns} == accepted


@pytest.mark.parametrize('metadata', [{'bad': object()}, {'bad': float('nan')}, {'bad': {1: 'numeric key'}}, {'chunk_id': 'spoof'}])
def test_malformed_metadata_rejected(metadata):
    manager = VectorStoreManager(MagicMock(), settings())
    with pytest.raises(ChunkValidationError):
        manager.upsert_chunk(chunk(metadata=metadata))


@pytest.mark.parametrize('value', [float('nan'), float('inf'), True, '1'])
def test_nonfinite_or_untyped_vectors_rejected(value):
    manager = VectorStoreManager(MagicMock(), settings())
    with pytest.raises(ValueError):
        manager.search_similar([value, 0, 0, 0], 1)


def test_thousand_chunk_batch_persists_within_ten_seconds():
    manager = VectorStoreManager(QdrantClient(':memory:'), settings())
    manager.ensure_collection()
    start = time.monotonic()
    assert manager.upsert_batch([chunk(str(i)) for i in range(1000)]) == 1000
    assert time.monotonic() - start < 10
    assert manager._client.count('documents').count == 1000
    manager.close()


def test_existing_collection_dimension_mismatch_rejected_without_data_loss():
    client = QdrantClient(':memory:')
    manager = VectorStoreManager(client, settings())
    manager.ensure_collection()
    manager.upsert_chunk(chunk())
    incompatible = VectorStoreManager(client, Settings(_env_file=None, vector_size=8))
    with pytest.raises(ChunkValidationError):
        incompatible.ensure_collection()
    assert client.count('documents').count == 1
    manager.close()
