"""Task 8: YouTube transcript failures must be classified by what actually happened.

Found in Task 4 and reproduced again in Task 8 before the fix: `fetch_youtube_transcript` decided between
`fetch_failed` (YouTube unreachable -> 502, "try again later") and `no_text` (no captions -> 422) by the
exception class NAME, so requests' ProxyError and SSLError (ConnectionError subclasses) and
ChunkedEncodingError (connection dropped mid-download) were reported as "this video has no captions".
Genuine caption problems must still be `no_text`.
"""
import socket
from unittest import mock

import pytest
import requests
from youtube_transcript_api import _errors as yt_errors

from app.api.ingest_v1 import _JobFailed, _is_transport_failure, fetch_youtube_transcript

URL = "https://www.youtube.com/watch?v=bSrm9RXwBaI"

TRANSPORT = [
    requests.exceptions.ConnectionError("dns"),
    requests.exceptions.ProxyError("proxy refused"),
    requests.exceptions.SSLError("tls"),
    requests.exceptions.ConnectTimeout("connect"),
    requests.exceptions.ReadTimeout("read"),
    requests.exceptions.ChunkedEncodingError("dropped"),
    socket.timeout("t"),
    socket.gaierror(11001, "getaddrinfo failed"),
    ConnectionResetError("reset"),
]
NOT_TRANSPORT = [
    yt_errors.VideoUnavailable("bSrm9RXwBaI"),
    yt_errors.TranscriptsDisabled("bSrm9RXwBaI"),
    ValueError("parse"),
    KeyError("text"),
]


@pytest.mark.parametrize("exc", TRANSPORT, ids=lambda e: type(e).__name__)
def test_transport_failures_are_fetch_failed(exc):
    assert _is_transport_failure(exc)

    def boom(*a, **k):
        raise exc
    with mock.patch("requests.Session.send", boom):
        with pytest.raises(_JobFailed) as raised:
            fetch_youtube_transcript(URL)
    assert raised.value.code == "fetch_failed"


@pytest.mark.parametrize("exc", NOT_TRANSPORT, ids=lambda e: type(e).__name__)
def test_caption_and_parse_problems_are_not_transport_failures(exc):
    assert not _is_transport_failure(exc)


@pytest.mark.parametrize("exc", [yt_errors.VideoUnavailable("bSrm9RXwBaI"), yt_errors.TranscriptsDisabled("bSrm9RXwBaI")],
                         ids=lambda e: type(e).__name__)
def test_genuine_caption_problems_stay_no_text(exc):
    class Api:
        def list(self, video_id):
            raise exc
    with mock.patch("youtube_transcript_api.YouTubeTranscriptApi", return_value=Api()) as cls:
        cls.list = Api.list                                  # keeps the >= 1.0 code path (instance .list)
        with pytest.raises(_JobFailed) as raised:
            fetch_youtube_transcript(URL)
    assert raised.value.code == "no_text"


@pytest.mark.parametrize("exc", [requests.exceptions.ProxyError("p"), requests.exceptions.SSLError("s")],
                         ids=lambda e: type(e).__name__)
def test_blocked_library_errors_still_fetch_failed(exc):
    # unchanged behaviour for the library's own "blocked" errors is covered in test_youtube_ingest_v1; this
    # checks the newly covered requests subclasses end to end through the same entry point
    def boom(*a, **k):
        raise exc
    with mock.patch("requests.Session.send", boom):
        with pytest.raises(_JobFailed) as raised:
            fetch_youtube_transcript(URL)
    assert raised.value.code == "fetch_failed"
