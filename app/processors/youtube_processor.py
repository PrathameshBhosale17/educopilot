"""YouTube video transcript extraction.
Fetches timed transcripts from YouTube using ``youtube-transcript-api``
and enriches them with metadata from ``yt-dlp``.  Both libraries are
optional — a clear error is raised if they are missing.
Integrates features from:
  Avdhut-Dani/multimodal-educational-intelligence-copilot
  app/processors/youtube_processor.py
"""
from __future__ import annotations
import logging
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse
logger = logging.getLogger(__name__)
@dataclass(frozen=True)
class YouTubeSegment:
    """A single timed transcript segment from a YouTube video."""
    start: float
    duration: float
    text: str
@dataclass
class YouTubeMetadata:
    """Metadata returned alongside a YouTube transcript."""
    video_id: str
    title: Optional[str] = None
    channel: Optional[str] = None
    duration_seconds: Optional[float] = None
    description: Optional[str] = None
    extra: Dict[str, Any] = field(default_factory=dict)
def _extract_video_id(url: str) -> str:
    """Extract the 11-character YouTube video ID from various URL formats."""
    parsed = urlparse(url)
    if parsed.hostname in ("www.youtube.com", "youtube.com"):
        if parsed.path == "/watch":
            qs = parse_qs(parsed.query)
            if "v" in qs:
                return qs["v"][0]
        elif parsed.path.startswith("/embed/"):
            return parsed.path.split("/")[2]
        elif parsed.path.startswith("/v/"):
            return parsed.path.split("/")[2]
    elif parsed.hostname in ("youtu.be", "www.youtu.be"):
        return parsed.path.lstrip("/").split("?")[0]
    # Regex fallback
    m = re.search(r"(?:v=|/)([0-9A-Za-z_-]{11}).*", url)
    if m:
        return m.group(1)
    return ""
def _fetch_metadata_ytdlp(url: str) -> Dict[str, Any]:
    """Fetch video metadata using yt-dlp (quiet, no download)."""
    try:
        import yt_dlp  # type: ignore
    except ImportError:
        return {}
    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "extract_flat": False,
        # Metadata only: without this, yt-dlp fails with "Requested format is not available" when it
        # cannot pick a downloadable format, and the title is lost (T4AB-05).
        "ignore_no_formats_error": True,
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False) or {}
            return {
                "title": info.get("title"),
                "channel": info.get("uploader") or info.get("channel"),
                "duration_seconds": info.get("duration"),
                "description": (info.get("description") or "")[:500],
            }
    except Exception as exc:
        logger.debug("yt-dlp metadata fetch failed: %s", exc)
        return {}
def process_youtube(
    url: str, language: str = "en"
) -> Tuple[List[YouTubeSegment], YouTubeMetadata]:
    """Return ``(segments, metadata)`` for a YouTube URL.
    Parameters
    ----------
    url:
        Full YouTube URL (watch, youtu.be, embed, etc.).
    language:
        ISO 639-1 language code for the preferred transcript (default: ``"en"``).
    Raises
    ------
    ImportError
        If ``youtube-transcript-api`` is not installed.
    ValueError
        If the URL is invalid or the transcript is unavailable.
    """
    try:
        from youtube_transcript_api import (  # type: ignore
            NoTranscriptFound,
            TranscriptsDisabled,
            VideoUnavailable,
            YouTubeTranscriptApi,
        )
    except ImportError as exc:
        raise ImportError(
            "youtube-transcript-api is required for YouTube ingestion. "
            "Install it with: pip install youtube-transcript-api"
        ) from exc
    video_id = _extract_video_id(url)
    if not video_id:
        raise ValueError(f"Cannot extract a YouTube video ID from: {url!r}")
    # ---- transcript ----
    try:
        raw = YouTubeTranscriptApi.get_transcript(video_id, languages=[language, "en"])
    except (NoTranscriptFound, TranscriptsDisabled) as exc:
        raise ValueError(
            f"No transcript is available for video {video_id!r} in language {language!r}. "
            "The video owner may have disabled captions."
        ) from exc
    except VideoUnavailable as exc:
        raise ValueError(f"YouTube video {video_id!r} is unavailable or private.") from exc
    except Exception as exc:
        raise ValueError(f"Transcript fetch failed for {video_id!r}: {exc}") from exc
    segments = [
        YouTubeSegment(
            start=float(item.get("start", 0)),
            duration=float(item.get("duration", 0)),
            text=item.get("text", "").strip(),
        )
        for item in (raw or [])
        if item.get("text", "").strip()
    ]
    if not segments:
        raise ValueError(f"Transcript for {video_id!r} is empty.")
    # ---- metadata ----
    raw_meta = _fetch_metadata_ytdlp(url)
    meta = YouTubeMetadata(
        video_id=video_id,
        title=raw_meta.get("title"),
        channel=raw_meta.get("channel"),
        duration_seconds=raw_meta.get("duration_seconds"),
        description=raw_meta.get("description"),
    )
    return segments, meta
