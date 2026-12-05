"""Request/response models for the Team 4C-facing (canonical) API.

Shapes follow Team 4C's own client types (``team4c/types/teamA.ts`` and
``team4c/types/teamB.ts``) so 4C needs as few changes as possible. Rules:

- every model forbids unknown fields, so a request body can never carry a
  ``workspace_id`` (or any other identity); the workspace comes only from the
  verified service token (``app.core.auth.ServicePrincipal``);
- identifiers use a conservative character set and bounded lengths;
- response models are also closed, so nothing extra can leak to 4C;
- citations are typed per source: PDF citations carry pages, video and
  YouTube citations carry timestamps, never both.

Routes using these models arrive in later phases (P8 query/sessions, P9 ingest).
P9a: ``IngestRequest`` is exactly 4C's frozen body (``document_id``, ``file_type``,
``file_url``) plus an optional ``title``; the generation is assigned by the
server (``app.services.ingest_store``) and is never accepted from a request.
"""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, UUID4, field_validator, model_validator

IDENTIFIER_PATTERN = r"^[A-Za-z0-9_-]{1,128}$"
Identifier = Annotated[str, Field(pattern=IDENTIFIER_PATTERN)]
MAX_QUERY_CHARS = 2000
MAX_ANSWER_CHARS = 20000
MAX_DOCUMENT_IDS = 100   # 4C's documented bound for retrieval_config.document_ids
MAX_SEED_TURNS = 20      # 4C restoreSession re-seeds at most the last 20 messages
MAX_TITLE_CHARS = 255
# C0/C1 control characters and Unicode bidirectional overrides/isolates.
_UNSAFE_TITLE_CHARS = re.compile("[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]")


class Closed(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, str_strip_whitespace=False)


# ----------------------------------------------------------------- errors
class ErrorBody(Closed):
    code: str
    message: str
    fields: list[str] | None = None


class ErrorEnvelope(Closed):
    error: ErrorBody


# ----------------------------------------------------------------- ingestion (Team 4A)
FileType = Literal["pdf", "mp4", "youtube"]
JobState = Literal["queued", "processing", "ready", "failed"]
JobErrorCode = Literal["fetch_failed", "unsupported_type", "file_too_large", "extract_failed",
                       "no_text", "too_long", "embed_failed", "internal", "interrupted", "deleted"]


class IngestRequest(Closed):
    # Exactly 4C's body (types/teamA.ts TeamASubmitRequest) plus an optional title.
    # No generation and no workspace: both are server-side (store / verified token).
    document_id: Identifier
    file_type: FileType
    # Only the shape is checked here; the allowed origin is enforced by
    # app.services.source_fetch before anything is fetched.
    file_url: str = Field(min_length=8, max_length=2048, pattern=r"^https?://[^\s]+$")
    title: str | None = Field(default=None, min_length=1, max_length=MAX_TITLE_CHARS)

    @field_validator("title")
    @classmethod
    def _title_is_plain_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not value.strip() or _UNSAFE_TITLE_CHARS.search(value):
            raise ValueError("title must be non-blank text without control characters")
        return value


class IngestAccepted(Closed):
    job_id: UUID4
    document_id: Identifier
    generation: int = Field(ge=0)
    state: Literal["queued"] = "queued"


class JobError(Closed):
    code: JobErrorCode
    message: str = Field(max_length=300)


class DeleteDocumentResponse(Closed):
    # Returned by DELETE /v1/documents/{document_id} (P9c). Idempotent.
    document_id: Identifier
    state: Literal["deleted"] = "deleted"


class JobStatusResponse(Closed):
    job_id: UUID4
    document_id: Identifier
    generation: int = Field(ge=0)
    state: JobState
    error: JobError | None = None
    chunks_indexed: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _error_only_when_failed(self):
        if (self.state == "failed") != (self.error is not None):
            raise ValueError("error must be set exactly when state is 'failed'")
        return self


# ----------------------------------------------------------------- query (Team 4B)
SearchMode = Literal["hybrid", "semantic", "keyword"]
SourceType = Literal["pdf", "video", "youtube"]


