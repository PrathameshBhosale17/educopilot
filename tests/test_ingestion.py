import io
import json
import zipfile
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from app.core.config import Settings
from app.main import create_app
from app.api.ingestion import chunk_text, extract, embed
from app.services.chunking import contextual_chunks


def test_chunk_coverage():
    text = ''.join(str(i % 10) for i in range(1600))
    chunks = chunk_text(text)
    assert all(len(c) <= 500 for c in chunks)
    assert chunks[0] + ''.join(c[60:] for c in chunks[1:]) == text


def test_contextual_chunks_never_returns_blank_text():
    settings = Settings(_env_file=None)
    assert contextual_chunks('', settings) == []
    assert contextual_chunks(' \n\t ', settings, keep_small=True) == []
    chunks = contextual_chunks('# Heading\n\nUseful text\n', settings)
    assert chunks and all(c.text.strip() and c.embedding_text.strip() for c in chunks)


@pytest.mark.asyncio
async def test_embed_rejects_blank_input_before_http_call():
    with pytest.raises(ValueError, match='non-empty'):
        await embed([''], Settings(_env_file=None, ollama_enabled=False))


def test_word_extraction():
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as z:
        z.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello Word</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
    assert extract(data.getvalue(), 'test.docx') == 'Hello Word\nTable cell'
    with pytest.raises(ValueError):
        extract(b'bad', 'bad.docx')
    with pytest.raises(ValueError):
        extract(b'old word', 'old.doc')


def test_ingestion_storage_and_retry(monkeypatch, tmp_path):
    fake = AsyncMock(side_effect=lambda texts, settings: [[1., 0., 0., 0.] for text in texts])
    monkeypatch.setattr('app.api.ingestion.embed', fake)
    settings = Settings(_env_file=None, vector_size=4, ollama_enabled=False, qdrant_local_path=str(tmp_path/'qdrant'))
    with TestClient(create_app(settings)) as client:
        assert client.get('/api/v1/documents/storage').json()['points'] == []
        for _ in range(2):
            response = client.post('/api/v1/documents/ingest?filename=test.txt', content='Test text. '*100)
            events = [json.loads(line) for line in response.text.splitlines()]
            assert events[0]['type'] == 'chunks'
            assert events[-1]['type'] == 'stored'
        storage = client.get('/api/v1/documents/storage').json()
        assert storage['count'] == len(events[0]['chunks'])
        assert storage['points'][0]['vector'] == [1., 0., 0., 0.]
        assert storage['persistent']
        count = storage['count']
        monkeypatch.setattr('app.api.ingestion.embed', AsyncMock(side_effect=ValueError('Model missing')))
        events = [json.loads(line) for line in client.post('/api/v1/documents/ingest', content='Different text').text.splitlines()]
        assert events[-1] == {'type':'error','message':'Model missing'}
        assert client.get('/api/v1/documents/storage').json()['count'] == count
        assert client.post('/api/v1/documents/ingest', content=' ').status_code == 422
    with TestClient(create_app(settings)) as client:
        assert client.get('/api/v1/documents/storage').json()['count'] == count


def test_similarity_ranks_real_stored_vectors_without_saving_questions(monkeypatch, tmp_path):
    from app.api.ingestion import embedding_collection
    from app.services.vector_store import ChunkPayload
    from app.services.vector_store import VectorStoreUnavailable
    settings = Settings(_env_file=None, storage_mode='local', vector_size=4, ollama_enabled=False, qdrant_local_path=str(tmp_path/'qdrant'))
    fake = AsyncMock(return_value=[[1., 0., 0., 0.]])
    monkeypatch.setattr('app.api.ingestion.embed', fake)
    with TestClient(create_app(settings)) as client:
        path = '/api/v1/documents/similarity'
        assert client.post(path, json={'query':'question'}).json()['results'] == []
        fake.assert_not_called()
        store = client.app.state.vectors
        collection = embedding_collection(settings)
        store.ensure_collection(collection)
        store.upsert_batch([
            ChunkPayload('near', 'doc', 'Relevant statement', [1.,0.,0.,0.], {'source':'notes.txt','index':0}),
            ChunkPayload('orthogonal', 'doc', 'Unrelated statement', [0.,1.,0.,0.], {'source':'notes.txt','index':1}),
            ChunkPayload('opposite', 'doc', 'Opposite direction', [-1.,0.,0.,0.], {'source':'notes.txt','index':2}),
        ], collection)
        data = client.post(path, json={'query':'question','top_k':3}).json()
        assert [r['chunk_id'] for r in data['results']] == ['near','orthogonal','opposite']
        assert [r['score'] for r in data['results']] == pytest.approx([1,0,-1])
        assert data['metric'] == 'Cosine'
        assert len(client.post(path, json={'query':'question','minimum_score':.5}).json()['results']) == 1
        assert len(client.post(path, json={'query':'question','top_k':1}).json()['results']) == 1
        assert client.get('/api/v1/documents/storage').json()['count'] == 3
        assert client.get('/api/v1/foundation').json()['persistent']
        for body in [{'query':' '}, {'query':'x','top_k':0}, {'query':'x','minimum_score':2}]:
            assert client.post(path, json=body).status_code == 422
        monkeypatch.setattr('app.api.ingestion.embed', AsyncMock(side_effect=ValueError('Model missing')))
        assert client.post(path, json={'query':'question'}).json()['detail'] == 'Model missing'
        def fail(*args, **kwargs):
            raise VectorStoreUnavailable('private-host')
        monkeypatch.setattr(store, '_with_retry', fail)
        response = client.post(path, json={'query':'question'})
        assert response.status_code == 503
        assert 'private-host' not in response.text
