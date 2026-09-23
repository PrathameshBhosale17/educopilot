"""Foundation UI/API integration. Req 1.1–1.6, 4.2–5.4, 7.1; P1–3,13–16."""
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app
from app.services.vector_store import VectorStoreUnavailable


@pytest.fixture
def client():
    with TestClient(create_app(Settings(_env_file=None, storage_mode='demo', vector_size=4))) as client:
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
