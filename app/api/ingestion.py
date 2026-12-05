"""Streaming extraction, embedding, and inspectable Qdrant storage."""
import hashlib
import io
import json
import math
import time
import zipfile
from xml.etree import ElementTree

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field

from app.services.vector_store import ChunkPayload
from app.services.chunking import contextual_chunks, profile

router = APIRouter(prefix="/api/v1/documents", tags=["Document ingestion"])


def embedding_collection(settings):
    identity = settings.embedding_model + ':' + profile(settings)
    return 'embedded_' + hashlib.sha256(identity.encode()).hexdigest()[:12] + '_' + str(settings.vector_size)


def tenant_embedding_collection(settings):
    """Team 4C (workspace-scoped) chunks for the same embedding model/profile. Only the
    VectorStoreManager *tenant* methods may touch it; legacy paths are refused."""
    return 'tenant_' + embedding_collection(settings)[len('embedded_'):]


class SimilarityInput(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    query: str = Field(min_length=1, max_length=2000)
    top_k: int = Field(default=5, ge=1, le=50)
    minimum_score: float = Field(default=-1, ge=-1, le=1)


@router.post('/similarity')
async def similarity(body: SimilarityInput, request: Request):
    started = time.perf_counter()
    settings = request.app.state.settings
    query = body.query.strip()
    if not query or len(query) > settings.max_query_length:
        raise HTTPException(422, 'Enter a nonblank question or statement within the query limit.')
    if body.top_k > settings.top_k_max:
        raise HTTPException(422, f'Top K must be at most {settings.top_k_max}.')
    manager = request.app.state.vectors
    collection = embedding_collection(settings)
    names = await run_in_threadpool(manager._with_retry, 'list', manager._client.get_collections)
    response = {'query': query, 'collection': collection, 'model': settings.embedding_model,
                'metric': 'Cosine', 'results': [], 'elapsed_ms': 0}
    if collection not in {c.name for c in names.collections}:
        return {**response, 'message': 'Add text or upload a document first. No embeddings are stored for this model yet.'}
    info = await run_in_threadpool(manager._with_retry, 'info', manager._client.get_collection, collection)
    if info.config.params.vectors.distance.value != 'Cosine':
        raise HTTPException(422, 'This collection does not use cosine distance. Use a cosine collection for similarity scores.')
    try:
        vectors = await embed([query], settings)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (httpx.HTTPError, KeyError, TypeError) as exc:
        raise HTTPException(503, 'Cannot generate query embeddings. Check Ollama is running and the embedding model is installed.') from exc
    results = await run_in_threadpool(manager.search_similar, vectors[0], body.top_k, None, collection)
    return {**response, 'results': [r for r in results if r.score >= body.minimum_score],
            'elapsed_ms': round((time.perf_counter() - started) * 1000)}


def extract(data: bytes, filename: str, settings=None) -> str:
    from app.services.media import is_media_file, extract_media
    if is_media_file(filename):
        if settings is None:
            from app.core.config import get_settings
            settings = get_settings()
        text = extract_media(data, filename, settings)  # PDF/image/video -> text
        if not text.strip():
            raise ValueError("No readable content found in the input.")
        if len(text) > 200_000:
            raise ValueError("Maximum extracted text length is 200,000 characters.")
        return text.strip()
    if len(data) > 8 * 1024 * 1024:
        raise ValueError("Maximum file size is 8 MiB.")
    if filename.lower().endswith('.docx'):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entry = archive.getinfo('word/document.xml')
                if entry.file_size > 8 * 1024 * 1024:
                    raise ValueError("Expanded document exceeds 8 MiB.")
                xml = archive.read(entry)
            if b'<!DOCTYPE' in xml.upper() or b'<!ENTITY' in xml.upper():
                raise ValueError("Unsupported XML declarations.")
            root = ElementTree.fromstring(xml)
            ns = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
            text = '\n'.join(''.join(node.text or '' for node in p.iter(ns + 't'))
                             for p in root.iter(ns + 'p'))
        except (zipfile.BadZipFile, KeyError, ElementTree.ParseError) as exc:
            raise ValueError("Invalid Word document. Upload a valid .docx file.") from exc
    elif filename.lower().endswith('.txt'):
        try:
            text = data.decode('utf-8-sig')
        except UnicodeDecodeError as exc:
            raise ValueError("Text files must use UTF-8 encoding.") from exc
    else:
        raise ValueError("Use .docx or .txt; convert older .doc files to .docx first.")
    if not text.strip():
        raise ValueError("No readable text found in the input.")
    if len(text) > 200_000:
        raise ValueError("Maximum extracted text length is 200,000 characters.")
    return text.strip()


def chunk_text(text: str, size: int = 500, overlap: int = 60) -> list[str]:
    if not 0 <= overlap < size:
        raise ValueError("Invalid chunk overlap.")
    chunks = []
    start = 0
    while start < len(text):
        end = min(start + size, len(text))
        if end < len(text):
            boundary = text.rfind(' ', start + size // 2, end)
            if boundary > start:
                end = boundary
        part = text[start:end].strip()
        if part:
            chunks.append(part)
        if end == len(text):
            break
        start = max(start + 1, end - overlap)
    return chunks


async def embed(texts, settings):
    """Generate embeddings for a list of texts.

    When ``settings.embed_api_url`` is set the request is forwarded to the
    remote Qwen3-Embedding-8B API running on Google Colab's GPU.  When it is
    *not* set the existing Ollama path is used (local / dev only).

    In both cases the returned vectors are validated against
    ``settings.vector_size``; a mismatch raises ``ValueError`` so the caller
    learns about a misconfiguration immediately rather than silently storing
    wrong-dimension vectors.
    """
    if not texts or any(not isinstance(text, str) or not text.strip() for text in texts):
        raise ValueError("Embedding text must be a non-empty string.")

    if settings.embed_api_url:
        # ------------------------------------------------------------------ #
        # Remote path: Qwen3-Embedding-8B API on Google Colab GPU            #
        # ------------------------------------------------------------------ #
        url = settings.embed_api_url.rstrip("/") + "/embed"
        headers = {"Content-Type": "application/json"}
        if settings.embed_api_key:
            headers["Authorization"] = f"Bearer {settings.embed_api_key}"

        try:
            async with httpx.AsyncClient(
                timeout=settings.embed_api_timeout_seconds,
                trust_env=False,
            ) as client:
                response = await client.post(url, json={"texts": texts}, headers=headers)
        except httpx.TimeoutException as exc:
            raise httpx.HTTPError(
                f"Remote embedding API timed out after {settings.embed_api_timeout_seconds}s. "
                "Ensure the Colab notebook is running and the EMBED_API_URL is reachable."
            ) from exc
        except httpx.ConnectError as exc:
            raise httpx.HTTPError(
                "Cannot connect to the remote embedding API. "
                "Start the Colab notebook and update EMBED_API_URL."
            ) from exc

        if response.status_code == 401:
            raise ValueError("Remote embedding API returned 401 Unauthorized. Check EMBED_API_KEY.")
        if response.status_code == 422:
            raise ValueError("Remote embedding API rejected the input (422). Reduce batch size or check text content.")
        if response.is_error:
            print("Embedding API error:", response.status_code)
            print("Embedding API response:", response.text[:2000])

            response.raise_for_status()

        try:
            data = response.json()
            # Accept both {"embeddings": [...]} and {"vectors": [...]} shapes
            vectors = data.get("embeddings") or data.get("vectors")
            if not isinstance(vectors, list):
                raise KeyError("missing 'embeddings' or 'vectors' key")
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(
                "Remote embedding API returned an unexpected response shape. "
                "Expected JSON with an 'embeddings' or 'vectors' key."
            ) from exc

    else:
        # ------------------------------------------------------------------ #
        # Local path: Ollama (all-MiniLM or any locally-served model)        #
        # ------------------------------------------------------------------ #
        async with httpx.AsyncClient(timeout=settings.ollama_timeout_seconds, trust_env=False) as client:
            url = settings.ollama_url.rstrip("/")
            response = await client.post(url + "/api/embed", json={
                "model": settings.embedding_model, "input": texts, "truncate": False})
            if response.status_code == 404:
                raise ValueError(f"Embedding model missing. Run: ollama pull {settings.embedding_model}")
            if response.status_code == 400:
                raise ValueError("Embedding input exceeds the model context. Use a model with a larger context.")
            response.raise_for_status()
            vectors = response.json()["embeddings"]

    # ------------------------------------------------------------------ #
    # Validate dimension against VECTOR_SIZE regardless of which path     #
    # was used, so mismatches are caught early rather than at Qdrant.    #
    # ------------------------------------------------------------------ #
    if len(vectors) != len(texts) or any(
        len(v) != settings.vector_size or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in v)
        for v in vectors
    ):
        raise ValueError(
            f"Embedding dimensions do not match VECTOR_SIZE ({settings.vector_size}); "
            "check model configuration and ensure VECTOR_SIZE is set to 4096 for Qwen3-Embedding-8B."
        )
    return vectors


@router.post('/ingest')
async def ingest(request: Request, filename: str = 'pasted-text.txt'):
    if len(filename) > 200:
        raise HTTPException(422, 'Filename must be at most 200 characters.')
    settings = request.app.state.settings
    try:
        text = await run_in_threadpool(extract, await request.body(), filename, settings)
        parts = contextual_chunks(text, settings, title=filename)
        if not parts:
            raise ValueError('No non-empty chunks could be created from the input.')
        chunks = [part.text for part in parts]
        if len(chunks) > settings.vector_store_batch_cap:
            raise ValueError('Too many chunks. Split this document into smaller files.')
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    digest = hashlib.sha256((settings.embedding_model + '\0' + profile(settings) + '\0' + filename + '\0' + text).encode()).hexdigest()
    document_id = digest[:32]
    collection = embedding_collection(settings)
    manager = request.app.state.vectors

    async def events():
        def event(kind, **values):
            return json.dumps({'type': kind, **values}) + '\n'
        yield event('chunks', document_id=document_id, collection=collection,
                    model=settings.embedding_model, chunks=chunks, chunk_metadata=[part.metadata() for part in parts])
        payloads = []
        try:
            for start in range(0, len(chunks), 16):
                vectors = await embed([part.embedding_text for part in parts[start:start + 16]], settings)
                for index, vector in enumerate(vectors, start):
                    payloads.append(ChunkPayload(f'{document_id}:{index}', document_id, chunks[index], vector,
                                                {'source': filename, 'index': index, 'model': settings.embedding_model,
                                                 **parts[index].metadata()}))
                yield event('progress', embedded=len(payloads), total=len(chunks))
            await run_in_threadpool(manager.ensure_collection, collection)
            stored = await run_in_threadpool(manager.upsert_batch, payloads, collection)
            yield event('stored', stored=stored, collection=collection, document_id=document_id)
        except ValueError as exc:
            yield event('error', message=str(exc))
        # except Exception:
        #     yield event('error', message='Embedding or storage failed. Check Ollama and Qdrant, then retry. A storage failure may leave points; retrying is safe.')
        except Exception as exc:
            import traceback
            traceback.print_exc()
            yield event('error', message=f'{type(exc).__name__}: {exc}')
    return StreamingResponse(events(), media_type='application/x-ndjson')


@router.get('/storage')
def storage(request: Request, collection: str | None = None, offset: str | None = None):
    manager = request.app.state.vectors
    client = manager._client
    names = sorted(c.name for c in manager._with_retry('list', client.get_collections).collections if c.name.startswith('embedded_'))
    result = {'collections': names, 'points': [], 'next_offset': None,
              'persistent': request.app.state.settings.storage_mode != 'demo' or bool(request.app.state.settings.qdrant_local_path)}
    if not names:
        return result
    collection = collection or names[0]
    if collection not in names:
        raise HTTPException(404, 'Collection not found.')
    points, next_offset = manager._with_retry('browse', client.scroll, collection_name=collection,
                                            offset=offset, limit=50, with_payload=True, with_vectors=True)
    info = manager._with_retry('info', client.get_collection, collection)
    result.update(collection=collection, count=info.points_count, dimensions=info.config.params.vectors.size,
                  next_offset=str(next_offset) if next_offset is not None else None,
                  points=[{'id': str(p.id), 'payload': p.payload, 'vector': p.vector} for p in points])
    return result
