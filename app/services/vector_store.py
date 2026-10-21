"""Qdrant-backed vector store manager.

Requirement IDs: 1.1-1.6 (upsert single/batch, delete by document, similarity
search, collection partitioning, retry/backoff resilience).

Properties:
- 1: A batch upsert request never persists more than
  `settings.vector_store_batch_cap` (1000) points server-side, regardless of
  how many points the caller claims to send.
- 2: Chunk payloads that violate validation (oversized text, malformed /
  oversized metadata) are rejected before any Qdrant write is attempted.
- 3: All Qdrant filtering is built exclusively from `qdrant-client`'s typed
  `Filter`/`FieldCondition` objects -- never from raw string concatenation.

Security controls (Phase 1, plan.md):
- Qdrant payload fields are typed/validated on write -- oversized text or
  malformed metadata is rejected before persistence.
- Batch insert size hard-capped at 1000 server-side regardless of client
  claims, to bound worst-case latency/memory (DoS resistance).
- No raw user text is used to build Qdrant filter expressions; only typed
  `Filter`/`FieldCondition` objects are used.
- Calls to Qdrant are wrapped in a 3x exponential-backoff retry; on
  exhaustion a `VectorStoreUnavailable` exception is raised rather than
  letting a raw client/network exception propagate (avoids leaking
  internal connection details to callers).
"""

from __future__ import annotations

import logging
import time
import math
import re
from itertools import islice
from uuid import uuid5, NAMESPACE_URL
from grpc import RpcError, StatusCode
from dataclasses import dataclass
from typing import Any, Iterable

from qdrant_client import QdrantClient
from qdrant_client.http.exceptions import ResponseHandlingException, UnexpectedResponse
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    MatchValue,
    PointStruct,
    VectorParams,
)

from app.core.config import Settings, get_settings
from app.models.schemas import RetrievalResult

logger = logging.getLogger(__name__)

# Qdrant/httpx transport errors we consider transient and worth retrying.
_TRANSIENT_ERRORS: tuple[type[BaseException], ...] = (
    ResponseHandlingException,
    ConnectionError,
    TimeoutError,
)


# Payload keys owned by the service; caller metadata may never set them.
_RESERVED_PAYLOAD_KEYS = frozenset({"document_id", "text", "chunk_id"})


def _build_payload(chunk: "ChunkPayload") -> dict[str, Any]:
    """Build a Qdrant payload with service-owned keys written last.

    Defense in depth alongside the reserved-key check in `_validate_chunk`:
    even if metadata somehow carried a reserved key, the authoritative
    values win.
    """

    return {**chunk.metadata, "document_id": chunk.document_id, "text": chunk.text, "chunk_id": chunk.chunk_id}


class VectorStoreUnavailable(RuntimeError):
    """Raised when Qdrant cannot be reached after all retries are exhausted.

    Deliberately carries no internal connection details (host, port,
    credentials) in its message -- only a generic, client-safe summary --
    per the Phase 1 "no info leakage" security control.
    """


class ChunkValidationError(ValueError):
    """Raised when a chunk payload fails validation before persistence."""


@dataclass(frozen=True, slots=True)
class ChunkPayload:
    """A single chunk to be upserted into the vector store.

    This is the internal write-path shape (post-validation). It is
    intentionally separate from the API-facing Pydantic models in
    `app.models.schemas`, which describe query/response shapes, not
    ingestion payloads.
    """

    chunk_id: str
    document_id: str
    text: str
    vector: list[float]
    metadata: dict[str, Any]


