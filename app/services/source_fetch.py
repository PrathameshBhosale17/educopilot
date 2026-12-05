"""Safe retrieval of Team 4C source files for ingestion (P9a: not wired to any route or worker).

Team 4C sends ``file_url``: for locally stored files a short-lived (10 minute)
capability URL whose query string is a signed token; for YouTube the video URL.

Rules enforced here:

- PDF/MP4 sources are fetched only from an origin (scheme, host and port) that
  exactly matches ``Settings.ingest_origins()``; empty allow-list = nothing.
  The origin is computed twice (urllib and httpx) and must agree, so a URL
  that two parsers read differently is refused.
- No user info, fragments, backslashes, whitespace or non-ASCII in the URL.
- Redirects are never followed (any status other than 200 fails), proxies from
  the environment are ignored, no cookies or credentials are sent.
- Size limits: PDF ``media_max_bytes`` (25 MiB), MP4 ``video_max_upload_mb``
  (256 MB). Checked against Content-Length and again while streaming.
- The first bytes must match the declared type (``%PDF-`` / MP4 ``ftyp``).
- Bytes go to a new temp file (exclusive create) that is renamed to the spool
  path only when complete; an existing spool file is never overwritten; the
  temp file is removed on any failure.
- The URL is never logged, stored or put into an exception: only its origin
  and a SHA-256 of its path (``SourceRef``). The query string is never kept,
  and a filter on the ``httpx`` logger strips query strings from httpx's own
  request log lines (process-wide; it only ever removes information).
- YouTube URLs are only parsed here (strict host and 11-character video id)
  and only when ``ingest_youtube_enabled`` is true; they are never fetched
  over HTTP by this module.
- There is no workspace parameter anywhere: callers key results by the
  verified token's workspace (see app.services.ingest_store).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
import re
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qs, urlsplit

import httpx

from app.core.config import normalize_ingest_origin

logger = logging.getLogger("app.source_fetch")


class _RedactQueryFilter(logging.Filter):
    """httpx logs every request URL at INFO level; strip query strings (signed capabilities)."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(_redact(value) for value in record.args)
        return True


def _redact(value: object) -> object:
    if isinstance(value, httpx.URL):
        return str(value.copy_with(query=None, fragment=None))
    if isinstance(value, str) and "?" in value:
        return value.split("?", 1)[0] + "?<redacted>"
    return value


_HTTPX_LOGGER = logging.getLogger("httpx")
if not any(isinstance(existing, _RedactQueryFilter) for existing in _HTTPX_LOGGER.filters):
    _HTTPX_LOGGER.addFilter(_RedactQueryFilter())

FetchErrorCode = Literal["fetch_failed", "unsupported_type", "file_too_large"]
_URL_RE = re.compile(r"^[\x21-\x7e]{8,2048}$")       # visible ASCII only, no spaces
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
YOUTUBE_HOSTS = frozenset({"www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"})
_ACCEPT = {"pdf": "application/pdf", "mp4": "video/mp4"}


class SourceNotAllowed(ValueError):
    """The URL may not be used as a source (checked before any network access).

    The message is fixed; ``reason`` is a short internal label without the URL.
    """

    def __init__(self, reason: str) -> None:
        super().__init__("the source URL is not allowed")
        self.reason = reason


class FetchError(Exception):
    """Fetching failed. ``code`` is a job error code; the message never contains the URL."""

    def __init__(self, code: FetchErrorCode) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class SourceRef:
    """What may be logged or stored about a source: never the URL itself."""
    origin: str
    path_sha256: str


@dataclass(frozen=True)
class FetchResult:
    sha256: str
    size: int


def _split(url: object):
    if not isinstance(url, str) or not _URL_RE.match(url) or "\\" in url or "#" in url:
        raise SourceNotAllowed("malformed")
    parts = urlsplit(url)
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise SourceNotAllowed("userinfo")
    try:
        origin = normalize_ingest_origin(f"{parts.scheme}://{parts.netloc}")
    except ValueError:
        raise SourceNotAllowed("origin") from None
    return parts, origin


def _httpx_origin(url: str) -> str:
    parsed = httpx.URL(url)
    host = parsed.host
    host = f"[{host}]" if ":" in host else host
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return f"{parsed.scheme}://{host}:{port}"


def youtube_video_id(url: str, settings) -> str:
    """The 11-character video id of a YouTube URL, or ``SourceNotAllowed``."""
    if not settings.ingest_youtube_enabled:
        raise SourceNotAllowed("youtube disabled")
    parts, origin = _split(url)
    scheme, _, host_port = origin.partition("://")
    host, _, port = host_port.rpartition(":")
    if scheme != "https" or port != "443" or host not in YOUTUBE_HOSTS:
        raise SourceNotAllowed("youtube host")
    candidate = None
    if host == "youtu.be":
        if parts.path.count("/") == 1:
            candidate = parts.path[1:]
    elif parts.path == "/watch":
        values = parse_qs(parts.query).get("v", [])
        candidate = values[0] if len(values) == 1 else None
    else:
        match = re.fullmatch(r"/(?:embed|shorts|live)/([^/]+)", parts.path)
        candidate = match.group(1) if match else None
    if candidate is None or not _VIDEO_ID_RE.match(candidate):
        raise SourceNotAllowed("youtube video id")
    return candidate


