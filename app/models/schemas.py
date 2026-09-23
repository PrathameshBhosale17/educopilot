"""Core Pydantic models and dataclasses shared across the RAG service.

Requirement IDs:
- 4.1: Query request must carry a bounded, validated query string plus an
  optional retrieval configuration and session id.
- 4.7: Response must carry an assembled answer plus deduplicated, scored
  source attributions.
- 6.1: Source attribution supports type-specific fields (document vs. video).
- 7.1: All external-facing input is validated with Pydantic before it
  touches any service.

Properties:
- 15: `RetrievalConfig` fields are always range-validated -- constructing
  one with an out-of-range value raises `ValidationError`, never silently
  clamps.
- 16: `QueryRequest.query` is always length-capped; oversized input raises
  `ValidationError` before any downstream service (embedding, BM25, LLM) is
  invoked.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, UUID4, field_validator, model_validator

from app.core.config import get_settings

_settings = get_settings()

# Collection names are restricted to a conservative charset to avoid any
# possibility of them being used to build unsafe strings downstream, even
# though they are always passed through typed Qdrant filter objects.
_COLLECTION_NAME_PATTERN = r"^[A-Za-z0-9_\-]{1,128}$"


class SearchMode(str, Enum):
    """Retrieval strategy for a query. Requirement 4.1 / 2.1."""

    HYBRID = "hybrid"
    SEMANTIC = "semantic"
    KEYWORD = "keyword"


class RetrievalConfig(BaseModel):
    """Tunable retrieval parameters, always range-validated (Property 15).

    Every numeric field carries explicit `Field` bounds so that
    out-of-range input raises `pydantic.ValidationError` at construction
    time rather than being silently clamped -- this is what property test
    15 asserts.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    top_k: int = Field(
        default_factory=lambda: _settings.top_k_default,
        ge=1,
        le=_settings.top_k_max,
        description="Maximum number of chunks to return.",
    )
    score_threshold: float = Field(
        default_factory=lambda: _settings.score_threshold_default,
        ge=0.0,
        le=1.0,
        description="Minimum similarity/relevance score to keep a chunk.",
    )
    window_size: int = Field(
        default_factory=lambda: _settings.window_size_default,
        ge=0,
        le=20,
        description="Number of neighboring chunks to include for context expansion.",
    )
    search_mode: SearchMode = Field(default=SearchMode.HYBRID)
    collection_filter: str | None = Field(
        default=None,
        max_length=128,
        pattern=_COLLECTION_NAME_PATTERN,
        description="Optional collection name to restrict retrieval to.",
    )

    @field_validator("score_threshold")
    @classmethod
    def _round_threshold(cls, value: float) -> float:
        # Defensive normalization; bounds are already enforced by Field.
        return round(value, 6)


class QueryRequest(BaseModel):
    """Inbound request for `POST /api/v1/query`.

    Requirement 4.1; Property 16 (query length is always capped).
    """

    model_config = ConfigDict(extra="forbid")

    query: str = Field(
        ...,
        min_length=1,
        max_length=_settings.max_query_length,
        description="User's natural-language query.",
    )
    session_id: UUID4 | None = Field(
        default=None,
        description="Existing session id; server generates one if omitted.",
    )
    retrieval_config: RetrievalConfig = Field(default_factory=RetrievalConfig)

    @field_validator("query")
    @classmethod
    def _strip_and_validate_query(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("query must not be blank")
        return stripped


class SourceAttribution(BaseModel):
    """A single cited source backing part of a generated answer.

    Requirement 6.1: type-specific fields for document vs. video sources.
    """

    model_config = ConfigDict(extra="forbid")

    chunk_id: str = Field(..., min_length=1, max_length=256)
    document_id: str = Field(..., min_length=1, max_length=256)
    source_type: str = Field(
        default="document",
        description="Discriminator: 'document' or 'video' (extensible).",
    )
    title: str | None = Field(default=None, max_length=512)
    score: float = Field(..., ge=0.0, le=1.0)
    text_snippet: str = Field(default="", max_length=2000)

    # Document-specific
    page_number: int | None = Field(default=None, ge=0)

    # Video-specific
    timestamp_seconds: float | None = Field(default=None, ge=0.0)

    @model_validator(mode="after")
    def _validate_type_specific_fields(self) -> "SourceAttribution":
        if self.source_type == "video" and self.timestamp_seconds is None:
            raise ValueError("video sources require timestamp_seconds")
        if self.source_type == "document" and self.page_number is None:
            # Not all document types are paginated (e.g. plain text); allow
            # None but never allow nonsensical negative values (Field
            # constraint above already covers negatives).
            pass
        return self


class QueryResponse(BaseModel):
    """Outbound response for `POST /api/v1/query`. Requirement 4.7."""

    model_config = ConfigDict(extra="forbid")

    session_id: UUID
    answer: str = Field(..., max_length=20000)
    sources: list[SourceAttribution] = Field(default_factory=list)
    search_mode: SearchMode
    generated_at: datetime = Field(
        default_factory=lambda: datetime.now(timezone.utc)
    )


@dataclass(frozen=True, slots=True)
class RetrievalResult:
    """Internal, non-API-facing result of a single retrieved chunk.

    Kept as a lightweight dataclass (not a Pydantic model) because it is
    an internal transport object between `VectorStoreManager` /
    `HybridRetriever` and `RAGService`, not something deserialized from
    untrusted external input. Requirement 4.7 / 6.1.
    """

    chunk_id: str
    document_id: str
    text: str
    score: float
    metadata: dict[str, Any] = field(default_factory=dict)