def _validate_chunk(chunk: ChunkPayload, settings: Settings) -> None:
    """Validate a chunk payload before it is ever sent to Qdrant.

    Property 2: rejects oversized text / malformed metadata up front.
    """

    if not isinstance(chunk.chunk_id, str) or not chunk.chunk_id.strip() or len(chunk.chunk_id) > 256:
        raise ChunkValidationError("chunk_id must be a non-empty string")
    if not isinstance(chunk.document_id, str) or not chunk.document_id.strip() or len(chunk.document_id) > 256:
        raise ChunkValidationError("document_id must be a non-empty string")
    if not isinstance(chunk.text, str) or not chunk.text.strip():
        raise ChunkValidationError("chunk text must be a non-empty string")
    if len(chunk.text) > settings.max_chunk_text_length:
        raise ChunkValidationError(
            f"chunk text length {len(chunk.text)} exceeds max "
            f"{settings.max_chunk_text_length} characters"
        )
    if not isinstance(chunk.vector, list) or not all(
        isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in chunk.vector
    ):
        raise ChunkValidationError("vector must be a list of numbers")
    if len(chunk.vector) != settings.vector_size:
        raise ChunkValidationError(
            f"vector dimensionality {len(chunk.vector)} does not match "
            f"configured vector_size {settings.vector_size}"
        )
    if not isinstance(chunk.metadata, dict):
        raise ChunkValidationError("metadata must be a JSON object (dict)")

    # Reject deeply nested / oversized metadata to bound payload-bloat DoS.
    try:
        import json

        def validate_json(value, depth=0):
            if depth > 8:
                raise ValueError("metadata nesting exceeds 8 levels")
            if isinstance(value, dict):
                for key, item in value.items():
                    if not isinstance(key, str) or len(key) > 256:
                        raise ValueError("invalid metadata key")
                    validate_json(item, depth + 1)
            elif isinstance(value, list):
                for item in value:
                    validate_json(item, depth + 1)
            elif value is not None and not isinstance(value, (str, int, float, bool)):
                raise ValueError("invalid JSON value")
        validate_json(chunk.metadata)
        metadata_bytes = len(json.dumps(chunk.metadata, allow_nan=False).encode("utf-8"))
    except (TypeError, ValueError, RecursionError) as exc:
        raise ChunkValidationError("metadata must contain bounded, valid JSON values") from exc

    if metadata_bytes > settings.max_metadata_bytes:
        raise ChunkValidationError(
            f"metadata size {metadata_bytes} bytes exceeds max "
            f"{settings.max_metadata_bytes} bytes"
        )

    for key in chunk.metadata:
        if not isinstance(key, str) or len(key) > 256:
            raise ChunkValidationError("metadata keys must be strings <= 256 chars")
        if key in _RESERVED_PAYLOAD_KEYS:
            # Without this, `{**{"document_id": ...}, **metadata}` would let
            # caller-supplied metadata overwrite the authoritative
            # document_id/text, spoofing provenance and evading the
            # `document_id` filter used by delete_by_document/search scoping.
            raise ChunkValidationError(
                f"metadata key '{key}' is reserved and may not be overridden"
            )


