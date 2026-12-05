"""P9a: ingestion settings and the safe source fetcher (mocked network only; nothing is wired up yet)."""
import asyncio
import hashlib
import logging

import httpx
import pytest
from pydantic import ValidationError

from app.core.config import Settings, normalize_ingest_origin
from app.services.source_fetch import (FetchError, SourceNotAllowed, check_source_url, fetch_to_spool,
                                       size_limit, youtube_video_id)

ORIGIN = "http://localhost:3000"
SECRET = "capability=eyJhbGciOiJIUzI1NiJ9.SECRET-TOKEN"
URL = f"{ORIGIN}/api/local-storage/65f1c2a9e4b0a1b2c3d4e5f6/notes.pdf?{SECRET}"
PDF = b"%PDF-1.7\n" + b"x" * 100
MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 100


def settings(**overrides):
    values = {"ingest_allowed_origins": ORIGIN, "ingest_youtube_enabled": False, "media_max_bytes": 4096,
              "video_max_upload_mb": 1, "ingest_fetch_total_timeout_seconds": 5.0,
              "ingest_fetch_connect_timeout_seconds": 1.0, "ingest_data_dir": "data/ingest"}
    values.update(overrides)
    return Settings(_env_file=None, ollama_enabled=False, **values)


class Recorder:
    """httpx mock transport that records every request it receives."""

    def __init__(self, respond):
        self.requests = []
        self.respond = respond

    def transport(self):
        async def handler(request):
            self.requests.append(request)
            return await self.respond(request)
        return httpx.MockTransport(handler)


def body(data, status=200, headers=None):
    async def respond(request):
        return httpx.Response(status, content=data, headers=headers or {})
    return respond


def streamed(chunks):
    async def respond(request):
        async def gen():
            for chunk in chunks:
                yield chunk
        return httpx.Response(200, content=gen())
    return respond


def fetch(recorder, dest, url=URL, file_type="pdf", **overrides):
    return asyncio.run(fetch_to_spool(url, file_type, dest, settings(**overrides), transport=recorder.transport()))


def leftovers(directory):
    return sorted(p.name for p in directory.iterdir())


# ----------------------------------------------------------------- settings
def test_ingest_defaults_are_closed():
    s = Settings(_env_file=None, ollama_enabled=False, ingest_allowed_origins="", ingest_youtube_enabled=False)
    assert s.ingest_origins() == () and s.ingest_youtube_enabled is False
    assert Settings.model_fields["ingest_allowed_origins"].default == ""
    assert Settings.model_fields["ingest_youtube_enabled"].default is False
    assert Settings.model_fields["ingest_data_dir"].default == "data/ingest"
    assert size_limit("pdf", s) == 25 * 1024 * 1024 and size_limit("mp4", s) == 256 * 1024 * 1024


@pytest.mark.parametrize("raw,expected", [
    ("http://localhost:3000", "http://localhost:3000"),
    ("HTTP://LocalHost:3000/", "http://localhost:3000"),
    ("http://127.0.0.1", "http://127.0.0.1:80"),
    ("http://[::1]:8080", "http://[::1]:8080"),
    ("https://files.example.edu", "https://files.example.edu:443"),
])
def test_origin_normalization(raw, expected):
    assert normalize_ingest_origin(raw) == expected


@pytest.mark.parametrize("raw", [
    "localhost:3000", "ftp://localhost", "http://example.com", "http://user:pw@localhost:3000",
    "http://localhost:3000/path", "http://localhost:3000?x=1", "http://localhost:3000#f", "https://*.example.com",
    "https://ex\u00e4mple.com", "http://localhost:99999", "http://local host", "https://bad_host.com", "",
])
def test_origin_rejections(raw):
    with pytest.raises(ValueError):
        normalize_ingest_origin(raw)


def test_allowed_origins_setting_is_validated_and_normalized():
    s = settings(ingest_allowed_origins=" HTTP://localhost:3000/ , https://files.example.edu,http://localhost:3000")
    assert s.ingest_origins() == ("http://localhost:3000", "https://files.example.edu:443")
    for bad in ("http://example.com", "http://localhost:3000/x", ",".join(f"https://h{i}.edu" for i in range(21))):
        with pytest.raises(ValidationError):
            settings(ingest_allowed_origins=bad)


