"""Free local OKF import/export over the existing Ollama/Qdrant pipeline."""
import hashlib
import json
from collections import defaultdict

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.api.ingestion import embed, embedding_collection
from app.services.okf import read_bundle, write_bundle
from app.services.vector_store import ChunkPayload, _validate_chunk
from app.services.chunking import contextual_chunks, profile

router = APIRouter(prefix='/api/v1/okf', tags=['Open Knowledge Format'])


@router.post('/ingest')
async def ingest(request: Request, filename: str = 'knowledge.zip'):
    settings = request.app.state.settings
    concepts = await run_in_threadpool(read_bundle, await request.body(), filename)
    bundle_id = hashlib.sha256(json.dumps(concepts, sort_keys=True).encode()).hexdigest()[:24]
    items, embedding_texts = [], []
    for concept in concepts:
        body = concept['body']
        parts = contextual_chunks(body, settings, title=concept['frontmatter'].get('title', concept['path']),
                                  concept_type=concept['frontmatter']['type'], keep_small=True)
        document_id = hashlib.sha256((bundle_id + concept['path'] + profile(settings)).encode()).hexdigest()[:32]
        # Preserve an empty OKF concept for lossless export without ever
        # producing a blank embedding or Qdrant payload.
        if not parts:
            metadata = {'source': concept['path'], 'index': 0, 'model': settings.embedding_model,
                        'okf_bundle': bundle_id, 'okf_path': concept['path'],
                        'okf_frontmatter': concept['frontmatter'], 'okf_empty_body': True}
            items.append((f'{document_id}:0', document_id, '(empty concept)', metadata))
            embedding_texts.append(f"{concept['frontmatter'].get('title', concept['path'])} | {concept['frontmatter']['type']} | empty concept")
            continue
        for index, part in enumerate(parts):
            text = part.text
            metadata = {'source': concept['path'], 'index': index, 'model': settings.embedding_model,
                        'okf_bundle': bundle_id, 'okf_path': concept['path'],
                        'okf_frontmatter': concept['frontmatter'], 'okf_empty_body': False,
                        **part.metadata()}
            items.append((f'{document_id}:{index}', document_id, text, metadata))
            embedding_texts.append(part.embedding_text)
    if len(items) > settings.vector_store_batch_cap:
        raise ValueError('Bundle exceeds the configured chunk cap.')
    # Validate metadata before any embedding work or persistence.
    for cid, did, text, metadata in items:
        _validate_chunk(ChunkPayload(cid, did, text, [0.] * settings.vector_size, metadata), settings)
    collection = embedding_collection(settings)
    manager = request.app.state.vectors

    async def events():
        def event(kind, **values):
            return json.dumps({'type': kind, **values}) + '\n'
        yield event('chunks', document_id=bundle_id, collection=collection,
                    model=settings.embedding_model, chunks=[i[2] for i in items], chunk_metadata=[i[3] for i in items])
        payloads = []
        try:
            for start in range(0, len(items), 16):
                batch = items[start:start + 16]
                vectors = await embed(embedding_texts[start:start + 16], settings)
                for (cid, did, text, metadata), vector in zip(batch, vectors):
                    payloads.append(ChunkPayload(cid, did, text, vector, metadata))
                yield event('progress', embedded=len(payloads), total=len(items))
            await run_in_threadpool(manager.ensure_collection, collection)
            stored = await run_in_threadpool(manager.upsert_batch, payloads, collection)
            yield event('stored', stored=stored, collection=collection, document_id=bundle_id, bundle_id=bundle_id)
        except Exception:
            yield event('error', message='OKF embedding or storage failed. Check Ollama and Qdrant; retrying is safe.')
    return StreamingResponse(events(), media_type='application/x-ndjson')


@router.get('/bundles')
async def bundles(request: Request):
    corpus = await get_corpus(request)
    return {'bundles': sorted({c.metadata['okf_bundle'] for c in corpus if 'okf_bundle' in c.metadata})}


async def get_corpus(request):
    retriever = request.app.state.retriever
    collection = embedding_collection(request.app.state.settings)
    names = await run_in_threadpool(retriever.store._client.get_collections)
    if collection not in {c.name for c in names.collections}:
        return []
    return await run_in_threadpool(retriever.corpus, collection)


@router.get('/bundles/{bundle_id}/export')
async def export(bundle_id: str, request: Request):
    groups = defaultdict(list)
    for chunk in await get_corpus(request):
        if chunk.metadata.get('okf_bundle') == bundle_id:
            groups[chunk.metadata['okf_path']].append(chunk)
    if not groups:
        raise HTTPException(404, 'Knowledge bundle not found.')
    concepts = []
    for path, chunks in sorted(groups.items()):
        chunks.sort(key=lambda c: c.metadata['index'])
        body = ''.join(c.metadata.get('okf_whitespace', c.text) for c in chunks)
        concepts.append({'path': path, 'frontmatter': chunks[0].metadata['okf_frontmatter'],
                         'body': '' if chunks[0].metadata.get('okf_empty_body') else body})
    return Response(await run_in_threadpool(write_bundle, concepts), media_type='application/zip',
                    headers={'Content-Disposition': 'attachment; filename="knowledge.zip"'})
