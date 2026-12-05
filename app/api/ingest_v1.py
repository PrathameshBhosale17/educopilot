"""Team 4C-facing ingestion (P9c-min): synchronous PDF ingest with page-accurate chunks.

Wire contract = Team 4C's own client (team4c/services/teamA/client.ts, types/teamA.ts):

- POST /v1/ingest                {document_id, file_type, file_url[, title]}
      -> 200 {job_id, document_id, generation, state:"ready", error:null, chunks_indexed}
         only after the new generation is indexed AND activated. Any failure is a non-2xx
         error envelope (4C marks the file failed and may retry with the same document_id).
- GET  /v1/ingest/jobs/{job_id}  -> the job status (404 for unknown or another workspace's job)
- DELETE /v1/documents/{document_id} -> {document_id, state:"deleted"} (idempotent). The document stops being
  retrievable immediately (no active generation; P9b) and its chunks are removed from the vector store.

Both routes require a verified service token for audience ``team4a-ingestion`` (scope
``ingest``); the workspace comes only from that token. ``pdf``, ``mp4`` and ``youtube`` are accepted.
An ``mp4`` is fetched like a PDF (allow-listed origin, size limit, ``ftyp`` signature), its speech is
transcribed locally with the existing ``app.services.video_transcriber`` (faster-whisper, CPU) and the
timed speech segments are chunked with the same timestamp-preserving chunker as YouTube. YouTube is only
accepted when ``INGEST_YOUTUBE_ENABLED`` is true; its timed captions are fetched with the
existing ``app.processors.youtube_processor`` and chunked with ``app.api.youtube``'s
timestamp-preserving chunker (start_seconds/end_seconds on every chunk). Pipeline per request:

  create_job (new generation) -> fetch_to_spool (allow-listed origin, size and %PDF- checks)
  -> extract text page by page -> chunk each page (page_number on every chunk) -> embed
  -> upsert chunks tagged with the generation (chunk ids unique per generation)
  -> activate the generation (only now citable; P9b) -> complete the job
  -> delete every other generation's chunks of that document.

A failure before activation leaves the previous generation active and citable; partial chunks
of the failed generation are never retrievable (P9b) and are removed by the next successful
cleanup. Nothing here logs or stores the file URL.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import logging
import re
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.api.ingestion import embed, tenant_embedding_collection
from app.core.auth import ServicePrincipal, require_service_principal
from app.core.errors import ApiError
from app.models.canonical import IDENTIFIER_PATTERN, DeleteDocumentResponse, IngestRequest
from app.services.chunking import contextual_chunks
from app.services.ingest_store import (IngestStore, IngestStoreError, InvalidTransition, JobConflict, QueueFull,
                                       StoreCorrupt)
from app.services.source_fetch import (FetchError, SourceNotAllowed, check_source_url, fetch_to_spool,
                                       youtube_video_id)
from app.services.vector_store import ChunkPayload, ChunkValidationError, VectorStoreUnavailable

logger = logging.getLogger("app.ingest_v1")

AUDIENCE = "team4a-ingestion"
router = APIRouter(tags=["Team 4C ingestion"])
_principal = require_service_principal(AUDIENCE)

MAX_PDF_PAGES = 2000
MAX_EXTRACTED_CHARS = 2_000_000
MAX_CHUNKS = 5000
EMBED_BATCH = 16
YOUTUBE_FETCH_TIMEOUT_SECONDS = 120
MAX_TITLE_CHARS = 512
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")

# Job error code -> HTTP status seen by 4C (lib/ingestion.ts describeIngestionFailure).
_FAILURE_STATUS = {
    "fetch_failed": (502, "upstream_unavailable"),
    "unsupported_type": (422, "unsupported_type"),
    "file_too_large": (413, "payload_too_large"),
    "extract_failed": (422, "invalid_request"),
    "no_text": (422, "invalid_request"),
    "too_long": (413, "payload_too_large"),
    "embed_failed": (502, "upstream_unavailable"),
    "internal": (503, "upstream_unavailable"),
    "interrupted": (503, "upstream_unavailable"),
    "deleted": (409, "conflict"),
}


class _JobFailed(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


# ----------------------------------------------------------------- store access
def get_ingest_store(state) -> IngestStore:
    """The process's ingest store. Opened (and recovered once) on first ingest use, so app
    start-up and query-only deployments never create ingest folders."""
    store = getattr(state, "ingest_store", None)
    if store is None:
        store = IngestStore(Path(state.settings.ingest_data_dir))
        state.ingest_store = store
    if not getattr(state, "ingest_recovered", False):
        _recover(state, store)
        state.ingest_recovered = True
    return store


def _recover(state, store: IngestStore) -> None:
    """Restart recovery. There is no background worker in P9c-min, so a job that recovery
    re-queues can never finish: it is failed as ``interrupted`` (its document can be
    re-submitted). Pending chunk clean-ups are retried."""
    report = store.recover(retention_seconds=state.settings.ingest_job_retention_days * 86400)
    for workspace_id, job_id in report.requeued:
        with contextlib.suppress(IngestStoreError):
            store.fail(workspace_id, job_id, "interrupted")
        with contextlib.suppress(OSError):
            store.spool_path(job_id).unlink()
    if report.corrupt_files:
        logger.error("ingest store recovery found %d unreadable record file(s)", len(report.corrupt_files))
    for task in store.pending_cleanups():
        _cleanup(state, store, task.workspace_id, task.document_id, task.keep_generation)


def _cleanup(state, store: IngestStore, workspace_id: str, document_id: str, keep_generation: int | None) -> bool:
    """Delete the document's chunks except ``keep_generation``; clear the flag only if unchanged."""
    from app.services.ingest_store import CleanupTask
    collection = tenant_embedding_collection(state.settings)
    try:
        if state.vectors.tenant_collection_exists(collection):
            state.vectors.delete_tenant_document(collection, workspace_id, document_id, keep_generation)
        return store.cleanup_done(CleanupTask(workspace_id, document_id, keep_generation))
    except (VectorStoreUnavailable, ChunkValidationError, StoreCorrupt, OSError):
        logger.warning("chunk clean-up deferred (will retry on the next recovery)")
        return False
    except Exception as exc:  # noqa: BLE001 - e.g. an embedded-Qdrant sqlite3 error; never a 500 for 4C
        # The document is already non-citable (no active generation, P9b); its clean-up stays pending.
        logger.warning("chunk clean-up deferred after %s (will retry on the next recovery)", type(exc).__name__)
        return False