# ----------------------------------------------------------------- URL checks (no network)
def test_url_must_match_an_allowed_origin_exactly():
    ref = check_source_url(URL, "pdf", settings())
    assert ref.origin == "http://localhost:3000"
    assert ref.path_sha256 == hashlib.sha256(b"/api/local-storage/65f1c2a9e4b0a1b2c3d4e5f6/notes.pdf").hexdigest()
    for bad in ("http://localhost:3001/x.pdf", "https://localhost:3000/x.pdf", "http://127.0.0.1:3000/x.pdf",
                "http://evil.com/x.pdf", "http://localhost:3000@evil.com/x.pdf", "http://user@localhost:3000/x.pdf",
                "http://localhost:3000/x.pdf#frag", "http://localhost:3000\\@evil.com/x.pdf",
                "http://localhost:3000/a b.pdf", "http://localhost:3000/\u00e9.pdf", "file:///etc/passwd"):
        with pytest.raises(SourceNotAllowed):
            check_source_url(bad, "pdf", settings())
    with pytest.raises(SourceNotAllowed):
        check_source_url(URL, "pdf", settings(ingest_allowed_origins=""))
    with pytest.raises(SourceNotAllowed):
        check_source_url(URL, "exe", settings())


def test_errors_never_contain_the_url():
    try:
        check_source_url(f"http://evil.com/x?{SECRET}", "pdf", settings())
    except SourceNotAllowed as exc:
        assert "SECRET" not in str(exc) and "evil" not in str(exc) and "SECRET" not in repr(exc)


def test_youtube_is_disabled_by_default_and_strict_when_enabled():
    with pytest.raises(SourceNotAllowed):
        youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ", settings())
    on = settings(ingest_youtube_enabled=True)
    for good in ("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://youtu.be/dQw4w9WgXcQ",
                 "https://youtube.com/embed/dQw4w9WgXcQ", "https://m.youtube.com/shorts/dQw4w9WgXcQ",
                 "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30"):
        assert youtube_video_id(good, on) == "dQw4w9WgXcQ"
    for bad in ("http://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
                "https://evil.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=short",
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=aaaaaaaaaaa", "https://youtu.be/a/dQw4w9WgXcQ",
                "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ", "https://u@www.youtube.com/watch?v=dQw4w9WgXcQ"):
        with pytest.raises(SourceNotAllowed):
            youtube_video_id(bad, on)


# ----------------------------------------------------------------- fetching (mocked transport)
def test_pdf_is_fetched_to_the_spool(tmp_path):
    rec = Recorder(body(PDF, headers={"content-length": str(len(PDF))}))
    dest = tmp_path / "job.bin"
    result = fetch(rec, dest)
    assert dest.read_bytes() == PDF and result.size == len(PDF)
    assert result.sha256 == hashlib.sha256(PDF).hexdigest()
    assert leftovers(tmp_path) == ["job.bin"]
    request = rec.requests[0]
    assert len(rec.requests) == 1 and request.method == "GET" and request.url.query == SECRET.encode()
    assert "cookie" not in request.headers and "authorization" not in request.headers
    assert request.headers["accept"] == "application/pdf"


def test_mp4_signature_is_accepted(tmp_path):
    fetch(Recorder(body(MP4)), tmp_path / "v.bin", url=URL.replace("notes.pdf", "talk.mp4"), file_type="mp4")
    assert (tmp_path / "v.bin").read_bytes() == MP4


def test_redirects_are_never_followed(tmp_path):
    rec = Recorder(body(b"", status=302, headers={"location": "http://evil.com/steal"}))
    with pytest.raises(FetchError) as info:
        fetch(rec, tmp_path / "job.bin")
    assert info.value.code == "fetch_failed" and len(rec.requests) == 1
    assert leftovers(tmp_path) == []


@pytest.mark.parametrize("status", [401, 403, 404, 500])
def test_non_200_fails(tmp_path, status):
    with pytest.raises(FetchError) as info:
        fetch(Recorder(body(b"%PDF-", status=status)), tmp_path / "job.bin")
    assert info.value.code == "fetch_failed" and leftovers(tmp_path) == []


def test_declared_size_over_limit_is_refused_before_reading(tmp_path):
    with pytest.raises(FetchError) as info:
        fetch(Recorder(body(PDF, headers={"content-length": "999999"})), tmp_path / "job.bin")
    assert info.value.code == "file_too_large" and leftovers(tmp_path) == []


