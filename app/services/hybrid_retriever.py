"""Scoped keyword/vector retrieval and normalized RRF. Req 2.1-2.7; P3-7."""
import asyncio
import posixpath
import re
from dataclasses import replace

from starlette.concurrency import run_in_threadpool

from app.api.ingestion import embedding_collection
from app.models.schemas import RetrievalResult, SearchMode
from app.services.bm25_index import BM25Index


def reciprocal_rank_fusion(rankings, k=60):
    scores, chunks = {}, {}
    for ranking in rankings:
        seen = set()
        for rank, chunk in enumerate(ranking, 1):
            key = chunk.chunk_id
            if key in seen:
                continue
            seen.add(key)
            chunks[key] = chunk
            scores[key] = scores.get(key, 0) + 1 / (k + rank)
    maximum = len(rankings) / (k + 1)
    return [replace(chunks[key], score=score / maximum)
            for key, score in sorted(scores.items(), key=lambda item: (-item[1], item[0]))]


class HybridRetriever:
    def __init__(self, store, embedder, settings):
        self.store, self.embedder, self.settings = store, embedder, settings

    def corpus(self, collection):
        chunks, offset = [], None
        while True:
            points, offset = self.store._with_retry('scroll', self.store._client.scroll,
                collection_name=collection, offset=offset, limit=256,
                with_payload=True, with_vectors=False)
            for point in points:
                payload = dict(point.payload or {})
                chunks.append(RetrievalResult(str(payload.pop('chunk_id', point.id)),
                    str(payload.pop('document_id', '')), payload.pop('text', ''), 0, payload))
            if len(chunks) > self.settings.retrieval_corpus_cap:
                raise ValueError('Collection exceeds configured retrieval corpus cap.')
            if offset is None:
                return chunks

    async def retrieve(self, query, config, decision=None):
        if not query.strip() or len(query) > self.settings.max_query_length or config.top_k > self.settings.top_k_max:
            raise ValueError('Invalid retrieval request.')
        names = await run_in_threadpool(self.store._with_retry, 'list', self.store._client.get_collections)
        allowed = {c.name for c in names.collections}
        collection = config.collection_filter or embedding_collection(self.settings)
        if collection not in allowed:
            if config.collection_filter:
                raise ValueError('Unknown collection.')
            return ([], [], {"status": "no_candidates", "baseline_ids": [], "selected_ids": [], "latency_ms": 0, "scores": []}) if decision else ([], [])
        corpus = await run_in_threadpool(self.corpus, collection)
        # Empty OKF concepts exist only as export markers. They must not be
        # treated as evidence by keyword, vector, or neighbor retrieval.
        searchable = [chunk for chunk in corpus if chunk.text.strip() and not chunk.metadata.get('okf_empty_body')]
        limit = self.settings.top_k_max

        async def semantic():
            info = await run_in_threadpool(self.store._with_retry, 'info', self.store._client.get_collection, collection)
            params = info.config.params.vectors
            if getattr(params, 'size', None) != self.settings.vector_size or getattr(params, 'distance', None) != 'Cosine':
                raise ValueError('Semantic retrieval requires matching dimensions and cosine distance.')
            vector = await self.embedder.encode(query)
            results = await run_in_threadpool(self.store.search_similar, vector, limit, None, collection)
            return [replace(r, score=max(0., min(1., r.score))) for r in results
                    if r.text.strip() and not r.metadata.get('okf_empty_body')]

        async def keyword():
            return await run_in_threadpool(lambda: BM25Index(searchable).search(query, limit))

        if config.search_mode == SearchMode.HYBRID:
            ranked = reciprocal_rank_fusion(await asyncio.gather(semantic(), keyword()))
        elif config.search_mode == SearchMode.SEMANTIC:
            ranked = await semantic()
        else:
            ranked = await keyword()
        candidates = [r for r in ranked if r.score >= config.score_threshold]
        if decision:
            selected, report = await decision.select(query, candidates[:min(limit, config.top_k * 3)], config.top_k)
        else:
            selected = candidates[:config.top_k]
        context = list(selected)
        seen = {r.chunk_id for r in context}
        for hit in selected:
            index = hit.metadata.get('index')
            if not isinstance(index, int):
                continue
            for chunk in searchable:
                neighbor = chunk.metadata.get('index')
                if (chunk.document_id == hit.document_id and isinstance(neighbor, int)
                        and abs(neighbor - index) <= config.window_size and chunk.chunk_id not in seen):
                    context.append(replace(chunk, score=hit.score))
                    seen.add(chunk.chunk_id)
        # One-hop OKF relationships stay inside the same bundle; never fetch
        # URLs or execute resources. Broken links are permitted by the spec.
        for hit in list(context):
            bundle = hit.metadata.get('okf_bundle')
            path = hit.metadata.get('okf_path')
            if not bundle or not path:
                continue
            targets = set()
            for target in re.findall(r'\]\(([^\s)]+)\)', hit.text):
                target = target.split('#', 1)[0]
                if ':' in target or not target.endswith('.md'):
                    continue
                resolved = posixpath.normpath(target.lstrip('/') if target.startswith('/')
                                             else posixpath.join(posixpath.dirname(path), target))
                if not resolved.startswith('../'):
                    targets.add(resolved)
            for chunk in searchable:
                if (chunk.metadata.get('okf_bundle') == bundle and chunk.metadata.get('okf_path') in targets
                        and chunk.chunk_id not in seen):
                    context.append(replace(chunk, score=hit.score))
                    seen.add(chunk.chunk_id)
        return (selected, context, report) if decision else (selected, context)