def check_source_url(url: str, file_type: str, settings) -> SourceRef:
    """Validate a source URL for ``file_type`` without any network access."""
    if file_type == "youtube":
        video_id = youtube_video_id(url, settings)
        return SourceRef("https://www.youtube.com:443", hashlib.sha256(video_id.encode("ascii")).hexdigest())
    if file_type not in _ACCEPT:
        raise SourceNotAllowed("file type")
    parts, origin = _split(url)
    if origin not in settings.ingest_origins():
        raise SourceNotAllowed("origin not allowed")
    try:
        same = _httpx_origin(url) == origin
    except Exception:   # httpx refuses to parse it at all
        same = False
    if not same:
        raise SourceNotAllowed("ambiguous URL")
    return SourceRef(origin, hashlib.sha256((parts.path or "/").encode("ascii")).hexdigest())


def size_limit(file_type: str, settings) -> int:
    if file_type == "pdf":
        return int(settings.media_max_bytes)
    if file_type == "mp4":
        return int(settings.video_max_upload_mb) * 1024 * 1024
    raise ValueError("no size limit for this file type")


def _signature_matches(file_type: str, head: bytes) -> bool:
    if file_type == "pdf":
        return head.startswith(b"%PDF-")
    return len(head) >= 8 and head[4:8] == b"ftyp"


async def fetch_to_spool(url: str, file_type: str, destination: str | os.PathLike[str], settings, *,
                         transport: httpx.AsyncBaseTransport | None = None) -> FetchResult:
    """Download a PDF/MP4 source to ``destination`` (which must not exist).

    Raises ``FetchError`` (``fetch_failed``, ``file_too_large`` or
    ``unsupported_type``) and ``FileExistsError`` if ``destination`` exists.
    A URL that is not allowed fails as ``fetch_failed`` without any request.
    """
    if file_type not in _ACCEPT:
        raise FetchError("unsupported_type")
    try:
        ref = check_source_url(url, file_type, settings)
    except SourceNotAllowed as exc:
        logger.warning("source fetch refused before any request: %s", exc.reason)
        raise FetchError("fetch_failed") from None
    destination = Path(destination)
    if destination.exists():
        raise FileExistsError("the spool file already exists")
    limit = size_limit(file_type, settings)
    timeout = httpx.Timeout(settings.ingest_fetch_total_timeout_seconds,
                            connect=settings.ingest_fetch_connect_timeout_seconds)
    temp = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.part")
    digest = hashlib.sha256()
    size = 0
    head = b""
    code: FetchErrorCode | None = None
    try:
        async with asyncio.timeout(settings.ingest_fetch_total_timeout_seconds):
            async with httpx.AsyncClient(transport=transport, timeout=timeout, follow_redirects=False,
                                         trust_env=False, headers={"Accept": _ACCEPT[file_type]}) as client:
                async with client.stream("GET", url) as response:
                    if response.status_code != 200:
                        raise FetchError("fetch_failed")
                    declared = response.headers.get("content-length")
                    if declared is not None:
                        if not declared.isdigit():
                            raise FetchError("fetch_failed")
                        if int(declared) > limit:
                            raise FetchError("file_too_large")
                    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
                    with os.fdopen(os.open(temp, flags, 0o600), "wb") as handle:
                        async for block in response.aiter_bytes():
                            size += len(block)
                            if size > limit:
                                raise FetchError("file_too_large")
                            if len(head) < 8:
                                head += block[:8 - len(head)]
                            digest.update(block)
                            handle.write(block)
                        handle.flush()
                        os.fsync(handle.fileno())
        if not _signature_matches(file_type, head):
            raise FetchError("unsupported_type")
        if destination.exists():
            raise FileExistsError("the spool file already exists")
        os.rename(temp, destination)   # on Windows this also refuses an existing target
        return FetchResult(digest.hexdigest(), size)
    except FetchError as exc:
        code = exc.code
        raise
    except (httpx.HTTPError, TimeoutError, OSError) as exc:
        if isinstance(exc, FileExistsError) and not isinstance(exc, httpx.HTTPError):
            raise
        code = "fetch_failed"
        raise FetchError("fetch_failed") from None
    finally:
        with contextlib.suppress(OSError):
            temp.unlink()
        if code is not None:
            logger.warning("source fetch failed: %s (origin=%s, path_sha256=%s)", code, ref.origin,
                           ref.path_sha256[:12])