def _semaphore(state) -> asyncio.Semaphore:
    sem = getattr(state, "ingest_semaphore", None)
    if sem is None:
        sem = asyncio.Semaphore(state.settings.ingest_fetch_concurrency)
        state.ingest_semaphore = sem
    return sem


# ----------------------------------------------------------------- PDF -> page chunks
def extract_pdf_pages(data: bytes) -> list[tuple[int, str]]:
    """[(page_number, text)] for every page with a text layer (1-based, physical page order)."""
    from pypdf import PdfReader
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            try:
                reader.decrypt("")
            except Exception:   # noqa: BLE001 - password-protected
                raise _JobFailed("extract_failed") from None
        if len(reader.pages) > MAX_PDF_PAGES:
            raise _JobFailed("too_long")
        pages: list[tuple[int, str]] = []
        total = 0
        for number, page in enumerate(reader.pages, start=1):
            text = (page.extract_text() or "").replace("\x00", "").strip()
            if text:
                total += len(text)
                if total > MAX_EXTRACTED_CHARS:
                    raise _JobFailed("too_long")
                pages.append((number, text))
    except _JobFailed:
        raise
    except Exception:   # noqa: BLE001 - malformed PDF
        raise _JobFailed("extract_failed") from None
    if not pages:
        raise _JobFailed("no_text")
    return pages


def page_chunks(pages: list[tuple[int, str]], settings, title: str) -> list[tuple[int, object]]:
    """[(page_number, ContextChunk)]; chunks never span pages, so every citation page is exact."""
    out = []
    for number, text in pages:
        for part in contextual_chunks(text, settings, title=title):
            out.append((number, part))
            if len(out) > MAX_CHUNKS:
                raise _JobFailed("too_long")
    if not out:
        raise _JobFailed("no_text")
    return out


