"""Unit tests for Pydantic model range/length validation.

Maps to Property 15 (RetrievalConfig range validation) and Property 16
(QueryRequest.query length cap).
"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.core.config import get_settings
from app.models.schemas import QueryRequest, RetrievalConfig, SearchMode, SourceAttribution

settings = get_settings()


# --- Property 15: RetrievalConfig range validation --------------------------


def test_retrieval_config_defaults_are_valid() -> None:
    config = RetrievalConfig()
    assert config.top_k == settings.top_k_default
    assert 0.0 <= config.score_threshold <= 1.0


@pytest.mark.parametrize(
    "field,value",
    [
        ("top_k", 0),
        ("top_k", settings.top_k_max + 1),
        ("top_k", -5),
        ("score_threshold", -0.01),
        ("score_threshold", 1.01),
        ("window_size", -1),
        ("window_size", 21),
    ],
)
def test_retrieval_config_rejects_out_of_range_values(field: str, value: object) -> None:
    with pytest.raises(ValidationError):
        RetrievalConfig(**{field: value})


def test_retrieval_config_rejects_invalid_collection_filter_pattern() -> None:
    with pytest.raises(ValidationError):
        RetrievalConfig(collection_filter="bad name; DROP TABLE")


def test_retrieval_config_accepts_boundary_values() -> None:
    config = RetrievalConfig(top_k=1, score_threshold=0.0, window_size=0)
    assert config.top_k == 1
    assert config.score_threshold == 0.0
    assert config.window_size == 0

    config2 = RetrievalConfig(top_k=settings.top_k_max, score_threshold=1.0, window_size=20)
    assert config2.top_k == settings.top_k_max
    assert config2.score_threshold == 1.0


def test_retrieval_config_is_frozen() -> None:
    config = RetrievalConfig()
    with pytest.raises(ValidationError):
        config.top_k = 99  # type: ignore[misc]


def test_retrieval_config_rejects_unknown_fields() -> None:
    with pytest.raises(ValidationError):
        RetrievalConfig(unknown_field=True)  # type: ignore[call-arg]


# --- Property 16: QueryRequest query length cap -----------------------------


def test_query_request_accepts_valid_query() -> None:
    req = QueryRequest(query="What is retrieval-augmented generation?")
    assert req.query == "What is retrieval-augmented generation?"
    assert req.retrieval_config.search_mode == SearchMode.HYBRID


def test_query_request_rejects_oversized_query() -> None:
    oversized = "a" * (settings.max_query_length + 1)
    with pytest.raises(ValidationError):
        QueryRequest(query=oversized)


def test_query_request_accepts_query_at_exact_max_length() -> None:
    boundary = "a" * settings.max_query_length
    req = QueryRequest(query=boundary)
    assert len(req.query) == settings.max_query_length


def test_query_request_rejects_blank_query() -> None:
    with pytest.raises(ValidationError):
        QueryRequest(query="   ")


def test_query_request_rejects_empty_query() -> None:
    with pytest.raises(ValidationError):
        QueryRequest(query="")


# --- SourceAttribution type-specific validation -----------------------------


def test_source_attribution_video_requires_timestamp() -> None:
    with pytest.raises(ValidationError):
        SourceAttribution(
            chunk_id="c1",
            document_id="d1",
            source_type="video",
            score=0.9,
        )


def test_source_attribution_video_with_timestamp_is_valid() -> None:
    attribution = SourceAttribution(
        chunk_id="c1",
        document_id="d1",
        source_type="video",
        score=0.9,
        timestamp_seconds=12.5,
    )
    assert attribution.timestamp_seconds == 12.5


def test_source_attribution_rejects_out_of_range_score() -> None:
    with pytest.raises(ValidationError):
        SourceAttribution(chunk_id="c1", document_id="d1", score=1.5)
