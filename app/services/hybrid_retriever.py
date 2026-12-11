"""Scoped keyword/vector retrieval and normalized RRF. Req 2.1-2.7; P3-7.

Two entry points:
- ``retrieve``        legacy, unscoped, ``embedded_*`` collections only (tenant collections refused);
- ``retrieve_scoped`` Team 4C data: requires a ``RetrievalScope`` (verified workspace); vector
  search, BM25, neighbour and OKF expansion all use only that workspace's chunks. There is no
  fallback from one to the other.
"""
import asyncio
import posixpath
import re
from dataclasses import replace

from starlette.concurrency import run_in_threadpool

from app.api.ingestion import embedding_collection, tenant_embedding_collection
from app.models.schemas import RetrievalResult, SearchMode
from app.services.bm25_index import BM25Index
from app.services.vector_store import TENANT_PREFIX, RetrievalScope


_LATIN_LETTER = re.compile(r"[A-Za-z]")
_SCRIPT_LETTER = re.compile(r"[^\W\d_]")


def semantic_blind(text: str) -> bool:
    """True for text the English-only embedding model cannot judge: mostly non-Latin letters, such as a
    Hindi lecture transcript in Devanagari. (Python's ``\\w`` skips Indic vowel signs, so counting letters
    this way slightly under-counts Indic text, which only makes this test stricter.)"""
    letters = len(_SCRIPT_LETTER.findall(text or ""))
    return letters >= 20 and len(_LATIN_LETTER.findall(text)) < letters / 2


def keyword_ranked_fusion(semantic, keyword, k=60):
    """Normalized RRF of the two channels, except that a chunk the embedding model cannot judge
    (``semantic_blind``) is scored by its keyword rank alone, normalized to that single channel.

    With plain RRF a chunk must rank in BOTH channels to reach the 0.5 score threshold (only a channel's
    #1 gets there alone), so a Hindi transcript, found by keywords but invisible to the English-only
    embedder, could never be cited except for its single best keyword hit. English chunks are fused
    exactly as before.

    When the keyword channel found nothing at all (the question has no searchable word, e.g. "What is this
    document about?"), there is nothing to agree with, so the semantic ranking is normalized on its own.
    Before, only its single best chunk reached the 0.5 threshold: such questions were answered from one
    chunk, and in a workspace with several sources that chunk was often from the wrong one (T4AB-02).
    """
    fused = reciprocal_rank_fusion([semantic, keyword] if keyword else [semantic], k)
    keyword_rank = {}
    for rank, chunk in enumerate(keyword, 1):
        keyword_rank.setdefault(chunk.chunk_id, rank)
    out = []
    for chunk in fused:
        if semantic_blind(chunk.text):
            rank = keyword_rank.get(chunk.chunk_id)
            if rank is None:
                continue                      # an embedding-only hit on text the embedder cannot read
            chunk = replace(chunk, score=(1 / (k + rank)) / (1 / (k + 1)))
        out.append(chunk)
    return sorted(out, key=lambda c: (-c.score, c.chunk_id))


OVERVIEW_DOCUMENTS = 4          # sources summarised for "what is this about?"
OVERVIEW_CHUNKS_PER_DOCUMENT = 2


def _openings(searchable, ranked):
    """The first chunks (title, introduction) of each source, the best-ranked sources first. A question such
    as "What is this video about?" has no subject to search for, so the best evidence is how each source
    begins rather than whichever chunk happened to be most similar to the words "this video"."""
    best_rank = {}
    for rank, chunk in enumerate(ranked):
        best_rank.setdefault(chunk.document_id, rank)
    by_document = {}
    for chunk in searchable:
        index = chunk.metadata.get('index')
        if isinstance(index, int) and not isinstance(index, bool) and 0 <= index < OVERVIEW_CHUNKS_PER_DOCUMENT:
            by_document.setdefault(chunk.document_id, []).append(chunk)
    order = sorted(by_document, key=lambda d: (best_rank.get(d, len(ranked)), d))[:OVERVIEW_DOCUMENTS]
    out = []
    for document in order:
        for chunk in sorted(by_document[document], key=lambda c: c.metadata['index']):
            out.append(replace(chunk, score=max(chunk.score, 0.5)))
    return out


OTHER_SOURCES = 2               # further materials that may add their best passage