# ----------------------------------------------------------------- YouTube -> timed chunks
PREFERRED_TRANSCRIPT_LANGUAGES = ("en",)
_BLOCKED_ERRORS = ("RequestBlocked", "IpBlocked", "YouTubeRequestFailed", "PoTokenRequired")


def _is_transport_failure(exc: BaseException) -> bool:
    """Task 8: True for network/transport failures (YouTube unreachable), which must be reported as
    ``fetch_failed`` ("try again later"), never as ``no_text`` ("no captions"). Previously only class NAMES
    containing "Timeout"/"Connection" counted, so requests' ProxyError, SSLError (both ConnectionError
    subclasses) and ChunkedEncodingError (connection dropped mid-download) were reported as missing captions."""
    try:
        import requests
        transport = (requests.exceptions.ConnectionError, requests.exceptions.Timeout,
                     requests.exceptions.ChunkedEncodingError)
    except ImportError:                                           # pragma: no cover - requests ships with the library
        transport = ()
    import socket
    return isinstance(exc, transport + (ConnectionError, TimeoutError, socket.timeout, socket.gaierror))


def fetch_youtube_transcript(url: str):
    """``(segments, metadata, language_code)`` for a YouTube URL.

    English captions are preferred (manual, then auto-generated); otherwise the video's own caption track
    is used (manual first), so a lecture with only Hindi auto-generated captions is still ingested, in
    Hindi, with its timestamps (audit finding 2026-10-29: all three test videos only have ``hi`` captions).
    youtube-transcript-api >= 1.0 is used when installed (0.6.x can no longer fetch captions: ParseError);
    otherwise the existing ``process_youtube`` path. Failures become job error codes (``no_text``:
    private/unavailable/caption-less; ``fetch_failed``: network or blocked). Messages are never logged.
    """
    from app.processors.youtube_processor import YouTubeMetadata, YouTubeSegment, _extract_video_id
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
    except ImportError:
        raise _JobFailed("internal") from None
    if not hasattr(YouTubeTranscriptApi, "list") or not callable(getattr(YouTubeTranscriptApi(), "list", None)):
        try:                                                     # youtube-transcript-api 0.6.x
            from app.processors.youtube_processor import process_youtube
            segments, meta = process_youtube(url, "en")
            return segments, meta, "en"
        except ValueError as exc:
            if str(exc).startswith("Transcript fetch failed"):
                raise _JobFailed("fetch_failed") from None
            raise _JobFailed("no_text") from None
    video_id = _extract_video_id(url)
    try:
        listing = list(YouTubeTranscriptApi().list(video_id))
        if not listing:
            raise _JobFailed("no_text")
        def rank(t):
            preferred = t.language_code.split("-")[0] in PREFERRED_TRANSCRIPT_LANGUAGES
            return (0 if preferred else 1, 1 if t.is_generated else 0)
        transcript = sorted(listing, key=rank)[0]
        raw = transcript.fetch()
        items = raw.to_raw_data() if hasattr(raw, "to_raw_data") else raw
    except _JobFailed:
        raise
    except Exception as exc:  # noqa: BLE001 - library error classes differ between versions
        if (type(exc).__name__ in _BLOCKED_ERRORS or "Timeout" in type(exc).__name__
                or "Connection" in type(exc).__name__ or _is_transport_failure(exc)):
            raise _JobFailed("fetch_failed") from None
        raise _JobFailed("no_text") from None
    segments = [YouTubeSegment(start=float(i.get("start", 0)), duration=float(i.get("duration", 0)),
                               text=str(i.get("text", "")).strip()) for i in items if str(i.get("text", "")).strip()]
    if not segments:
        raise _JobFailed("no_text")
    title = None
    try:
        from app.processors.youtube_processor import _fetch_metadata_ytdlp
        title = _fetch_metadata_ytdlp(url).get("title")
    except Exception:  # noqa: BLE001 - title is optional
        title = None
    return segments, YouTubeMetadata(video_id=video_id, title=title), transcript.language_code