class VectorStoreManager:
    """Manages document-chunk persistence and similarity search in Qdrant.

    All public methods are wrapped with a retry helper implementing 3x
    exponential backoff (Requirement 1.6); on exhaustion they raise
    `VectorStoreUnavailable` instead of propagating the underlying client
    exception.
    """

    def __init__(
        self,
        client: QdrantClient | None = None,
        settings: Settings | None = None,
    ) -> None:
        self._settings = settings or get_settings()
        self._client = client or QdrantClient(
            url=self._settings.qdrant_url,
            api_key=self._settings.qdrant_api_key,
            prefer_grpc=self._settings.qdrant_prefer_grpc,
            grpc_port=self._settings.qdrant_grpc_port,
            timeout=self._settings.qdrant_timeout_seconds,
        )

    # -- Retry helper --------------------------------------------------

    def _with_retry(self, operation_name: str, func, *args: Any, **kwargs: Any) -> Any:
        """Run `func` with 3x exponential backoff on transient errors.

        Requirement 1.6 / Phase 1 security control: on exhaustion, raise
        `VectorStoreUnavailable` rather than leaking the raw exception
        (which may embed host/credential info) to the caller.
        """

        max_retries = self._settings.vector_store_max_retries
        base = self._settings.vector_store_backoff_base_seconds
        last_exc: BaseException | None = None

        for attempt in range(1, max_retries + 1):
            try:
                return func(*args, **kwargs)
            except _TRANSIENT_ERRORS as exc:
                last_exc = exc
                logger.warning(
                    "vector_store.%s attempt %d/%d failed: %s",
                    operation_name,
                    attempt,
                    max_retries,
                    type(exc).__name__,
                )
                if attempt < max_retries:
                    time.sleep(base * (2 ** (attempt - 1)))
            except UnexpectedResponse as exc:
                if exc.status_code == 429 or exc.status_code >= 500:
                    last_exc = exc
                    if attempt < max_retries:
                        time.sleep(base * (2 ** (attempt - 1)))
                    continue
                logger.warning("vector_store.%s rejected request", operation_name)
                raise VectorStoreUnavailable(
                    f"vector store rejected the {operation_name} request"
                ) from exc
            except RpcError as exc:
                last_exc = exc
                if exc.code() not in {StatusCode.UNAVAILABLE, StatusCode.DEADLINE_EXCEEDED, StatusCode.RESOURCE_EXHAUSTED}:
                    raise VectorStoreUnavailable("vector store rejected the request") from exc
                if attempt < max_retries:
                    time.sleep(base * (2 ** (attempt - 1)))

        raise VectorStoreUnavailable(
            f"vector store unavailable after {max_retries} attempts during {operation_name}"
        ) from last_exc

    # -- Collection management ------------------------------------------

    def _collection(self, name: str | None) -> str:
        name = self._settings.default_collection if name is None else name
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", name):
            raise ChunkValidationError("invalid collection name")
        return name

    def close(self) -> None:
        self._client.close()

    def ensure_collection(self, collection_name: str | None = None) -> None:
        """Create the target collection if it does not already exist.

        Requirement 1.5 (collection partitioning): each logical
        collection is a distinct Qdrant collection so retrieval can be
        scoped via `collection_filter`.
        """

        name = self._collection(collection_name)

        def _op() -> None:
            existing = {c.name for c in self._client.get_collections().collections}
            if name in existing:
                config = self._client.get_collection(name).config.params.vectors
                if not isinstance(config, VectorParams) or config.size != self._settings.vector_size or config.distance.value != self._settings.distance_metric:
                    raise ChunkValidationError("existing collection vector configuration does not match settings")
                return
            distance = getattr(Distance, self._settings.distance_metric.upper(), Distance.COSINE)
            self._client.create_collection(
                collection_name=name,
                vectors_config=VectorParams(size=self._settings.vector_size, distance=distance),
            )

        self._with_retry("ensure_collection", _op)

    # -- Writes -----------------------------------------------------------

    def upsert_chunk(self, chunk: ChunkPayload, collection_name: str | None = None) -> None:
        """Validate and upsert a single chunk. Requirement 1.1."""

        _validate_chunk(chunk, self._settings)
        name = self._collection(collection_name)
        point = PointStruct(
            id=str(uuid5(NAMESPACE_URL, chunk.chunk_id)),
            vector=chunk.vector,
            payload=_build_payload(chunk),
        )
        self._with_retry(
            "upsert_chunk",
            self._client.upsert,
            collection_name=name,
            points=[point],
            wait=True,
        )

    def upsert_batch(
        self,
        chunks: Iterable[ChunkPayload],
        collection_name: str | None = None,
    ) -> int:
        """Validate and upsert a batch of chunks.

        Requirement 1.2. Property 1: the batch is hard-capped server-side
        at `settings.vector_store_batch_cap` (default 1000) *regardless*
        of how many items the caller passes in -- excess items are
        rejected rather than silently persisted, so no single call can
        smuggle an unbounded write past the cap.

        Returns the number of chunks actually upserted.
        """

        cap = min(1000, self._settings.vector_store_batch_cap)
        chunk_list = list(islice(chunks, cap + 1))
        if len(chunk_list) > cap:
            raise ChunkValidationError(
                f"batch size {len(chunk_list)} exceeds server-enforced cap of {cap}"
            )
        if not chunk_list:
            return 0

        for chunk in chunk_list:
            _validate_chunk(chunk, self._settings)

        name = self._collection(collection_name)
        points = [
            PointStruct(
                id=str(uuid5(NAMESPACE_URL, c.chunk_id)),
                vector=c.vector,
                payload=_build_payload(c),
            )
            for c in chunk_list
        ]

        self._with_retry(
            "upsert_batch",
            self._client.upsert,
            collection_name=name,
            points=points,
            wait=True,
        )
        return len(points)

    def delete_by_document(self, document_id: str, collection_name: str | None = None) -> None:
        """Delete all chunks belonging to a document. Requirement 1.3.

        Property 3: uses a typed `Filter`/`FieldCondition`, never a raw
        string-built filter expression.
        """

        if not isinstance(document_id, str) or not document_id.strip() or len(document_id) > 256:
            raise ChunkValidationError("document_id must be a non-empty string")

        name = self._collection(collection_name)
        delete_filter = Filter(
            must=[FieldCondition(key="document_id", match=MatchValue(value=document_id))]
        )
        self._with_retry(
            "delete_by_document",
            self._client.delete,
            collection_name=name,
            points_selector=delete_filter,
            wait=True,
        )

    def delete_by_chunk(self, chunk_id: str, collection_name: str | None = None) -> None:
        """Delete one logical chunk by its stable application identifier."""
        if not isinstance(chunk_id, str) or not chunk_id.strip() or len(chunk_id) > 256:
            raise ChunkValidationError("chunk_id must be a non-empty string")
        name = self._collection(collection_name)
        delete_filter = Filter(
            must=[FieldCondition(key="chunk_id", match=MatchValue(value=chunk_id))]
        )
        self._with_retry(
            "delete_by_chunk",
            self._client.delete,
            collection_name=name,
            points_selector=delete_filter,
            wait=True,
        )

    # -- Reads --------------------------------------------------------------

    def search_similar(
        self,
        query_vector: list[float],
        top_k: int,
        score_threshold: float | None = None,
        collection_name: str | None = None,
        document_id: str | None = None,
    ) -> list[RetrievalResult]:
        """Similarity search. Requirement 1.4.

        Property 3: any filtering (e.g. scoping to a single document) is
        expressed via typed `Filter`/`FieldCondition` objects only.
        """

        # Server-side bounds check, independent of the Pydantic layer
        # (defense in depth: a future internal caller must not be able to
        # request an unbounded result set / oversized vector).
        if not isinstance(top_k, int) or isinstance(top_k, bool) or top_k < 1:
            raise ValueError("top_k must be an integer >= 1")
        if top_k > self._settings.top_k_max:
            raise ValueError(f"top_k exceeds server-enforced maximum of {self._settings.top_k_max}")
        if not isinstance(query_vector, list) or len(query_vector) != self._settings.vector_size:
            raise ValueError("query_vector dimensionality does not match configured vector_size")
        if score_threshold is not None and not 0.0 <= score_threshold <= 1.0:
            raise ValueError("score_threshold must be within [0.0, 1.0]")

        if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in query_vector):
            raise ValueError("query_vector must contain finite numbers")
        name = self._collection(collection_name)
        query_filter: Filter | None = None
        if document_id:
            query_filter = Filter(
                must=[FieldCondition(key="document_id", match=MatchValue(value=document_id))]
            )

        results = self._with_retry(
            "search_similar",
            self._client.search,
            collection_name=name,
            query_vector=query_vector,
            limit=top_k,
            score_threshold=score_threshold,
            query_filter=query_filter,
            with_payload=True,
        )

        retrieval_results: list[RetrievalResult] = []
        for point in results:
            payload = dict(point.payload or {})
            text = payload.pop("text", "")
            doc_id = payload.pop("document_id", "")
            retrieval_results.append(
                RetrievalResult(
                    chunk_id=str(payload.pop("chunk_id", point.id)),
                    document_id=str(doc_id),
                    text=text,
                    score=float(point.score),
                    metadata=payload,
                )
            )
        return retrieval_results
