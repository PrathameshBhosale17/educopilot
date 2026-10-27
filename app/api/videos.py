"""Streamed video upload, local speech transcription, and RAG indexing."""
import hashlib
import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import PlainTextResponse, StreamingResponse
from qdrant_client.models import FieldCondition, Filter, MatchValue
from starlette.concurrency import run_in_threadpool

from app.api.ingestion import embed, embedding_collection
from app.services.chunking import profile
from app.services.vector_store import ChunkPayload
from app.services.video_transcriber import transcript_chunks


router = APIRouter(prefix="/api/v1/videos", tags=["Video transcripts"])
VIDEO_SUFFIXES = {".mp4", ".mov", ".mkv", ".webm"}


@router.post("/ingest")
async def ingest_video(request: Request, filename: str,
                       subject: str | None = None,
                       language: str | None = None):
    settings = request.app.state.settings
    if (not filename or len(filename) > 200 or "/" in filename or "\\" in filename
            or Path(filename).suffix.lower() not in VIDEO_SUFFIXES):
        raise HTTPException(422, "Upload an .mp4, .mov, .mkv, or .webm video with a simple filename.")
    maximum = settings.video_max_upload_mb * 1024 * 1024
    digest = hashlib.sha256()
    size = 0
    with TemporaryDirectory(prefix="rag-video-") as directory:
        path = Path(directory) / ("upload" + Path(filename).suffix.lower())
        with path.open("wb") as output:
            async for block in request.stream():
                size += len(block)
                if size > maximum:
                    raise HTTPException(413, f"Video exceeds {settings.video_max_upload_mb} MiB.")
                digest.update(block)
                output.write(block)
        if not size:
            raise HTTPException(422, "Upload a nonempty video file.")
        try:
            segments, duration = await run_in_threadpool(request.app.state.video_transcriber.transcribe, path)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(503, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(503, "Video transcription is unavailable. Check the local model download.") from exc

    text, timed_parts = transcript_chunks(segments, settings, filename)
    if not timed_parts:
        raise HTTPException(422, "No searchable transcript text was produced.")
    if len(timed_parts) > settings.vector_store_batch_cap:
        raise HTTPException(422, "Transcript creates too many chunks; use a shorter video.")
    document_id = hashlib.sha256((settings.embedding_model + "\0" + profile(settings) + "\0"
        + settings.video_whisper_model + "\0" + filename + "\0" + digest.hexdigest()).encode()).hexdigest()[:32]
    collection = embedding_collection(settings)
    manager = request.app.state.vectors

    async def events():
        def event(kind, **values):
            return json.dumps({"type": kind, **values}, ensure_ascii=False) + "\n"
        yield event("transcript", document_id=document_id, source=filename, duration_seconds=duration,
                    text=text, segments=[{"start": s.start, "end": s.end, "text": s.text} for s in segments])
        yield event("chunks", document_id=document_id, collection=collection,
                    model=settings.embedding_model, chunks=[part.text for part, _, _ in timed_parts],
                    chunk_metadata=[{"start_seconds": start, "end_seconds": end}
                                    for _, start, end in timed_parts])
        payloads = []
        try:
            for first in range(0, len(timed_parts), 16):
                group = timed_parts[first:first + 16]
                vectors = await embed([part.embedding_text for part, _, _ in group], settings)
                for offset, (part, start, end) in enumerate(group):
                    index = first + offset
                    payloads.append(ChunkPayload(f"{document_id}:{index}", document_id,
                        part.text, vectors[offset], {"source": filename, "source_type": "video",
                        "index": index, "model": settings.embedding_model,
                        "start_seconds": start, "end_seconds": end,
                        "duration_seconds": duration,
                        **(({"subject": subject} if subject else {})),
                        **(({"language": language} if language else {})),
                        **part.metadata()}))
                yield event("progress", embedded=len(payloads), total=len(timed_parts))
            await run_in_threadpool(manager.ensure_collection, collection)
            stored = await run_in_threadpool(manager.upsert_batch, payloads, collection)
            yield event("stored", stored=stored, collection=collection, document_id=document_id,
                        transcript_url=f"/api/v1/videos/{document_id}/transcript")
        except ValueError as exc:
            yield event("error", message=str(exc))
        except Exception:
            yield event("error", message="Video transcript embedding or storage failed. Check Ollama and Qdrant, then retry.")
    return StreamingResponse(events(), media_type="application/x-ndjson")


@router.get("/{document_id}/transcript")
def get_transcript(document_id: str, request: Request, format: str = "json"):
    if not re.fullmatch(r"[0-9a-f]{32}", document_id):
        raise HTTPException(422, "Invalid video document ID.")
    if format not in {"json", "txt"}:
        raise HTTPException(422, "format must be json or txt.")
    manager = request.app.state.vectors
    collection = embedding_collection(request.app.state.settings)
    names = manager._with_retry("list", manager._client.get_collections)
    if collection not in {item.name for item in names.collections}:
        raise HTTPException(404, "Transcript not found.")
    chunks, offset = [], None
    while True:
        points, offset = manager._with_retry("scroll", manager._client.scroll,
            collection_name=collection, offset=offset, limit=256, with_payload=True,
            with_vectors=False, scroll_filter=Filter(must=[FieldCondition(
                key="document_id", match=MatchValue(value=document_id))]))
        chunks.extend(dict(point.payload or {}) for point in points)
        if len(chunks) > request.app.state.settings.vector_store_batch_cap:
            raise HTTPException(422, "Transcript exceeds the configured chunk cap.")
        if offset is None:
            break
    chunks = [chunk for chunk in chunks if chunk.get("source_type") == "video"]
    if not chunks:
        raise HTTPException(404, "Transcript not found.")
    chunks.sort(key=lambda chunk: chunk["index"])
    text = "".join(chunk["text"] for chunk in chunks)
    if format == "txt":
        return PlainTextResponse(text, headers={"Content-Disposition": "attachment; filename=transcript.txt"})
    return {"document_id": document_id, "source": chunks[0]["source"],
            "duration_seconds": chunks[0]["duration_seconds"], "text": text,
            "chunks": [{"start_seconds": chunk["start_seconds"],
                        "end_seconds": chunk["end_seconds"], "text": chunk["text"]}
                       for chunk in chunks]}
