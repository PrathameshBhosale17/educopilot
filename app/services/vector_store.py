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

Workspace isolation (P7):
- Team 4C (tenant) chunks live only in ``tenant_*`` collections and are written,
  searched, scrolled and deleted only through the ``*tenant*`` methods below,
  which always filter by a verified ``workspace_id`` (``RetrievalScope``).
- Every other caller reaches Qdrant through ``self._client``, a guard that
  refuses any operation naming a ``tenant_*`` collection. Legacy (unscoped)
  data in ``embedded_*`` collections is left exactly as it is.
"""

from __future__ import annotations

import logging
import time
import math
import re
from itertools import islice
from uuid import uuid5, NAMESPACE_URL
from grpc import RpcError, StatusCode
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping

from qdrant_client import QdrantClient
from qdrant_client.http.exceptions import ResponseHandlingException, UnexpectedResponse
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    IsEmptyCondition,
    MatchAny,
    MatchValue,
    PayloadField,
    PayloadSchemaType,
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
_RESERVED_PAYLOAD_KEYS = frozenset({"document_id", "text", "chunk_id", "workspace_id"})

TENANT_PREFIX = "tenant_"
_TENANT_COLLECTION_RE = re.compile(r"^tenant_[A-Za-z0-9_-]{1,121}$")
# Same rule as app.core.auth.WORKSPACE_ID_RE (the verified token claim).
_WORKSPACE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_SCOPE_DOCUMENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_MAX_SCOPE_DOCUMENTS = 100
# P9b: upper bound on active generations carried in one scope (one entry per citable document).
_MAX_SCOPE_GENERATIONS = 10_000
_MAX_GENERATION = 1_000_000


def _build_payload(chunk: "ChunkPayload") -> dict[str, Any]:
    """Build a Qdrant payload with service-owned keys written last.

    Defense in depth alongside the reserved-key check in `_validate_chunk`:
    even if metadata somehow carried a reserved key, the authoritative
    values win.
    """

    payload = {**chunk.metadata, "document_id": chunk.document_id, "text": chunk.text, "chunk_id": chunk.chunk_id}
    if chunk.workspace_id is not None:
        payload["workspace_id"] = chunk.workspace_id
    return payload


def _check_workspace_id(workspace_id: Any) -> str:
    if not isinstance(workspace_id, str) or not _WORKSPACE_ID_RE.match(workspace_id):
        raise ChunkValidationError("a valid workspace_id is required")
    return workspace_id


@dataclass(frozen=True, slots=True)
class RetrievalScope:
    """The only way to read tenant data: one verified workspace, optionally a document subset.

    ``document_ids=None`` means the whole workspace (never wider); an empty tuple
    means no eligible documents (callers return nothing without querying).

    ``generations`` (P9b) is the workspace's snapshot of ``{document_id: active_generation}``
    from the ingest registry. ``None`` keeps the pre-P9b behaviour (no generation check).
    When given (even empty), a chunk is eligible only if:

    - it carries a ``generation`` equal to its document's active generation, or
    - it carries no ``generation`` at all (legacy chunk) AND its document has no active
      generation (a registered document's legacy chunks are superseded, never mixed in).

    Stale, superseded, unpublished and deleted generations are therefore never returned.
    """

    workspace_id: str
    document_ids: tuple[str, ...] | None = None
    generations: tuple[tuple[str, int], ...] | None = None
    _active: dict = field(default=None, init=False, repr=False, compare=False, hash=False)

    def __post_init__(self) -> None:
        _check_workspace_id(self.workspace_id)
        if self.document_ids is not None:
            if not isinstance(self.document_ids, tuple) or len(self.document_ids) > _MAX_SCOPE_DOCUMENTS:
                raise ChunkValidationError("document_ids must be a tuple of at most 100 ids")
            for document_id in self.document_ids:
                if not isinstance(document_id, str) or not _SCOPE_DOCUMENT_ID_RE.match(document_id):
                    raise ChunkValidationError("invalid document id in scope")
        if self.generations is not None:
            raw = self.generations
            if isinstance(raw, Mapping):
                pairs = list(raw.items())
            elif isinstance(raw, (tuple, list)):
                pairs = list(raw)
            else:
                raise ChunkValidationError("generations must be a mapping of document id to generation")
            if len(pairs) > _MAX_SCOPE_GENERATIONS:
                raise ChunkValidationError("too many active generations in scope")
            active: dict[str, int] = {}
            for pair in pairs:
                if not isinstance(pair, tuple) or len(pair) != 2:
                    raise ChunkValidationError("invalid generation entry in scope")
                document_id, generation = pair
                if not isinstance(document_id, str) or not _SCOPE_DOCUMENT_ID_RE.match(document_id):
                    raise ChunkValidationError("invalid document id in generation scope")
                if (not isinstance(generation, int) or isinstance(generation, bool)
                        or not 1 <= generation <= _MAX_GENERATION):
                    raise ChunkValidationError("invalid generation in scope")
                if document_id in active:
                    raise ChunkValidationError("duplicate document id in generation scope")
                active[document_id] = generation
            object.__setattr__(self, "generations", tuple(sorted(active.items())))
            object.__setattr__(self, "_active", active)

    def active_generation(self, document_id: str) -> int | None:
        """The document's active generation in this scope (None if untracked or unrestricted)."""
        return None if self._active is None else self._active.get(document_id)

    def allows(self, result: RetrievalResult) -> bool:
        if result.metadata.get("workspace_id") != self.workspace_id:
            return False
        if self.document_ids is not None and result.document_id not in self.document_ids:
            return False
        if self._active is None:
            return True
        generation = result.metadata.get("generation")
        if generation is None:
            return result.document_id not in self._active
        if not isinstance(generation, int) or isinstance(generation, bool):
            return False
        return self._active.get(result.document_id) == generation


def _refuse_tenant_target(args: tuple, kwargs: dict) -> None:
    targets = [kwargs.get("collection_name")]
    if args and isinstance(args[0], str):
        targets.append(args[0])
    for target in targets:
        if isinstance(target, str) and target.startswith(TENANT_PREFIX):
            raise ChunkValidationError("tenant collections are not accessible through this path")


class _GuardedMethod:
    """A client method seen through the guard.

    Calling it runs the tenant check first. Reading a public attribute (for
    example a test mock's ``assert_not_called`` or ``call_args``) is forwarded
    to the real method. Private/dunder attributes such as ``__self__`` or
    ``__func__`` are NOT forwarded, so the unguarded client cannot be reached
    through the wrapper.
    """

    __slots__ = ("_method",)

    def __init__(self, method: Any) -> None:
        object.__setattr__(self, "_method", method)

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        _refuse_tenant_target(args, kwargs)
        return self._method(*args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        return getattr(self._method, name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name.startswith("_"):
            raise AttributeError(name)
        setattr(self._method, name, value)


class _LegacyClientGuard:
    """Wraps the Qdrant client for every caller outside the tenant methods.

    Any client call naming a ``tenant_*`` collection (keyword ``collection_name``
    or a positional string first argument) is refused before it reaches Qdrant,
    so legacy routes, ``collection_filter`` and direct ``store._client`` users
    can never read, write, search or delete tenant data. Private attributes of
    the client (which would expose its unguarded internals) are not forwarded.
    """

    def __init__(self, client: Any) -> None:
        self._inner = client

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        attribute = getattr(self._inner, name)
        if not callable(attribute):
            return attribute
        return _GuardedMethod(attribute)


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
    # Set only for tenant (Team 4C) chunks, from the verified token. Never from metadata.
    workspace_id: str | None = None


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
        self._raw_client = client or QdrantClient(
            url=self._settings.qdrant_url,
            api_key=self._settings.qdrant_api_key,
            prefer_grpc=self._settings.qdrant_prefer_grpc,
            grpc_port=self._settings.qdrant_grpc_port,
            timeout=self._settings.qdrant_timeout_seconds,
        )
        # Everything except the tenant methods goes through the guard.
        self._client = _LegacyClientGuard(self._raw_client)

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
        if name.startswith(TENANT_PREFIX):
            raise ChunkValidationError("tenant collections are not accessible through this path")
        return name

    def close(self) -> None:
        self._raw_client.close()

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
        if chunk.workspace_id is not None:
            raise ChunkValidationError("workspace chunks must be written with upsert_tenant_batch")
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
            if chunk.workspace_id is not None:
                raise ChunkValidationError("workspace chunks must be written with upsert_tenant_batch")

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
        return [_to_result(point, float(point.score)) for point in results]

    # -- Tenant (workspace-scoped) access ------------------------------------
    #
    # The only methods that touch tenant_* collections. Each requires a valid
    # workspace and always filters by it; nothing here can run unscoped.

    def _tenant(self, name: str) -> str:
        if not isinstance(name, str) or not _TENANT_COLLECTION_RE.match(name):
            raise ChunkValidationError("invalid tenant collection name")
        return name

    @staticmethod
    def tenant_filter(scope: RetrievalScope) -> Filter:
        if not isinstance(scope, RetrievalScope):
            raise ChunkValidationError("a verified workspace scope is required")
        must = [FieldCondition(key="workspace_id", match=MatchValue(value=scope.workspace_id))]
        if scope.document_ids is not None:
            if not scope.document_ids:
                raise ChunkValidationError("empty document scope must not be queried")
            must.append(FieldCondition(key="document_id", match=MatchAny(any=list(scope.document_ids))))
        if scope.generations is None:
            return Filter(must=must)
        # P9b: server-side generation filter, so stale chunks never consume top_k.
        wanted = scope.generations if scope.document_ids is None else tuple(
            (doc, gen) for doc, gen in scope.generations if doc in scope.document_ids)
        should: list[Any] = [
            Filter(must=[FieldCondition(key="document_id", match=MatchValue(value=doc)),
                         FieldCondition(key="generation", match=MatchValue(value=gen))])
            for doc, gen in wanted
        ]
        tracked = [doc for doc, _ in wanted]
        should.append(Filter(
            must=[IsEmptyCondition(is_empty=PayloadField(key="generation"))],
            must_not=[FieldCondition(key="document_id", match=MatchAny(any=tracked))] if tracked else None,
        ))
        return Filter(must=must, should=should)

    def tenant_collection_exists(self, collection_name: str) -> bool:
        name = self._tenant(collection_name)
        listing = self._with_retry("list", self._raw_client.get_collections)
        return name in {c.name for c in listing.collections}

    def tenant_vector_params(self, collection_name: str) -> Any:
        name = self._tenant(collection_name)
        info = self._with_retry("info", self._raw_client.get_collection, name)
        return info.config.params.vectors

    def ensure_tenant_collection(self, collection_name: str) -> None:
        name = self._tenant(collection_name)

        def _op() -> None:
            existing = {c.name for c in self._raw_client.get_collections().collections}
            if name in existing:
                config = self._raw_client.get_collection(name).config.params.vectors
                if not isinstance(config, VectorParams) or config.size != self._settings.vector_size or config.distance.value != self._settings.distance_metric:
                    raise ChunkValidationError("existing collection vector configuration does not match settings")
                return
            distance = getattr(Distance, self._settings.distance_metric.upper(), Distance.COSINE)
            self._raw_client.create_collection(
                collection_name=name,
                vectors_config=VectorParams(size=self._settings.vector_size, distance=distance),
            )
            for field in ("workspace_id", "document_id"):
                self._raw_client.create_payload_index(
                    collection_name=name, field_name=field, field_schema=PayloadSchemaType.KEYWORD)

        self._with_retry("ensure_tenant_collection", _op)

    def upsert_tenant_batch(self, collection_name: str, workspace_id: str, chunks: Iterable[ChunkPayload]) -> int:
        """Write chunks for ONE verified workspace. Point ids include the workspace,
        so identical content in two workspaces never collides or overwrites."""
        _check_workspace_id(workspace_id)
        name = self._tenant(collection_name)
        cap = min(1000, self._settings.vector_store_batch_cap)
        chunk_list = list(islice(chunks, cap + 1))
        if len(chunk_list) > cap:
            raise ChunkValidationError(f"batch size {len(chunk_list)} exceeds server-enforced cap of {cap}")
        if not chunk_list:
            return 0
        for chunk in chunk_list:
            _validate_chunk(chunk, self._settings)
            if chunk.workspace_id != workspace_id:
                raise ChunkValidationError("every chunk must belong to the verified workspace")
        points = [
            PointStruct(id=str(uuid5(NAMESPACE_URL, f"{workspace_id}\x1f{c.chunk_id}")), vector=c.vector,
                        payload=_build_payload(c))
            for c in chunk_list
        ]
        self._with_retry("upsert_tenant_batch", self._raw_client.upsert, collection_name=name, points=points, wait=True)
        return len(points)

    def tenant_corpus(self, collection_name: str, scope: RetrievalScope, cap: int) -> list[RetrievalResult]:
        """All chunks of the scope (for BM25 and context expansion); never wider."""
        name = self._tenant(collection_name)
        scroll_filter = self.tenant_filter(scope)
        chunks: list[RetrievalResult] = []
        offset = None
        while True:
            points, offset = self._with_retry("scroll_tenant", self._raw_client.scroll, collection_name=name,
                                              scroll_filter=scroll_filter, offset=offset, limit=256,
                                              with_payload=True, with_vectors=False)
            for point in points:
                result = _to_result(point, 0.0)
                if scope.allows(result):
                    chunks.append(result)
                else:
                    logger.error("tenant scroll returned an out-of-scope point; dropped")
            if len(chunks) > cap:
                raise ValueError("Collection exceeds configured retrieval corpus cap.")
            if offset is None:
                return chunks

    def search_tenant(self, collection_name: str, query_vector: list[float], top_k: int,
                      scope: RetrievalScope, score_threshold: float | None = None) -> list[RetrievalResult]:
        name = self._tenant(collection_name)
        query_filter = self.tenant_filter(scope)
        if not isinstance(top_k, int) or isinstance(top_k, bool) or top_k < 1 or top_k > self._settings.top_k_max:
            raise ValueError("top_k out of range")
        if not isinstance(query_vector, list) or len(query_vector) != self._settings.vector_size or not all(
                isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in query_vector):
            raise ValueError("invalid query_vector")
        results = self._with_retry("search_tenant", self._raw_client.search, collection_name=name,
                                   query_vector=query_vector, limit=top_k, score_threshold=score_threshold,
                                   query_filter=query_filter, with_payload=True)
        out = []
        for point in results:
            result = _to_result(point, float(point.score))
            if scope.allows(result):
                out.append(result)
            else:
                logger.error("tenant search returned an out-of-scope point; dropped")
        return out

    def delete_tenant_document(self, collection_name: str, workspace_id: str, document_id: str,
                               keep_generation: int | None = None) -> None:
        """Delete one workspace's document (optionally all generations except one).
        Always filtered by workspace AND document: another workspace's identical
        document id is never touched."""
        _check_workspace_id(workspace_id)
        name = self._tenant(collection_name)
        if not isinstance(document_id, str) or not _SCOPE_DOCUMENT_ID_RE.match(document_id):
            raise ChunkValidationError("invalid document_id")
        must_not = []
        if keep_generation is not None:
            if not isinstance(keep_generation, int) or isinstance(keep_generation, bool) or keep_generation < 0:
                raise ChunkValidationError("keep_generation must be a non-negative integer")
            must_not.append(FieldCondition(key="generation", match=MatchValue(value=keep_generation)))
        delete_filter = Filter(
            must=[FieldCondition(key="workspace_id", match=MatchValue(value=workspace_id)),
                  FieldCondition(key="document_id", match=MatchValue(value=document_id))],
            must_not=must_not or None,
        )
        self._with_retry("delete_tenant_document", self._raw_client.delete, collection_name=name,
                         points_selector=delete_filter, wait=True)


def _to_result(point: Any, score: float) -> RetrievalResult:
    payload = dict(point.payload or {})
    text = payload.pop("text", "")
    doc_id = payload.pop("document_id", "")
    return RetrievalResult(
        chunk_id=str(payload.pop("chunk_id", point.id)),
        document_id=str(doc_id),
        text=text,
        score=score,
        metadata=payload,
    )
