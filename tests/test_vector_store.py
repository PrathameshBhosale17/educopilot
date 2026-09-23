"""Unit tests for VectorStoreManager.

Maps to Property tests 1 (batch cap), 2 (payload validation), 3 (typed
filters only). Qdrant is mocked -- no live server required.
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from qdrant_client.models import Filter
from qdrant_client.http.exceptions import UnexpectedResponse

from app.core.config import Settings
from app.services.vector_store import (
    ChunkPayload,
    ChunkValidationError,
    VectorStoreManager,
    VectorStoreUnavailable,
)


def make_settings(**overrides: object) -> Settings:
    base = dict(
        vector_size=4,
        max_chunk_text_length=50,
        max_metadata_bytes=200,
        vector_store_batch_cap=1000,
        vector_store_max_retries=3,
        vector_store_backoff_base_seconds=0.001,
    )
    base.update(overrides)
    return Settings(**base)


def make_manager(**settings_overrides: object) -> tuple[VectorStoreManager, MagicMock]:
    client = MagicMock()
    settings = make_settings(**settings_overrides)
    manager = VectorStoreManager(client=client, settings=settings)
    return manager, client


def valid_chunk(chunk_id: str = "c1") -> ChunkPayload:
    return ChunkPayload(
        chunk_id=chunk_id,
        document_id="doc1",
        text="hello world",
        vector=[0.1, 0.2, 0.3, 0.4],
        metadata={"page": 1},
    )


# --- Property 1: batch cap enforcement --------------------------------------


def test_upsert_batch_rejects_oversized_batch() -> None:
    manager, client = make_manager(vector_store_batch_cap=5)
    chunks = [valid_chunk(f"c{i}") for i in range(6)]

    with pytest.raises(ChunkValidationError, match="exceeds server-enforced cap"):
        manager.upsert_batch(chunks)

    client.upsert.assert_not_called()


def test_upsert_batch_accepts_batch_at_exact_cap() -> None:
    manager, client = make_manager(vector_store_batch_cap=5)
    chunks = [valid_chunk(f"c{i}") for i in range(5)]

    count = manager.upsert_batch(chunks)

    assert count == 5
    client.upsert.assert_called_once()


def test_upsert_batch_ignores_client_claimed_size_and_enforces_server_cap() -> None:
    """Even if caller assembles a huge list, the server-side cap wins."""
    manager, client = make_manager(vector_store_batch_cap=3)
    chunks = [valid_chunk(f"c{i}") for i in range(1000)]

    with pytest.raises(ChunkValidationError):
        manager.upsert_batch(chunks)

    client.upsert.assert_not_called()


def test_upsert_batch_empty_is_noop() -> None:
    manager, client = make_manager()
    assert manager.upsert_batch([]) == 0
    client.upsert.assert_not_called()


# --- Property 2: payload validation -----------------------------------------


def test_upsert_chunk_rejects_oversized_text() -> None:
    manager, client = make_manager(max_chunk_text_length=10)
    chunk = ChunkPayload(
        chunk_id="c1",
        document_id="doc1",
        text="x" * 11,
        vector=[0.1, 0.2, 0.3, 0.4],
        metadata={},
    )

    with pytest.raises(ChunkValidationError, match="exceeds max"):
        manager.upsert_chunk(chunk)

    client.upsert.assert_not_called()


def test_upsert_chunk_rejects_wrong_vector_dimensionality() -> None:
    manager, client = make_manager(vector_size=4)
    chunk = ChunkPayload(
        chunk_id="c1", document_id="doc1", text="hi", vector=[0.1, 0.2], metadata={}
    )

    with pytest.raises(ChunkValidationError, match="dimensionality"):
        manager.upsert_chunk(chunk)

    client.upsert.assert_not_called()


def test_upsert_chunk_rejects_malformed_metadata_type() -> None:
    manager, _client = make_manager()
    chunk = ChunkPayload(
        chunk_id="c1",
        document_id="doc1",
        text="hi",
        vector=[0.1, 0.2, 0.3, 0.4],
        metadata="not-a-dict",  # type: ignore[arg-type]
    )

    with pytest.raises(ChunkValidationError, match="metadata must be a JSON object"):
        manager.upsert_chunk(chunk)


def test_upsert_chunk_rejects_oversized_metadata() -> None:
    manager, _client = make_manager(max_metadata_bytes=20)
    chunk = ChunkPayload(
        chunk_id="c1",
        document_id="doc1",
        text="hi",
        vector=[0.1, 0.2, 0.3, 0.4],
        metadata={"blob": "y" * 100},
    )

    with pytest.raises(ChunkValidationError, match="exceeds max"):
        manager.upsert_chunk(chunk)


def test_upsert_chunk_rejects_blank_ids() -> None:
    manager, _client = make_manager()
    chunk = ChunkPayload(
        chunk_id="   ", document_id="doc1", text="hi", vector=[0.1, 0.2, 0.3, 0.4], metadata={}
    )
    with pytest.raises(ChunkValidationError, match="chunk_id"):
        manager.upsert_chunk(chunk)


def test_upsert_chunk_valid_calls_client() -> None:
    manager, client = make_manager()
    manager.upsert_chunk(valid_chunk())
    client.upsert.assert_called_once()


def test_upsert_chunk_rejects_reserved_metadata_keys() -> None:
    """Security regression: caller metadata must not spoof document_id/text."""
    manager, client = make_manager()
    for reserved in ("document_id", "text"):
        chunk = ChunkPayload(
            chunk_id="c1",
            document_id="doc1",
            text="hi",
            vector=[0.1, 0.2, 0.3, 0.4],
            metadata={reserved: "spoofed"},
        )
        with pytest.raises(ChunkValidationError, match="reserved"):
            manager.upsert_chunk(chunk)
    client.upsert.assert_not_called()


def test_payload_keeps_authoritative_document_id_and_text() -> None:
    manager, client = make_manager()
    manager.upsert_chunk(valid_chunk())
    payload = client.upsert.call_args.kwargs["points"][0].payload
    assert payload["document_id"] == "doc1"
    assert payload["text"] == "hello world"


def test_upsert_batch_rejects_reserved_metadata_keys() -> None:
    manager, client = make_manager()
    chunk = ChunkPayload(
        chunk_id="c1",
        document_id="doc1",
        text="hi",
        vector=[0.1, 0.2, 0.3, 0.4],
        metadata={"document_id": "other-doc"},
    )
    with pytest.raises(ChunkValidationError, match="reserved"):
        manager.upsert_batch([valid_chunk(), chunk])
    client.upsert.assert_not_called()


# --- Server-side bounds on search (defense in depth) -------------------------


def test_search_similar_rejects_top_k_above_server_max() -> None:
    manager, client = make_manager()
    with pytest.raises(ValueError, match="server-enforced maximum"):
        manager.search_similar(query_vector=[0.1, 0.2, 0.3, 0.4], top_k=10**6)
    client.search.assert_not_called()


def test_search_similar_rejects_wrong_vector_dimensionality() -> None:
    manager, client = make_manager()
    with pytest.raises(ValueError, match="dimensionality"):
        manager.search_similar(query_vector=[0.1], top_k=5)
    client.search.assert_not_called()


def test_search_similar_rejects_out_of_range_score_threshold() -> None:
    manager, client = make_manager()
    with pytest.raises(ValueError, match="score_threshold"):
        manager.search_similar(query_vector=[0.1, 0.2, 0.3, 0.4], top_k=5, score_threshold=2.0)
    client.search.assert_not_called()


# --- Property 3: typed filters only ------------------------------------------


def test_delete_by_document_uses_typed_filter() -> None:
    manager, client = make_manager()
    manager.delete_by_document("doc1")

    _, kwargs = client.delete.call_args
    assert isinstance(kwargs["points_selector"], Filter)
    condition = kwargs["points_selector"].must[0]
    assert condition.key == "document_id"
    assert condition.match.value == "doc1"


def test_search_similar_scoped_to_document_uses_typed_filter() -> None:
    manager, client = make_manager()
    client.search.return_value = []

    manager.search_similar(query_vector=[0.1, 0.2, 0.3, 0.4], top_k=5, document_id="doc1")

    _, kwargs = client.search.call_args
    assert isinstance(kwargs["query_filter"], Filter)
    assert kwargs["query_filter"].must[0].key == "document_id"


def test_delete_by_document_rejects_blank_document_id() -> None:
    manager, client = make_manager()
    with pytest.raises(ChunkValidationError):
        manager.delete_by_document("")
    client.delete.assert_not_called()


# --- Retry / VectorStoreUnavailable behaviour --------------------------------


def test_search_similar_raises_vector_store_unavailable_after_retries_exhausted() -> None:
    manager, client = make_manager(vector_store_max_retries=3)
    client.search.side_effect = ConnectionError("boom")

    with pytest.raises(VectorStoreUnavailable):
        manager.search_similar(query_vector=[0.1, 0.2, 0.3, 0.4], top_k=5)

    assert client.search.call_count == 3


def test_upsert_batch_retries_then_succeeds() -> None:
    manager, client = make_manager()
    client.upsert.side_effect = [ConnectionError("transient"), None]

    count = manager.upsert_batch([valid_chunk()])

    assert count == 1
    assert client.upsert.call_count == 2


def test_server_error_retries_and_client_error_does_not():
    manager, client = make_manager()
    client.search.side_effect = UnexpectedResponse(503, 'unavailable', b'secret', {})
    with pytest.raises(VectorStoreUnavailable):
        manager.search_similar([1, 0, 0, 0], 1)
    assert client.search.call_count == 3
    client.search.reset_mock()
    client.search.side_effect = UnexpectedResponse(400, 'invalid', b'secret', {})
    with pytest.raises(VectorStoreUnavailable) as error:
        manager.search_similar([1, 0, 0, 0], 1)
    assert client.search.call_count == 1
    assert 'secret' not in str(error.value)