def _plain_title(value) -> str | None:
    if not isinstance(value, str):
        return None
    value = _CONTROL_CHARS.sub(" ", value).strip()
    return value[:MAX_TITLE_CHARS] or None


YOUTUBE_CONCEPT_TYPE = "youtube transcript"
VIDEO_CONCEPT_TYPE = "video transcript"
# Private key carried on a YouTube record's source metadata through _index only (never stored):
# [(char_start, char_end, start_seconds, end_seconds)] of the transcript segments in that chunk.
_SEGMENT_SPANS = "_segment_spans"
_SENTENCE_END = re.compile(r"(?<=[.!?।])\s+")         # । = Devanagari danda (Hindi captions)
_WHITESPACE = re.compile(r"\s+")


def youtube_chunks(segments, settings, title: str,
                   concept_type: str = YOUTUBE_CONCEPT_TYPE) -> list[tuple[object, float, float, list]]:
    """[(ContextChunk, start_seconds, end_seconds, segment_spans)] built from whole caption segments.

    DF-03c (Team 4C-owned; replaces the use of app.api.youtube._chunk_youtube_segments): consecutive
    caption segments are packed into a chunk while the chunk fits the same limits the shared chunker
    applies (``chunk_max_chars`` and the embedding budget, with the same title/"youtube transcript"
    prefix). A chunk therefore always ends at a segment boundary, and its time range is exactly the
    range of its own segments. A single segment too long for one chunk is split at sentence, then word
    boundaries; each piece keeps only that segment's own time range (a timestamp is never interpolated
    or widened to neighbouring content). Character offsets (start/end) refer to the segment texts joined
    by single spaces, as before.
    """
    from app.services.chunking import ContextChunk, clip_bytes

    budget = settings.embedding_context_tokens - 16
    max_chars = min(settings.chunk_max_chars, settings.max_chunk_text_length)
    labels = [str(v).replace("\n", " ") for v in (title, concept_type) if v]
    prefix = clip_bytes(" | ".join(labels), min(160, budget // 3)) + "\n\n"

    def fits(text: str) -> bool:
        return len(text) <= max_chars and len((prefix + text).encode()) <= budget

    # Segment positions in the space-joined transcript; caption timestamps are kept as given.
    timeline, pieces, cursor = [], [], 0
    for seg in segments:
        text = str(seg.text)
        if not text.strip():
            continue
        start_s = float(seg.start)
        end_s = max(start_s, start_s + float(seg.duration))
        timeline.append((cursor, cursor + len(text), start_s, end_s, text))
        pieces.append(text)
        cursor += len(text) + 1
    full_text = " ".join(pieces)

    out: list[tuple[object, float, float, list]] = []

    def emit(spans: list, split: bool) -> None:
        char_start, char_end = spans[0][0], spans[-1][1]
        text = full_text[char_start:char_end]
        chunk = ContextChunk(text, char_start, char_end, (), prefix + text, split)
        out.append((chunk, min(s[2] for s in spans), max(s[3] for s in spans), spans))
        if len(out) > MAX_CHUNKS:
            raise _JobFailed("too_long")

    def split_segment(char_start: int, start_s: float, end_s: float, text: str) -> None:
        offset = 0
        while offset < len(text):
            rest = text[offset:]
            window = clip_bytes(rest[:max_chars], budget - len(prefix.encode()))
            stop = len(window)
            if stop < len(rest):
                cuts = list(_SENTENCE_END.finditer(window)) or list(_WHITESPACE.finditer(window))
                if cuts and cuts[-1].end() > 0:
                    stop = cuts[-1].end()
            if stop <= 0:
                raise _JobFailed("too_long")       # the embedding budget cannot hold one character
            piece = rest[:stop]
            if piece.strip():
                emit([(char_start + offset, char_start + offset + stop, start_s, end_s)], True)
            offset += stop

    group: list = []
    for item in timeline:
        char_start, char_end, start_s, end_s, text = item
        if group and fits(full_text[group[0][0]:char_end]):
            group.append(item[:4])
            continue
        if group:
            emit(group, False)
            group = []
        if fits(text):
            group = [item[:4]]
        else:
            split_segment(char_start, start_s, end_s, text)
    if group:
        emit(group, False)
    if not out:
        raise _JobFailed("no_text")
    return out


def _segment_starts(source: dict) -> list[int]:
    """Character offsets where a caption segment starts (preferred split points); [] for PDFs."""
    return [span[0] for span in source.get(_SEGMENT_SPANS) or ()]


def _source_for(part, source: dict) -> dict:
    """The stored source metadata of one (possibly split) chunk.

    DF-03d: a YouTube chunk's start/end seconds are recomputed from the caption segments its own
    text overlaps, so a half produced by _halves never inherits its parent's full time range.
    The private segment list is never stored. PDF metadata is returned unchanged.
    """
    spans = source.get(_SEGMENT_SPANS)
    if spans is None:
        return source
    out = {key: value for key, value in source.items() if key != _SEGMENT_SPANS}
    covered = [span for span in spans if span[1] > part.start and span[0] < part.end]
    if covered:
        start = min(span[2] for span in covered)
        out["start_seconds"] = float(start)
        out["end_seconds"] = float(max(start, max(span[3] for span in covered)))
    return out


# ----------------------------------------------------------------- routes
async def _ingest_body(request: Request) -> IngestRequest:
    try:
        return IngestRequest.model_validate_json(await request.body())
    except ValidationError as exc:
        raise RequestValidationError([{**e, "loc": ("body", *e["loc"])} for e in exc.errors()]) from None


def _fail(store: IngestStore, workspace: str, job_id: str, code: str) -> None:
    with contextlib.suppress(IngestStoreError, OSError):
        store.fail(workspace, job_id, code)


@router.post("/v1/ingest")
async def ingest(request: Request, principal: ServicePrincipal = Depends(_principal)):
    body = await _ingest_body(request)
    state = request.app.state
    settings = state.settings
    workspace = principal.workspace_id
    if body.file_type not in ("pdf", "mp4", "youtube"):
        raise ApiError(422, "unsupported_type", reason="only pdf, mp4 and youtube are ingested")
    if body.file_type == "youtube" and not settings.ingest_youtube_enabled:
        raise ApiError(422, "unsupported_type", reason="youtube ingestion is disabled")
    try:
        ref = check_source_url(body.file_url, body.file_type, settings)
    except SourceNotAllowed as exc:
        raise ApiError(422, "invalid_request", reason=f"source url refused: {exc.reason}") from None
    try:
        store = await run_in_threadpool(get_ingest_store, state)
        job = await run_in_threadpool(lambda: store.create_job(
            workspace, body.document_id, body.file_type, queue_max=settings.ingest_queue_max, title=body.title,
            source_origin=ref.origin, source_path_sha256=ref.path_sha256))
    except JobConflict:
        raise ApiError(409, "conflict", reason="document already has an open job") from None
    except QueueFull:
        raise ApiError(429, "busy", reason="ingest queue full") from None
    except (StoreCorrupt, OSError):
        raise ApiError(503, "upstream_unavailable", reason="ingest store") from None

    spool = store.spool_path(job.job_id)
    try:
        async with _semaphore(state):
            if body.file_type == "youtube":
                chunks_indexed = await _run_youtube(state, store, job, body)
            elif body.file_type == "mp4":
                chunks_indexed = await _run_video(state, store, job, body, spool)
            else:
                chunks_indexed = await _run(state, store, job, body, spool)
    except _JobFailed as exc:
        await run_in_threadpool(_fail, store, workspace, job.job_id, exc.code)
        status, code = _FAILURE_STATUS[exc.code]
        logger.warning("ingest job failed: %s", exc.code)
        raise ApiError(status, code, reason=f"ingest failed: {exc.code}") from None
    except Exception:
        await run_in_threadpool(_fail, store, workspace, job.job_id, "internal")
        logger.exception("ingest job failed unexpectedly")
        raise ApiError(503, "upstream_unavailable", reason="ingest failed: internal") from None
    finally:
        with contextlib.suppress(OSError):
            spool.unlink()
    record = store.get_job(workspace, job.job_id)
    status = record.to_status() if record is not None else None
    if status is None or status.state != "ready" or status.chunks_indexed != chunks_indexed:
        raise ApiError(503, "upstream_unavailable", reason="job record not ready after indexing")
    return JSONResponse(status.model_dump(mode="json"))


async def _run(state, store: IngestStore, job, body: IngestRequest, spool: Path) -> int:
    settings = state.settings
    workspace, document_id = job.workspace_id, job.document_id
    title = body.title or f"{document_id}.pdf"

    # 1. fetch (allow-listed origin, size limit, %PDF- signature; URL never logged)
    try:
        fetched = await fetch_to_spool(body.file_url, "pdf", spool, settings,
                                       transport=getattr(state, "ingest_transport", None))
    except FetchError as exc:
        raise _JobFailed(exc.code) from None
    except FileExistsError:
        raise _JobFailed("internal") from None
    await run_in_threadpool(store.mark_spooled, workspace, job.job_id, fetched.sha256, fetched.size)
    await run_in_threadpool(store.start_processing, workspace, job.job_id)

    # 2. extract page by page, chunk within pages
    data = await run_in_threadpool(spool.read_bytes)
    pages = await run_in_threadpool(extract_pdf_pages, data)
    parts = await run_in_threadpool(page_chunks, pages, settings, title)
    records = [(part, {"source_type": "pdf", "title": title, "page_number": page}) for page, part in parts]
    return await _index(state, store, job, records)


async def _run_youtube(state, store: IngestStore, job, body: IngestRequest) -> int:
    settings = state.settings
    workspace = job.workspace_id
    video_id = youtube_video_id(body.file_url, settings)          # already validated; never logged

    # 1. timed captions (network: YouTube); bounded wait
    try:
        fetched = await asyncio.wait_for(run_in_threadpool(fetch_youtube_transcript, body.file_url),
                                         timeout=YOUTUBE_FETCH_TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        raise _JobFailed("fetch_failed") from None
    segments, meta = fetched[0], fetched[1]
    language = fetched[2] if len(fetched) > 2 else "en"
    transcript = "\n".join(f"{seg.start:.3f} {seg.text}" for seg in segments).encode("utf-8")
    if len(transcript) > MAX_EXTRACTED_CHARS:
        raise _JobFailed("too_long")
    await run_in_threadpool(store.mark_spooled, workspace, job.job_id, hashlib.sha256(transcript).hexdigest(),
                            len(transcript))
    await run_in_threadpool(store.start_processing, workspace, job.job_id)

    # 2. chunk with timestamps
    title = body.title or _plain_title(getattr(meta, "title", None)) or f"YouTube video {video_id}"
    timed = await run_in_threadpool(youtube_chunks, segments, settings, title)
    records = [(part, {"source_type": "youtube", "title": title, "video_id": video_id, "language": language,
                       "start_seconds": start, "end_seconds": end, _SEGMENT_SPANS: spans})
               for part, start, end, spans in timed]
    return await _index(state, store, job, records)


def _transcriber(state):
    """The process's shared speech model (loaded on first MP4 ingest, then kept in memory)."""
    transcriber = getattr(state, "video_transcriber", None)
    if transcriber is None:
        from app.services.video_transcriber import VideoTranscriber
        transcriber = VideoTranscriber(state.settings)
        state.video_transcriber = transcriber
    return transcriber


def transcribe_video(state, path: Path):
    """``[YouTubeSegment]`` (start, duration, text) for the speech in a local video file."""
    from app.processors.youtube_processor import YouTubeSegment
    try:
        speech, _duration = _transcriber(state).transcribe(path)
    except ValueError as exc:
        message = str(exc)
        if "no audio" in message or "No speech" in message:
            raise _JobFailed("no_text") from None
        if "duration" in message or "length limit" in message:
            raise _JobFailed("too_long") from None
        raise _JobFailed("extract_failed") from None
    except RuntimeError:
        raise _JobFailed("internal") from None
    return [YouTubeSegment(start=float(seg.start), duration=max(0.0, float(seg.end) - float(seg.start)),
                           text=seg.text) for seg in speech]


async def _run_video(state, store: IngestStore, job, body: IngestRequest, spool: Path) -> int:
    settings = state.settings
    workspace, document_id = job.workspace_id, job.document_id
    title = body.title or f"{document_id}.mp4"

    # 1. fetch (allow-listed origin, video size limit, ftyp signature; URL never logged)
    try:
        fetched = await fetch_to_spool(body.file_url, "mp4", spool, settings,
                                       transport=getattr(state, "ingest_transport", None))
    except FetchError as exc:
        raise _JobFailed(exc.code) from None
    except FileExistsError:
        raise _JobFailed("internal") from None
    await run_in_threadpool(store.mark_spooled, workspace, job.job_id, fetched.sha256, fetched.size)
    await run_in_threadpool(store.start_processing, workspace, job.job_id)

    # 2. transcribe the speech locally (timestamps from the model), chunk on segment boundaries
    segments = await run_in_threadpool(transcribe_video, state, spool)
    timed = await run_in_threadpool(youtube_chunks, segments, settings, title, VIDEO_CONCEPT_TYPE)
    records = [(part, {"source_type": "video", "title": title,
                       "start_seconds": start, "end_seconds": end, _SEGMENT_SPANS: spans})
               for part, start, end, spans in timed]
    return await _index(state, store, job, records)


CONTEXT_ERROR = "exceeds the model context"     # app.api.ingestion.embed's message for an Ollama 400
MAX_SPLIT_DEPTH = 4


def _halves(part, boundaries=()):
    """Split a ContextChunk near its middle; both halves keep the chunk's prefix.

    ``boundaries`` are absolute character offsets where a caption segment starts (YouTube only).
    DF-03d: the cut prefers the segment boundary nearest the middle, so each half holds whole
    segments; otherwise (PDFs, or no boundary near the middle) the whitespace nearest the middle.
    """
    import dataclasses
    text = part.text
    prefix = part.embedding_text[:len(part.embedding_text) - len(text)] if part.embedding_text.endswith(text) else ""
    middle = len(text) // 2
    near_middle = [b - part.start for b in boundaries
                   if 0 < b - part.start < len(text) and abs(b - part.start - middle) <= middle // 2]
    cut = min(near_middle, key=lambda i: abs(i - middle)) if near_middle else max(
        (i for i in range(1, len(text)) if text[i - 1].isspace() and abs(i - middle) <= middle // 2),
        key=lambda i: -abs(i - middle), default=middle)
    left, right = text[:cut], text[cut:]
    out = []
    for piece, offset in ((left, 0), (right, cut)):
        if piece.strip():
            out.append(dataclasses.replace(part, text=piece, start=part.start + offset,
                                           end=part.start + offset + len(piece), embedding_text=prefix + piece,
                                           split_block=True))
    return out


async def _embed_fitting(part, settings, depth: int = 0, boundaries=()):
    """[(chunk, vector)]: the chunk itself, or its halves (recursively) if it is too long for the model."""
    try:
        return [(part, (await embed([part.embedding_text], settings))[0])]
    except ValueError as exc:
        if CONTEXT_ERROR not in str(exc) or depth >= MAX_SPLIT_DEPTH or len(part.text) < 32:
            raise
    out = []
    for half in _halves(part, boundaries):
        out.extend(await _embed_fitting(half, settings, depth + 1, boundaries))
    return out


async def _index(state, store: IngestStore, job, records: list[tuple[object, dict]]) -> int:
    """Embed, index, activate and clean up; ``records`` = [(ContextChunk, source metadata)]."""
    settings = state.settings
    workspace, document_id, generation = job.workspace_id, job.document_id, job.generation
    parts = records

    # 3. embed (a chunk that exceeds the embedding model's real context is split, same page/time span)
    vectors: list[list[float]] = []
    embedded: list[tuple[object, dict]] = []
    try:
        for start in range(0, len(parts), EMBED_BATCH):
            batch = parts[start:start + EMBED_BATCH]
            try:
                vectors.extend(await embed([part.embedding_text for part, _ in batch], settings))
                embedded.extend(batch)
            except ValueError as exc:
                if CONTEXT_ERROR not in str(exc):
                    raise
                for part, source in batch:
                    for piece, vector in await _embed_fitting(part, settings, boundaries=_segment_starts(source)):
                        embedded.append((piece, source)); vectors.append(vector)
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        raise _JobFailed("embed_failed") from None
    parts = embedded
    if len(vectors) != len(parts) or len(parts) > MAX_CHUNKS:
        raise _JobFailed("embed_failed")

    payloads = [
        ChunkPayload(f"{document_id}:g{generation}:{index}", document_id, part.text, vector,
                     {"index": index, **_source_for(part, source), "generation": generation,
                      "model": settings.embedding_model,
                      **part.metadata()},
                     workspace)
        for index, ((part, source), vector) in enumerate(zip(parts, vectors))
    ]

    # 4. index (not yet citable: P9b only returns the active generation)
    if not await run_in_threadpool(store.may_publish, workspace, document_id, generation):
        raise _JobFailed("deleted")
    collection = tenant_embedding_collection(settings)
    try:
        await run_in_threadpool(state.vectors.ensure_tenant_collection, collection)
        cap = min(1000, settings.vector_store_batch_cap)
        for start in range(0, len(payloads), cap):
            await run_in_threadpool(state.vectors.upsert_tenant_batch, collection, workspace,
                                    payloads[start:start + cap])
    except (VectorStoreUnavailable, ChunkValidationError):
        raise _JobFailed("internal") from None

    # 5. activate, then complete; only now is the new generation citable
    if not await run_in_threadpool(store.activate, workspace, document_id, generation):
        raise _JobFailed("deleted")
    try:
        await run_in_threadpool(store.complete, workspace, job.job_id, len(payloads))
    except InvalidTransition:
        raise _JobFailed("deleted") from None

    # 6. remove every other generation (and legacy chunks) of this document; best effort
    await run_in_threadpool(_cleanup, state, store, workspace, document_id, generation)
    return len(payloads)


_DOCUMENT_ID_RE = re.compile(IDENTIFIER_PATTERN)


@router.delete("/v1/documents/{document_id}")
async def delete_document(document_id: str, request: Request, principal: ServicePrincipal = Depends(_principal)):
    """Delete one document of the caller's workspace (P6 contract). Idempotent; another workspace's
    document with the same id is never touched."""
    if not _DOCUMENT_ID_RE.match(document_id):
        raise ApiError(422, "invalid_request", reason="invalid document id")
    state = request.app.state
    workspace = principal.workspace_id
    try:
        store = await run_in_threadpool(get_ingest_store, state)
        await run_in_threadpool(store.mark_deleted, workspace, document_id)   # not citable from here on
    except (StoreCorrupt, OSError):
        raise ApiError(503, "upstream_unavailable", reason="ingest store") from None
    # Remove every chunk of the document (all generations, legacy included). If the vector store is
    # unavailable the clean-up stays pending and is retried on the next recovery; retrieval already
    # excludes the document's generation-tagged chunks.
    removed = await run_in_threadpool(_cleanup, state, store, workspace, document_id, None)
    if not removed:
        logger.warning("document deleted; chunk clean-up deferred")
    body = DeleteDocumentResponse(document_id=document_id)
    return JSONResponse(body.model_dump(mode="json"))


@router.get("/v1/ingest/jobs/{job_id}")
async def job_status(job_id: str, request: Request, principal: ServicePrincipal = Depends(_principal)):
    state = request.app.state
    store = getattr(state, "ingest_store", None)
    if store is None:
        root = Path(state.settings.ingest_data_dir)
        if not (root / "jobs").is_dir():
            raise ApiError(404, "not_found", reason="no ingest store")
        store = await run_in_threadpool(get_ingest_store, state)
    record = await run_in_threadpool(store.get_job, principal.workspace_id, job_id)
    if record is None:
        raise ApiError(404, "not_found", reason="unknown job")
    return JSONResponse(record.to_status().model_dump(mode="json"))