class CanonicalRetrievalConfig(Closed):
    top_k: int | None = Field(default=None, ge=1, le=50)
    score_threshold: float | None = Field(default=None, ge=0.0, le=1.0)
    search_mode: SearchMode | None = None
    # 4C's type has this field but never sets it; collections are chosen by the
    # server, so only null is accepted.
    collection_filter: None = None
    # Omitted/null = the whole workspace of the token; [] = no eligible sources.
    document_ids: list[Identifier] | None = Field(default=None, max_length=MAX_DOCUMENT_IDS)


class CanonicalQueryRequest(Closed):
    query: str = Field(min_length=1, max_length=MAX_QUERY_CHARS)
    session_id: UUID4 | None = None
    retrieval_config: CanonicalRetrievalConfig | None = None

    @model_validator(mode="after")
    def _query_not_blank(self):
        if not self.query.strip():
            raise ValueError("query must not be blank")
        return self


class CanonicalSourceAttribution(Closed):
    citation: int = Field(ge=1)
    document_id: Identifier
    document_title: str = Field(max_length=512)
    chunk_id: str = Field(min_length=1, max_length=256)
    source_type: SourceType
    relevance_score: float
    page_number: int | None = Field(default=None, ge=1)
    section_heading: str | None = Field(default=None, max_length=512)
    start_timestamp: float | None = Field(default=None, ge=0)
    end_timestamp: float | None = Field(default=None, ge=0)
    snippet: str | None = Field(default=None, max_length=1000)

    @model_validator(mode="after")
    def _location_matches_type(self):
        if self.source_type == "pdf":
            if self.start_timestamp is not None or self.end_timestamp is not None:
                raise ValueError("PDF citations cannot carry timestamps")
        else:
            if self.page_number is not None:
                raise ValueError("video/YouTube citations cannot carry page numbers")
            if (self.start_timestamp is not None and self.end_timestamp is not None
                    and self.end_timestamp < self.start_timestamp):
                raise ValueError("end_timestamp must not be before start_timestamp")
        return self


class RetrievalMetadata(Closed):
    chunks_retrieved: int = Field(ge=0)
    grounded: bool
    model: str
    search_mode: SearchMode


class CanonicalQueryResponse(Closed):
    answer: str = Field(max_length=MAX_ANSWER_CHARS)
    session_id: UUID4
    source_attributions: list[CanonicalSourceAttribution]
    retrieval_metadata: RetrievalMetadata

    @model_validator(mode="after")
    def _citations_need_grounding(self):
        if self.source_attributions and not self.retrieval_metadata.grounded:
            raise ValueError("an ungrounded answer cannot carry citations")
        numbers = [s.citation for s in self.source_attributions]
        if len(numbers) != len(set(numbers)):
            raise ValueError("citation numbers must be unique")
        return self


# ----------------------------------------------------------------- streaming (NDJSON lines)
class StreamDelta(Closed):
    type: Literal["delta"] = "delta"
    text: str


class StreamDone(CanonicalQueryResponse):
    type: Literal["done"] = "done"


class StreamError(Closed):
    # 4C reads ``detail`` (types/teamB.ts TeamBStreamError); ``code`` is one of the
    # fixed error codes and ``detail`` its fixed, generic message.
    type: Literal["error"] = "error"
    code: str
    detail: str


# ----------------------------------------------------------------- sessions (Team 4B)
class SessionTurn(Closed):
    query: str = Field(min_length=1, max_length=MAX_QUERY_CHARS)
    answer: str = Field(min_length=1, max_length=MAX_ANSWER_CHARS)


class SessionHistoryResponse(Closed):
    session_id: UUID4
    turns: list[SessionTurn]


class SeedTurn(Closed):
    # 4C's TeamBSeedTurn: chronological messages, oldest first.
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=MAX_ANSWER_CHARS)
    timestamp: float | None = Field(default=None, ge=0)


class SeedRequest(Closed):
    turns: list[SeedTurn] = Field(min_length=1, max_length=MAX_SEED_TURNS)


class SeedResponse(Closed):
    session_id: UUID4
    seeded: bool
    turn_count: int = Field(ge=0)


class DeleteSessionResponse(Closed):
    deleted: bool


def dump(model: BaseModel) -> dict[str, Any]:
    """Serialise a response model to JSON-ready data."""
    return model.model_dump(mode="json")
