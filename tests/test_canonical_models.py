"""P6: canonical (Team 4C-facing) request/response models."""
import uuid

import pytest
from pydantic import ValidationError

from app.core.errors import SAFE_MESSAGES, ApiError, code_for_status, error_response, is_canonical_path
from app.models.canonical import (CanonicalQueryRequest, CanonicalQueryResponse, CanonicalSourceAttribution,
                                  DeleteDocumentResponse, IngestAccepted, IngestRequest, JobStatusResponse,
                                  SeedRequest, StreamDone, StreamError)

SID = str(uuid.uuid4())


def attribution(**kw):
    base = {"citation": 1, "document_id": "doc1", "document_title": "Notes.pdf", "chunk_id": "c1",
            "source_type": "pdf", "relevance_score": 0.8, "page_number": 3}
    base.update(kw)
    return base


def response(**kw):
    base = {"answer": "RAG retrieves first [1].", "session_id": SID, "source_attributions": [attribution()],
            "retrieval_metadata": {"chunks_retrieved": 3, "grounded": True, "model": "llama3:latest",
                                   "search_mode": "hybrid"}}
    base.update(kw)
    return base


def test_query_request_matches_4c_shapes():
    # Exactly what team4c/services/teamB/client.ts sends today.
    CanonicalQueryRequest.model_validate({"query": "What is RAG?", "session_id": None, "retrieval_config": None})
    CanonicalQueryRequest.model_validate({"query": "q", "session_id": SID, "retrieval_config": {
        "top_k": 5, "score_threshold": 0.5, "search_mode": "hybrid", "document_ids": ["65f1c2a9e4b0a1b2c3d4e5f6"]}})
    assert CanonicalQueryRequest.model_validate(
        {"query": "q", "retrieval_config": {"document_ids": []}}).retrieval_config.document_ids == []


@pytest.mark.parametrize("body", [
    {"query": "q", "workspace_id": "ws-1"},
    {"query": "q", "retrieval_config": {"workspace_id": "ws-1"}},
    {"query": "q", "retrieval_config": {"collection_filter": ["other_tenant"]}},
    {"query": "q", "retrieval_config": {"document_ids": ["../x"]}},
    {"query": "q", "retrieval_config": {"document_ids": ["d"] * 101}},
    {"query": "q", "retrieval_config": {"top_k": 0}},
    {"query": "q", "retrieval_config": {"score_threshold": 1.5}},
    {"query": "q", "session_id": "not-a-uuid"},
    {"query": "q", "session_id": "00000000-0000-1000-8000-000000000000"},   # UUIDv1, not v4
    {"query": "   "},
    {"query": "x" * 2001},
])
def test_query_request_rejects(body):
    with pytest.raises(ValidationError):
        CanonicalQueryRequest.model_validate(body)


def test_ingest_request():
    # P9a: exactly what team4c/services/teamA/client.ts sends; the generation is server-assigned.
    ok = {"document_id": "65f1c2a9e4b0a1b2c3d4e5f6", "file_type": "pdf",
          "file_url": "http://localhost:3000/api/local-storage/w/x.pdf?capability=abc"}
    assert IngestRequest.model_validate(ok).title is None
    assert IngestRequest.model_validate({**ok, "title": "Week 3 notes.pdf"}).title == "Week 3 notes.pdf"
    for bad in ({**ok, "workspace_id": "w"}, {**ok, "file_type": "exe"}, {**ok, "file_url": "file:///etc/passwd"},
                {**ok, "generation": 2}, {**ok, "user_id": "u"}, {k: v for k, v in ok.items() if k != "file_url"},
                {**ok, "title": ""}, {**ok, "title": "   "}, {**ok, "title": "a\x00b"}, {**ok, "title": "a\nb"},
                {**ok, "title": "evil\u202egpj.pdf"}, {**ok, "title": "x" * 256}):
        with pytest.raises(ValidationError):
            IngestRequest.model_validate(bad)