def _other_sources(candidates, selected):
    """The best passage of up to OTHER_SOURCES further materials that have a passage above the score threshold but
    none among the top passages. Found live (2026-12-11): a 992-passage PDF filled all five places for "What are
    ACID properties?", so a 55-passage lecture on exactly that topic was never shown to the model and never cited.
    Added after the top passages (they keep their place in the evidence); whether a citation of one is kept is
    still decided by the answer checks."""
    present = {hit.document_id for hit in selected}
    extra = []
    for hit in candidates:
        if len(extra) >= OTHER_SOURCES or not selected:
            break
        if hit.document_id not in present:
            present.add(hit.document_id)
            extra.append(hit)
    return extra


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

    def _check(self, query, config):
        if not query.strip() or len(query) > self.settings.max_query_length or config.top_k > self.settings.top_k_max:
            raise ValueError('Invalid retrieval request.')

    @staticmethod
    def _empty(decision):
        return ([], [], {"status": "no_candidates", "baseline_ids": [], "selected_ids": [], "latency_ms": 0, "scores": []}) if decision else ([], [])

    async def retrieve(self, query, config, decision=None):
        """Legacy, unscoped retrieval over embedded_* collections only."""
        self._check(query, config)
        if config.collection_filter and str(config.collection_filter).startswith(TENANT_PREFIX):
            raise ValueError('Unknown collection.')
        names = await run_in_threadpool(self.store._with_retry, 'list', self.store._client.get_collections)
        allowed = {c.name for c in names.collections}
        collection = config.collection_filter or embedding_collection(self.settings)
        if collection not in allowed:
            if config.collection_filter:
                raise ValueError('Unknown collection.')
            return self._empty(decision)
        corpus = await run_in_threadpool(self.corpus, collection)

        async def vector_params():
            info = await run_in_threadpool(self.store._with_retry, 'info', self.store._client.get_collection, collection)
            return info.config.params.vectors

        async def vector_search(vector, limit):
            return await run_in_threadpool(self.store.search_similar, vector, limit, None, collection)

        return await self._rank(query, config, decision, corpus, vector_params, vector_search, None)

    async def retrieve_scoped(self, query, config, scope, decision=None, overview=False):
        """Team 4C retrieval: only the verified workspace (and optional document subset).

        ``overview``: the question asks what the material is about as a whole; the opening chunks of the
        sources in scope are put first in the context (see ``_openings``)."""
        if not isinstance(scope, RetrievalScope):
            raise ValueError('A verified workspace scope is required.')
        self._check(query, config)
        if config.collection_filter:
            raise ValueError('collection_filter is not allowed with a workspace scope.')
        if scope.document_ids is not None and len(scope.document_ids) == 0:
            return self._empty(decision)                    # no eligible sources: query nothing
        collection = tenant_embedding_collection(self.settings)
        if not await run_in_threadpool(self.store.tenant_collection_exists, collection):
            return self._empty(decision)
        corpus = await run_in_threadpool(self.store.tenant_corpus, collection, scope,
                                         self.settings.retrieval_corpus_cap)

        async def vector_params():
            return await run_in_threadpool(self.store.tenant_vector_params, collection)

        async def vector_search(vector, limit):
            return await run_in_threadpool(self.store.search_tenant, collection, vector, limit, scope)

        return await self._rank(query, config, decision, corpus, vector_params, vector_search, scope, overview)

    async def _rank(self, query, config, decision, corpus, vector_params, vector_search, scope, overview=False):
        # Empty OKF concepts exist only as export markers. They must not be
        # treated as evidence by keyword, vector, or neighbor retrieval.
        searchable = [chunk for chunk in corpus if chunk.text.strip() and not chunk.metadata.get('okf_empty_body')]
        if scope is not None:
            searchable = [chunk for chunk in searchable if scope.allows(chunk)]
        limit = self.settings.top_k_max

        async def semantic():
            params = await vector_params()
            if getattr(params, 'size', None) != self.settings.vector_size or getattr(params, 'distance', None) != 'Cosine':
                raise ValueError('Semantic retrieval requires matching dimensions and cosine distance.')
            vector = await self.embedder.encode(query)
            results = await vector_search(vector, limit)
            return [replace(r, score=max(0., min(1., r.score))) for r in results
                    if r.text.strip() and not r.metadata.get('okf_empty_body')
                    and (scope is None or scope.allows(r))]

        async def keyword():
            return await run_in_threadpool(lambda: BM25Index(searchable).search(query, limit))

        if config.search_mode == SearchMode.HYBRID:
            ranked = keyword_ranked_fusion(*await asyncio.gather(semantic(), keyword()))
        elif config.search_mode == SearchMode.SEMANTIC:
            ranked = await semantic()
        else:
            ranked = await keyword()
        candidates = [r for r in ranked if r.score >= config.score_threshold]
        if decision:
            selected, report = await decision.select(query, candidates[:min(limit, config.top_k * 3)], config.top_k)
        else:
            selected = candidates[:config.top_k]
            if scope is not None and not overview:
                selected = selected + _other_sources(candidates[:limit], selected)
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
        if overview and scope is not None:
            openings = _openings(searchable, ranked)
            seen = {r.chunk_id for r in openings}
            context = openings + [r for r in context if r.chunk_id not in seen]
        if scope is not None:
            # Final check: nothing outside the verified scope can leave this function.
            selected = [r for r in selected if scope.allows(r)]
            context = [r for r in context if scope.allows(r)]
        return (selected, context, report) if decision else (selected, context)
