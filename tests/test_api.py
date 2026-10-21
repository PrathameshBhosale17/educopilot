"""Foundation UI/API integration. Req 1.1–1.6, 4.2–5.4, 7.1; P1–3,13–16."""
from uuid import uuid4
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app
from app.services.vector_store import VectorStoreUnavailable


@pytest.fixture
def client():
    with TestClient(create_app(Settings(_env_file=None, storage_mode='demo', vector_size=4, ollama_enabled=False))) as client:
        yield client


def test_ui_and_foundation(client):
    assert client.get('/').status_code == 200
    assert 'Smarter answers next.' in client.get('/').text
    for path in ['/static/app.js', '/static/styles.css', '/openapi.json']:
        assert client.get(path).status_code == 200
    data = client.get('/api/v1/foundation').json()
    assert data['mode'] == 'demo'
    assert data['services'] == {'qdrant': 'up', 'redis': 'up'}
    assert 'localhost' not in str(data)


def test_vector_roundtrip(client):
    path = '/api/v1/collections/test'
    chunk = {'chunk_id': 'readable-id', 'document_id': 'doc-1', 'text': '<script>alert(1)</script>', 'vector': [1,0,0,0], 'metadata': {'page': 1}}
    assert client.post(path+'/chunks', json={'chunks': [chunk]}).json() == {'stored': 1}
    # Upsert is idempotent and returns the original application chunk ID.
    assert client.post(path+'/chunks', json={'chunks': [chunk]}).status_code == 200
    results = client.post(path+'/search', json={'vector': [1,0,0,0]}).json()['results']
    assert len(results) == 1
    assert results[0]['chunk_id'] == 'readable-id'
    assert results[0]['text'] == chunk['text']
    assert client.delete(path+'/documents/doc-1').status_code == 200
    assert client.post(path+'/search', json={'vector': [1,0,0,0]}).json()['results'] == []


def test_delete_single_qdrant_chunk(client):
    path = '/api/v1/collections/delete-one'
    chunks = [{'chunk_id': cid, 'document_id': 'same-doc', 'text': cid,
               'vector': [1,0,0,0], 'metadata': {}} for cid in ('keep', 'remove')]
    assert client.post(path+'/chunks', json={'chunks': chunks}).status_code == 200
    assert client.delete(path+'/chunks/remove').json() == {'deleted': True}
    results = client.post(path+'/search', json={'vector': [1,0,0,0]}).json()['results']
    assert [item['chunk_id'] for item in results] == ['keep']


def test_sessions_and_validation(client):
    session = client.post('/api/v1/sessions').json()['session_id']
    path = '/api/v1/sessions/'+session
    assert client.post(path+'/turns', json={'query':'What is RAG?', 'answer':'Retrieval augmented generation'}).status_code == 200
    assert len(client.get(path+'/history').json()['turns']) == 1
    assert 'What is RAG?' in client.post(path+'/resolve', json={'query':'How does it work?'}).json()['resolved_query']
    assert client.post('/api/v1/sessions/'+str(uuid4())+'/turns', json={'query':'q','answer':'a'}).status_code == 404
    assert client.get('/api/v1/sessions/not-a-uuid/history').status_code == 422
    assert client.post(path+'/turns', json={'query':' ', 'answer':'answer'}).status_code == 422
    assert client.post('/api/v1/config/validate', json={'top_k':0}).status_code == 422


def test_oversized_body_rejected(client):
    response = client.post('/api/v1/sessions', content=b'x'*(16*1024*1024+1))
    assert response.status_code == 413


def test_invalid_metadata_and_vectors_do_not_create_collection(client):
    response = client.post('/api/v1/collections/invalid/chunks', json={'chunks':[
        {'chunk_id':'c','document_id':'d','text':'text','vector':[1,0,0,0],'metadata':{'document_id':'spoof'}}
    ]})
    assert response.status_code == 422
    assert not client.app.state.vectors._client.collection_exists('invalid')


def test_storage_outage_is_sanitized(client, monkeypatch):
    def fail(*args, **kwargs):
        raise VectorStoreUnavailable('internal-host-and-secret')
    monkeypatch.setattr(client.app.state.vectors, 'search_similar', fail)
    response = client.post('/api/v1/collections/test/search', json={'vector':[1,0,0,0]})
    assert response.status_code == 503
    assert 'internal-host' not in response.text


def test_documentation_has_separate_content_policy(client):
    assert 'cdn.jsdelivr.net' in client.get('/docs').headers['content-security-policy']
    assert 'unsafe-inline' not in client.get('/').headers['content-security-policy']


def test_chat_creates_session_saves_generated_answer_and_uses_history(client):
    generate = AsyncMock(return_value=('Hello from Gemma.', [], {}))
    client.app.state.generator.generate = generate
    response = client.post('/api/v1/chat', json={'query':'Hi'})
    assert response.status_code == 200
    data = response.json()
    assert data['answer'] == 'Hello from Gemma.' and data['saved']
    session = data['session_id']
    assert data['history']['turns'][0]['answer'] == data['answer']
    client.post('/api/v1/chat', json={'query':'Continue', 'session_id':session})
    assert generate.call_args.args[1].turns[0].query == 'Hi'
    assert len(client.get(f'/api/v1/sessions/{session}/history').json()['turns']) == 2


def test_chat_persists_sources_with_the_assistant_turn(client):
    from app.models.schemas import RetrievalResult
    source = RetrievalResult('chunk-1', 'doc-1', 'Measured result.', .92, {'source': 'paper.docx'})
    client.app.state.generator.generate = AsyncMock(return_value=('A grounded answer [chunk-1]', [source], {}))
    data = client.post('/api/v1/chat', json={'query': 'What changed?'}).json()
    saved = data['history']['turns'][0]['sources'][0]
    assert saved['chunk_id'] == 'chunk-1'
    assert saved['metadata']['source'] == 'paper.docx'
    history = client.get(f"/api/v1/sessions/{data['session_id']}/history").json()
    assert history['turns'][0]['sources'] == [saved]


def test_chat_failure_does_not_save_fake_answer(client):
    from app.services.ollama import LLMUnavailable
    session = client.post('/api/v1/sessions').json()['session_id']
    client.app.state.generator.generate = AsyncMock(side_effect=LLMUnavailable('Ollama unavailable.'))
    response = client.post('/api/v1/chat', json={'query':'Hi', 'session_id':session})
    assert response.status_code == 503
    assert client.get(f'/api/v1/sessions/{session}/history').json()['turns'] == []


def test_chat_validates_before_generation(client):
    generate = AsyncMock()
    client.app.state.generator.generate = generate
    assert client.post('/api/v1/chat', json={'query':' '}).status_code == 422
    assert client.post('/api/v1/chat', json={'query':'Hi','answer':'fake'}).status_code == 422
    assert client.post('/api/v1/chat', json={'query':'Hi','session_id':str(uuid4())}).status_code == 404
    generate.assert_not_called()


def test_chat_returns_answer_when_memory_is_unavailable(client, monkeypatch):
    from app.services.conversation import ConversationHistory
    unavailable = ConversationHistory(session_id=uuid4(), available=False)
    monkeypatch.setattr(client.app.state.conversations, 'create_session', lambda: unavailable)
    monkeypatch.setattr(client.app.state.conversations, 'append_turn', lambda *args: unavailable)
    client.app.state.generator.generate = AsyncMock(return_value=('Still answering.', [], {}))
    data = client.post('/api/v1/chat', json={'query':'Hello'}).json()
    assert data['answer'] == 'Still answering.'
    assert not data['saved']