def test_ingest_accepted_still_carries_what_4c_reads():
    # 4C builds its ingestionId from body.document_id and body.generation.
    body = IngestAccepted(job_id=uuid.uuid4(), document_id="65f1c2a9e4b0a1b2c3d4e5f6", generation=3).model_dump(mode="json")
    assert body["document_id"] == "65f1c2a9e4b0a1b2c3d4e5f6" and body["generation"] == 3 and body["state"] == "queued"
    assert DeleteDocumentResponse(document_id="d1").model_dump() == {"document_id": "d1", "state": "deleted"}
    with pytest.raises(ValidationError):
        DeleteDocumentResponse(document_id="../d1")


def test_job_status_error_only_when_failed():
    base = {"job_id": str(uuid.uuid4()), "document_id": "d", "generation": 1}
    JobStatusResponse.model_validate({**base, "state": "ready", "chunks_indexed": 4})
    JobStatusResponse.model_validate({**base, "state": "failed", "error": {"code": "no_text", "message": "No text."}})
    with pytest.raises(ValidationError):
        JobStatusResponse.model_validate({**base, "state": "failed"})
    with pytest.raises(ValidationError):
        JobStatusResponse.model_validate({**base, "state": "ready", "error": {"code": "internal", "message": "x"}})
    for code in ("interrupted", "deleted"):   # P9a error codes
        JobStatusResponse.model_validate({**base, "state": "failed", "error": {"code": code, "message": "m"}})
    with pytest.raises(ValidationError):
        JobStatusResponse.model_validate({**base, "state": "failed", "error": {"code": "made_up", "message": "m"}})


def test_response_and_citation_rules():
    CanonicalQueryResponse.model_validate(response())
    StreamDone.model_validate({**response(), "type": "done"})
    CanonicalSourceAttribution.model_validate(attribution(source_type="video", page_number=None,
                                                          start_timestamp=12.5, end_timestamp=40))
    for bad in (attribution(start_timestamp=1.0),
                attribution(source_type="youtube"),
                attribution(source_type="video", page_number=None, start_timestamp=50, end_timestamp=10),
                attribution(page_number=0)):
        with pytest.raises(ValidationError):
            CanonicalSourceAttribution.model_validate(bad)
    with pytest.raises(ValidationError):   # citations without grounding are never allowed
        CanonicalQueryResponse.model_validate(response(retrieval_metadata={
            "chunks_retrieved": 3, "grounded": False, "model": "m", "search_mode": "hybrid"}))
    with pytest.raises(ValidationError):   # duplicate citation numbers
        CanonicalQueryResponse.model_validate(response(source_attributions=[attribution(), attribution(chunk_id="c2")]))
    with pytest.raises(ValidationError):   # no extra fields can leak out
        CanonicalQueryResponse.model_validate({**response(), "context": "raw chunks"})


def test_seed_request_matches_4c():
    SeedRequest.model_validate({"turns": [{"role": "user", "content": "hi"},
                                          {"role": "assistant", "content": "hello", "timestamp": 1730000000}]})
    for bad in ({"turns": []}, {"turns": [{"role": "system", "content": "x"}]},
                {"turns": [{"role": "user", "content": "x"}] * 21}):
        with pytest.raises(ValidationError):
            SeedRequest.model_validate(bad)


def test_stream_error_matches_4c_detail_field():
    assert StreamError(code="llm_unavailable", detail=SAFE_MESSAGES["llm_unavailable"]).model_dump()["type"] == "error"


def test_error_helpers():
    assert is_canonical_path("/v1/ingest") and is_canonical_path("/api/v1/query/stream")
    assert not is_canonical_path("/api/v1/chat") and not is_canonical_path("/api/v1/sessions/x/history")
    assert code_for_status(404) == "not_found" and code_for_status(500) == "internal"
    assert code_for_status(418) == "invalid_request"
    with pytest.raises(ValueError):
        ApiError(400, "made_up_code")
    r = error_response(401, "unauthorized")
    assert r.status_code == 401 and b'"code":"unauthorized"' in r.body
