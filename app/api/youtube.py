"""YouTube transcript ingestion and RAG indexing.
Accepts a YouTube URL, fetches the timed transcript (via
youtube-transcript-api), chunks and embeds it, then stores the result in
Qdrant exactly like the local video pipeline.
Each chunk's payload carries:
  source_type  = "youtube"
  source       = canonical YouTube URL
  video_id     = 11-char YouTube ID
  start_seconds / end_seconds  (seconds within the video)
  duration_seconds             (total video duration, if available)
"""
from __future__ import annotations
import hashlib
import json
from typing import Optional
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, HttpUrl
from starlette.concurrency import run_in_threadpool
from app.api.ingestion import embed, embedding_collection
from app.services.chunking import contextual_chunks, profile
from app.services.vector_store import ChunkPayload
router = APIRouter(prefix="/api/v1/youtube", tags=["YouTube transcripts"])
class YouTubeIngestRequest(BaseModel):
    """Request body for YouTube ingestion."""
    url: str = Field(
        ...,
        min_length=10,
        max_length=500,
        description="Full YouTube URL (watch, youtu.be, embed formats accepted).",
    )
    language: str = Field(
        default="en",
        min_length=2,
        max_length=10,
        description="Preferred transcript language (ISO 639-1, e.g. 'en', 'hi').",
    )
def _chunk_youtube_segments(segments, settings, title: str):
    """Chunk YouTube transcript segments, mapping each chunk to timestamps."""
    text = " ".join(seg.text for seg in segments)
    # Build character-offset map: (char_start, char_end, segment)
    spans = []
    cursor = 0
    for seg in segments:
        spans.append((cursor, cursor + len(seg.text), seg))
        cursor += len(seg.text) + 1
    parts = contextual_chunks(text, settings, title=title, concept_type="youtube transcript")
    timed: list[tuple] = []
    for part in parts:
        covered = [
            seg for start, end, seg in spans if end > part.start and start < part.end
        ]
        if covered:
            start_s = covered[0].start
            end_s = covered[-1].start + covered[-1].duration
            timed.append((part, start_s, end_s))
    return text, timed
@router.post("/ingest")
async def ingest_youtube(body: YouTubeIngestRequest, request: Request):
    """Fetch a YouTube transcript and index it for RAG search.
    Returns a streaming NDJSON response with events:
    - ``transcript``  — full transcript text and timed segments
    - ``chunks``      — chunk texts and metadata
    - ``progress``    — embedding progress
    - ``stored``      — final storage confirmation
    - ``error``       — on failure
    """
    settings = request.app.state.settings
    # Import processor lazily so missing deps give a 503, not a 500 at startup
    try:
        from app.processors.youtube_processor import process_youtube
    except ImportError as exc:
        raise HTTPException(503, str(exc)) from exc
    try:
        segments, meta = await run_in_threadpool(process_youtube, body.url, body.language)
    except ImportError as exc:
        raise HTTPException(
            503,
            "youtube-transcript-api or yt-dlp is not installed. "
            "Run: pip install youtube-transcript-api yt-dlp",
        ) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:
        raise HTTPException(503, f"YouTube transcript fetch failed: {exc}") from exc
    title = meta.title or meta.video_id or body.url
    text, timed_parts = _chunk_youtube_segments(segments, settings, title)
    if not timed_parts:
        raise HTTPException(422, "No searchable transcript text was produced from this video.")
    if len(timed_parts) > settings.vector_store_batch_cap:
        raise HTTPException(422, "Transcript creates too many chunks. Use a shorter video.")
    # Stable document ID based on model + video
    document_id = hashlib.sha256(
        (
            settings.embedding_model
            + "\0"
            + profile(settings)
            + "\0"
            + meta.video_id
            + "\0"
            + body.language
        ).encode()
    ).hexdigest()[:32]
    collection = embedding_collection(settings)
    manager = request.app.state.vectors
    async def events():
        def event(kind, **values):
            return json.dumps({"type": kind, **values}, ensure_ascii=False) + "\n"
        yield event(
            "transcript",
            document_id=document_id,
            source=body.url,
            video_id=meta.video_id,
            title=meta.title,
            channel=meta.channel,
            duration_seconds=meta.duration_seconds,
            language=body.language,
            text=text,
            segments=[
                {"start": seg.start, "end": seg.start + seg.duration, "text": seg.text}
                for seg in segments
            ],
        )
        yield event(
            "chunks",
            document_id=document_id,
            collection=collection,
            model=settings.embedding_model,
            chunks=[part.text for part, _, _ in timed_parts],
            chunk_metadata=[
                {"start_seconds": start, "end_seconds": end}
                for _, start, end in timed_parts
            ],
        )
        payloads = []
        try:
            for first in range(0, len(timed_parts), 16):
                group = timed_parts[first : first + 16]
                vectors = await embed([part.embedding_text for part, _, _ in group], settings)
                for offset, (part, start, end) in enumerate(group):
                    idx = first + offset
                    payloads.append(
                        ChunkPayload(
                            f"{document_id}:{idx}",
                            document_id,
                            part.text,
                            vectors[offset],
                            {
                                "source": body.url,
                                "source_type": "youtube",
                                "video_id": meta.video_id,
                                "title": meta.title,
                                "channel": meta.channel,
                                "language": body.language,
                                "index": idx,
                                "model": settings.embedding_model,
                                "start_seconds": start,
                                "end_seconds": end,
                                "duration_seconds": meta.duration_seconds,
                                **part.metadata(),
                            },
                        )
                    )
                yield event("progress", embedded=len(payloads), total=len(timed_parts))
            await run_in_threadpool(manager.ensure_collection, collection)
            stored = await run_in_threadpool(manager.upsert_batch, payloads, collection)
            yield event(
                "stored",
                stored=stored,
                collection=collection,
                document_id=document_id,
                transcript_url=f"/api/v1/youtube/{document_id}/transcript",
            )
        except ValueError as exc:
            yield event("error", message=str(exc))
        except Exception as exc:
            logger.error("YouTube embedding/storage failed: %s", exc, exc_info=True)
            yield event(
                "error",
                message="YouTube transcript embedding or storage failed. Check Ollama and Qdrant.",
            )
    import logging
    logger = logging.getLogger(__name__)
    return StreamingResponse(events(), media_type="application/x-ndjson")