def test_streamed_size_over_limit_is_refused(tmp_path):
    chunks = [b"%PDF-1.7"] + [b"x" * 1024] * 8          # 8 KiB > 4096 limit, no content-length
    with pytest.raises(FetchError) as info:
        fetch(Recorder(streamed(chunks)), tmp_path / "job.bin")
    assert info.value.code == "file_too_large" and leftovers(tmp_path) == []


def test_mp4_limit_uses_video_max_upload_mb(tmp_path):
    big = MP4 + b"\x00" * (1024 * 1024)                 # just over 1 MiB
    with pytest.raises(FetchError) as info:
        fetch(Recorder(streamed([big])), tmp_path / "v.bin", url=URL.replace("notes.pdf", "v.mp4"), file_type="mp4")
    assert info.value.code == "file_too_large"


@pytest.mark.parametrize("data,file_type", [(b"<html>login</html>", "pdf"), (b"", "pdf"), (PDF, "mp4"), (MP4, "pdf")])
def test_wrong_signature_is_refused(tmp_path, data, file_type):
    with pytest.raises(FetchError) as info:
        fetch(Recorder(body(data)), tmp_path / "job.bin", file_type=file_type)
    assert info.value.code == "unsupported_type" and leftovers(tmp_path) == []


def test_total_timeout(tmp_path):
    async def slow(request):
        await asyncio.sleep(5)
        return httpx.Response(200, content=PDF)
    with pytest.raises(FetchError) as info:
        fetch(Recorder(slow), tmp_path / "job.bin", ingest_fetch_total_timeout_seconds=0.2)
    assert info.value.code == "fetch_failed" and leftovers(tmp_path) == []


def test_connection_errors_fail_cleanly(tmp_path):
    async def refuse(request):
        raise httpx.ConnectError("connection refused", request=request)
    with pytest.raises(FetchError) as info:
        fetch(Recorder(refuse), tmp_path / "job.bin")
    assert info.value.code == "fetch_failed" and info.value.__cause__ is None


def test_disallowed_url_makes_no_request(tmp_path):
    rec = Recorder(body(PDF))
    for url in ("http://evil.com/x.pdf", URL):
        with pytest.raises(FetchError) as info:
            asyncio.run(fetch_to_spool(url, "pdf", tmp_path / "job.bin", settings(ingest_allowed_origins="https://a.edu"),
                                       transport=rec.transport()))
        assert info.value.code == "fetch_failed"
    assert rec.requests == []


def test_youtube_is_never_fetched_over_http(tmp_path):
    rec = Recorder(body(PDF))
    with pytest.raises(FetchError) as info:
        asyncio.run(fetch_to_spool("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "youtube", tmp_path / "j.bin",
                                   settings(ingest_youtube_enabled=True), transport=rec.transport()))
    assert info.value.code == "unsupported_type" and rec.requests == []


def test_existing_spool_file_is_never_overwritten(tmp_path):
    dest = tmp_path / "job.bin"
    dest.write_bytes(b"original")
    rec = Recorder(body(PDF))
    with pytest.raises(FileExistsError):
        fetch(rec, dest)
    assert dest.read_bytes() == b"original" and rec.requests == []


def test_signed_query_never_reaches_logs(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    fetch(Recorder(body(PDF)), tmp_path / "ok.bin")                       # httpx logs the request at INFO
    with pytest.raises(FetchError):
        fetch(Recorder(body(b"", status=404)), tmp_path / "missing.bin")
    with pytest.raises(FetchError):
        fetch(Recorder(body(b"nope")), tmp_path / "bad.bin")
    text = "\n".join(record.getMessage() for record in caplog.records)
    assert "HTTP Request" in text                                           # the httpx line was captured...
    assert "SECRET" not in text and "capability=" not in text              # ...without the query string
    assert "notes.pdf" not in "\n".join(r.getMessage() for r in caplog.records if r.name == "app.source_fetch")


def test_a_url_two_parsers_read_differently_is_refused(monkeypatch):
    from app.services import source_fetch
    monkeypatch.setattr(source_fetch, "_httpx_origin", lambda url: "http://evil.com:80")
    with pytest.raises(SourceNotAllowed):
        check_source_url(URL, "pdf", settings())

    def unparseable(url):
        raise httpx.InvalidURL("bad")
    monkeypatch.setattr(source_fetch, "_httpx_origin", unparseable)
    with pytest.raises(SourceNotAllowed):
        check_source_url(URL, "pdf", settings())