@router.get("/{document_id}/transcript")
def get_youtube_transcript(document_id: str, request: Request, format: str = "json"):
    """Retrieve the stored transcript for a YouTube ingestion by document ID."""
    import re
    from fastapi.responses import PlainTextResponse
    from qdrant_client.models import FieldCondition, Filter, MatchValue
    if not re.fullmatch(r"[0-9a-f]{32}", document_id):
        raise HTTPException(422, "Invalid document ID.")
    if format not in {"json", "txt"}:
        raise HTTPException(422, "format must be json or txt.")
    manager = request.app.state.vectors
    collection = embedding_collection(request.app.state.settings)
    names = manager._with_retry("list", manager._client.get_collections)
    if collection not in {item.name for item in names.collections}:
        raise HTTPException(404, "Transcript not found.")
    chunks, offset = [], None
    while True:
        points, offset = manager._with_retry(
            "scroll",
            manager._client.scroll,
            collection_name=collection,
            offset=offset,
            limit=256,
            with_payload=True,
            with_vectors=False,
            scroll_filter=Filter(
                must=[FieldCondition(key="document_id", match=MatchValue(value=document_id))]
            ),
        )
        chunks.extend(dict(p.payload or {}) for p in points)
        if len(chunks) > request.app.state.settings.vector_store_batch_cap:
            raise HTTPException(422, "Transcript exceeds the configured chunk cap.")
        if offset is None:
            break
    chunks = [c for c in chunks if c.get("source_type") == "youtube"]
    if not chunks:
        raise HTTPException(404, "Transcript not found.")
    chunks.sort(key=lambda c: c.get("index", 0))
    text = "".join(c.get("text", "") for c in chunks)
    if format == "txt":
        return PlainTextResponse(
            text,
            headers={"Content-Disposition": "attachment; filename=transcript.txt"},
        )
    return {
        "document_id": document_id,
        "source": chunks[0].get("source"),
        "video_id": chunks[0].get("video_id"),
        "title": chunks[0].get("title"),
        "channel": chunks[0].get("channel"),
        "language": chunks[0].get("language"),
        "duration_seconds": chunks[0].get("duration_seconds"),
        "text": text,
        "chunks": [
            {
                "start_seconds": c.get("start_seconds"),
                "end_seconds": c.get("end_seconds"),
                "text": c.get("text"),
            }
            for c in chunks
        ],
    }