"""Audit fix (2026-10-29): YouTube URLs submitted by Team 4C are ingested through /v1/ingest.

4C sends {document_id, file_type:"youtube", file_url:<the YouTube URL>}. The backend fetches the timed
captions with the existing youtube_processor, chunks them with the existing timestamp-preserving
chunker and indexes them like a PDF generation; citations carry start/end seconds.

Synthetic: real app, in-memory Qdrant, fake embedder/model; the transcript fetch is replaced by a
fake (no network).
"""
import sys

import pytest

import app.api.ingest_v1 as ingest_v1
from app.core.config import Settings
from app.processors.youtube_processor import YouTubeMetadata, YouTubeSegment
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from tests._p8_support import A, B, FakeChat, answer_json, auth, p8_app, query_body
from tests.test_ingest_v1 import DOC, FakeEmbed, ingest_auth, ingest_settings, points

URL = "https://youtu.be/bSrm9RXwBaI?si=share-token"
CITED = answer_json("Answer [C1].", ["C1"])

SEGMENTS = [YouTubeSegment(0.0, 4.0, "Welcome to the lecture on operating systems."),
            YouTubeSegment(4.0, 5.0, "Today we discuss paging and virtual memory in detail."),
            YouTubeSegment(300.0, 6.0, "Zebra fact: thrashing happens when page faults dominate."),
            YouTubeSegment(306.0, 4.0, "That is the end of the lecture.")]


class FakeTranscript:
    def __init__(self, segments=SEGMENTS, title="OS Lecture 7", error=None):
        self.segments, self.title, self.error, self.urls = segments, title, error, []

    def __call__(self, url):
        self.urls.append(url)
        if self.error:
            raise ingest_v1._JobFailed(self.error)
        return list(self.segments), YouTubeMetadata(video_id="bSrm9RXwBaI", title=self.title)


def yt_settings(tmp_path, enabled=True, chunk_size=None):
    base = ingest_settings(tmp_path).model_dump()
    base["ingest_youtube_enabled"] = enabled
    if chunk_size:
        base["chunk_max_chars"] = chunk_size
    return Settings(**base, _env_file=None)


@pytest.fixture
def make_env(tmp_path, monkeypatch):
    def build(enabled=True, transcript=None):
        s = yt_settings(tmp_path, enabled)
        monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
        monkeypatch.setattr(ingest_v1, "embed", FakeEmbed())
        fake = transcript or FakeTranscript()
        monkeypatch.setattr(ingest_v1, "fetch_youtube_transcript", fake)
        monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", no_audio)   # never the network in tests
        return fake
    return build


def no_audio(state, url):
    """The audio fallback, unavailable (as when the download is blocked)."""
    raise ingest_v1._JobFailed("fetch_failed")


def submit_yt(client, url=URL, document_id=DOC, workspace=A):
    return client.post("/v1/ingest", json={"document_id": document_id, "file_type": "youtube", "file_url": url},
                       headers=ingest_auth(workspace))


def test_youtube_ingest_indexes_timed_chunks_and_cites_timestamps(tmp_path, make_env):
    fake = make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client)
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["state"] == "ready" and body["generation"] == 1 and body["chunks_indexed"] >= 1
        assert fake.urls == [URL]
        stored = points(vectors, collection)
        assert len(stored) == body["chunks_indexed"]
        for chunk in stored:
            md = chunk.metadata
            assert md["source_type"] == "youtube" and md["video_id"] == "bSrm9RXwBaI"
            assert md["title"] == "OS Lecture 7" and md["generation"] == 1
            assert 0.0 <= md["start_seconds"] <= md["end_seconds"] <= 310.0
        [citation] = client.post("/api/v1/query", json=query_body("Zebra thrashing"),
                                 headers=auth(A)).json()["source_attributions"]
        assert citation["document_id"] == DOC and citation["document_title"] == "OS Lecture 7"
        assert citation["page_number"] is None and citation["section_heading"] is None
        assert 0.0 <= citation["start_timestamp"] <= citation["end_timestamp"] <= 310.0


def test_timestamps_follow_the_segments_of_each_chunk(tmp_path, monkeypatch, make_env):
    """With a small chunk size the late segment lands in its own chunk with its own start time."""
    make_env()
    s = yt_settings(tmp_path, chunk_size=120)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        stored = points(vectors, collection)
        spans = sorted((c.metadata["start_seconds"], c.metadata["end_seconds"], c.text) for c in stored)
        assert [(s, e) for s, e, _ in spans] == [(0.0, 9.0), (300.0, 310.0)]
        assert "Welcome" in spans[0][2] and "Zebra" in spans[1][2]


@pytest.mark.parametrize("code, status", [("no_text", 422), ("fetch_failed", 502), ("internal", 503)])
def test_transcript_failures_fail_the_job_and_index_nothing(tmp_path, make_env, code, status):
    make_env(transcript=FakeTranscript(error=code))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client)
        assert r.status_code == status
        assert "youtu" not in r.text                                      # the URL is never echoed
        assert points(vectors, collection) == []
        assert app.state.ingest_store.active_generations(A) == {}
        [job] = app.state.ingest_store._all_jobs()
        assert job.state == "failed" and job.error_code == code
        # a retry with the same document id works and produces exactly one generation's chunks
    make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client)
        assert r.status_code == 200 and r.json()["generation"] == 2
        assert {c.metadata["generation"] for c in points(vectors, collection)} == {2}


def test_youtube_disabled_is_unsupported(tmp_path, make_env):
    fake = make_env(enabled=False)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client)
        assert r.status_code == 422 and r.json()["error"]["code"] == "unsupported_type"
        assert fake.urls == []


@pytest.mark.parametrize("url", [
    "http://youtu.be/bSrm9RXwBaI",                         # not https
    "https://evil.example/watch?v=bSrm9RXwBaI",            # not a YouTube host
    "https://www.youtube.com/watch?v=short",               # not an 11-character id
    "https://www.youtube.com/playlist?list=PL123",
    "https://youtu.be.evil.example/bSrm9RXwBaI",
])
def test_non_youtube_urls_are_refused_before_any_fetch(tmp_path, make_env, url):
    fake = make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client, url=url)
        assert r.status_code == 422 and fake.urls == []


def test_resubmitting_the_same_video_replaces_chunks_without_duplicates(tmp_path, make_env):
    make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        first = submit_yt(client).json()
        second = submit_yt(client).json()
        assert second["generation"] == first["generation"] + 1
        stored = points(vectors, collection)
        assert len(stored) == second["chunks_indexed"]
        assert {c.metadata["generation"] for c in stored} == {second["generation"]}


def test_youtube_document_is_workspace_scoped_and_deletable(tmp_path, make_env):
    make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client, workspace=A).status_code == 200
        assert client.post("/api/v1/query", json=query_body("Zebra"), headers=auth(B)).json()[
            "source_attributions"] == []
        assert client.delete(f"/v1/documents/{DOC}", headers=ingest_auth(A)).status_code == 200
        body = client.post("/api/v1/query", json=query_body("Zebra"), headers=auth(A)).json()
        assert body["answer"] == INSUFFICIENT_CONTEXT and body["source_attributions"] == []
        assert points(vectors, collection) == []


def test_metadata_title_is_sanitised_and_has_a_fallback(tmp_path, make_env):
    make_env(transcript=FakeTranscript(title="Bad\x00\ntitle"))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        assert {c.metadata["title"] for c in points(vectors, collection)} == {"Bad  title"}
        cache = ingest_v1._caption_cache_path(app.state.settings, "bSrm9RXwBaI")
    cache.unlink()                                       # the second phase must fetch (and miss) a title again
    make_env(transcript=FakeTranscript(title=None))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        assert {c.metadata["title"] for c in points(vectors, collection)} == {"YouTube video bSrm9RXwBaI"}


class _OldApi:                                    # youtube-transcript-api 0.6.x: static API only
    @staticmethod
    def get_transcript(*a, **k):
        raise AssertionError("not used: process_youtube is patched")


def _fake_library(monkeypatch, api_class):
    import types
    module = types.ModuleType("youtube_transcript_api")
    module.YouTubeTranscriptApi = api_class
    monkeypatch.setitem(sys.modules, "youtube_transcript_api", module)


def test_fetch_youtube_transcript_maps_processor_errors(monkeypatch):
    import app.processors.youtube_processor as yp
    _fake_library(monkeypatch, _OldApi)

    def raiser(message):
        def f(url, language="en"):
            raise ValueError(message)
        return f
    for message, code in [("No transcript is available for video 'x'", "no_text"),
                          ("YouTube video 'x' is unavailable or private.", "no_text"),
                          ("Transcript for 'x' is empty.", "no_text"),
                          ("Transcript fetch failed for 'x': boom", "fetch_failed")]:
        monkeypatch.setattr(yp, "process_youtube", raiser(message))
        with pytest.raises(ingest_v1._JobFailed) as info:
            ingest_v1.fetch_youtube_transcript(URL)
        assert info.value.code == code


class _Track:
    def __init__(self, code, generated, items=None, error=None):
        self.language_code, self.is_generated, self._items, self._error = code, generated, items, error

    def fetch(self):
        if self._error:
            raise self._error
        return self._items or [{"start": 1.5, "duration": 2.0, "text": f"{self.language_code} text"}]


def _new_api(tracks=None, list_error=None):
    class Api:                                    # youtube-transcript-api >= 1.0: instance API
        def list(self, video_id):
            assert video_id == "bSrm9RXwBaI"
            if list_error:
                raise list_error
            return tracks
    return Api


@pytest.mark.parametrize("tracks, expected", [
    ([_Track("hi", True), _Track("en", True), _Track("en", False)], "en"),       # manual English first
    ([_Track("hi", False), _Track("en", True)], "en"),                           # any English before other languages
    ([_Track("hi", True), _Track("ta", False)], "ta"),                           # else a manual track
    ([_Track("hi", True)], "hi"),                                                # else the auto-generated one
])
def test_new_library_prefers_english_then_falls_back_to_the_videos_own_captions(monkeypatch, tracks, expected):
    import app.processors.youtube_processor as yp
    _fake_library(monkeypatch, _new_api(tracks))
    monkeypatch.setattr(ingest_v1, "youtube_title", lambda video_id: None)      # oEmbed unavailable (no network)
    monkeypatch.setattr(yp, "_fetch_metadata_ytdlp", lambda url: {"title": "Lecture"})
    segments, meta, language = ingest_v1.fetch_youtube_transcript(URL)
    assert language == expected and meta.title == "Lecture" and meta.video_id == "bSrm9RXwBaI"
    assert [(s.start, s.duration, s.text) for s in segments] == [(1.5, 2.0, f"{expected} text")]


def test_title_comes_from_oembed_before_yt_dlp(monkeypatch):
    import app.processors.youtube_processor as yp
    _fake_library(monkeypatch, _new_api([_Track("en", False)]))
    asked = []
    monkeypatch.setattr(ingest_v1, "youtube_title", lambda video_id: asked.append(video_id) or "OS Lecture 7")
    monkeypatch.setattr(yp, "_fetch_metadata_ytdlp", lambda url: pytest.fail("yt-dlp must not be needed"))
    _, meta, _ = ingest_v1.fetch_youtube_transcript(URL)
    assert meta.title == "OS Lecture 7" and asked == ["bSrm9RXwBaI"]


def test_oembed_title_is_optional(monkeypatch):
    def broken(*args, **kwargs):
        raise ingest_v1.httpx.ConnectError("offline")
    monkeypatch.setattr(ingest_v1.httpx, "get", broken)
    assert ingest_v1.youtube_title("bSrm9RXwBaI") is None
    assert ingest_v1.youtube_title("not-an-id") is None


def test_captions_fetched_once_are_reused_for_retries_and_other_workspaces(tmp_path, make_env):
    fake = make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        assert submit_yt(client, document_id="another-doc", workspace=B).status_code == 200
        assert len(fake.urls) == 1                             # the second ingest made no YouTube request
        titles = {c.metadata["title"] for c in points(vectors, collection)}
        assert titles == {"OS Lecture 7"}


def test_unreadable_caption_cache_is_ignored(tmp_path, make_env):
    fake = make_env()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        path = ingest_v1._caption_cache_path(app.state.settings, "bSrm9RXwBaI")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{not json", encoding="utf-8")
        assert submit_yt(client).status_code == 200 and len(fake.urls) == 1
        assert ingest_v1.cached_captions(app.state.settings, "bSrm9RXwBaI") is not None   # rewritten


def test_new_library_errors_map_to_job_codes(monkeypatch):
    import app.processors.youtube_processor as yp
    monkeypatch.setattr(ingest_v1, "youtube_title", lambda video_id: None)
    monkeypatch.setattr(yp, "_fetch_metadata_ytdlp", lambda url: {})
    RequestBlocked = type("RequestBlocked", (Exception,), {})
    TranscriptsDisabled = type("TranscriptsDisabled", (Exception,), {})
    for api, code in [(_new_api(list_error=RequestBlocked("blocked")), "fetch_failed"),
                      (_new_api(list_error=TranscriptsDisabled("off")), "no_text"),
                      (_new_api([]), "no_text"),
                      (_new_api([_Track("hi", True, error=RequestBlocked("x"))]), "fetch_failed"),
                      (_new_api([_Track("hi", True, items=[{"start": 0, "duration": 1, "text": "  "}])]), "no_text")]:
        _fake_library(monkeypatch, api)
        with pytest.raises(ingest_v1._JobFailed) as info:
            ingest_v1.fetch_youtube_transcript(URL)
        assert info.value.code == code


def test_caption_language_is_recorded_on_every_chunk(tmp_path, make_env):
    fake = FakeTranscript()
    make_env(transcript=lambda url: (*fake(url), "hi"))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        assert {c.metadata["language"] for c in points(vectors, collection)} == {"hi"}


# ----------------------------------------------------------------- DF-03c / DF-03d: caption-accurate timestamps
# Auto-generated captions carry no punctuation, so the shared character chunker cut them mid-caption and
# citations started inside a caption; a chunk split for the embedding model also inherited its parent's
# whole time range. Every caption below has unique tokens so each stored chunk can be traced back to the
# exact captions its text comes from.

def unpunctuated_captions(count, words=5, start=0.0, step=3.0, tag="cap"):
    return [YouTubeSegment(start + i * step, step, " ".join(f"{tag}{i:03d}w{k}" for k in range(words)))
            for i in range(count)]


def captions_in(text, captions):
    """The captions whose words occur in ``text`` (in transcript order)."""
    tokens = set(text.split())
    return [c for c in captions if tokens.intersection(c.text.split())]


def is_whole_captions(text, captions):
    """True when ``text`` is exactly a run of complete captions (no caption cut part-way)."""
    covered = captions_in(text, captions)
    return bool(covered) and text.split() == " ".join(c.text for c in covered).split()


class ContextLimitedEmbed:
    """Rejects any input longer than ``limit`` characters the way app.api.ingestion.embed reports an
    Ollama context overflow, forcing the oversized-chunk split path (_embed_fitting / _halves)."""

    def __init__(self, limit):
        self.limit = limit

    async def __call__(self, texts, settings):
        if any(len(t) > self.limit for t in texts):
            raise ValueError(f"Embedding input {ingest_v1.CONTEXT_ERROR}. Use a model with a larger context.")
        return [[1.0, 0.0] for _ in texts]


def test_chunks_of_unpunctuated_captions_align_with_whole_caption_boundaries(tmp_path, monkeypatch, make_env):
    captions = unpunctuated_captions(40)
    make_env(transcript=FakeTranscript(segments=captions))
    s = yt_settings(tmp_path, chunk_size=200)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        stored = sorted(points(vectors, collection), key=lambda c: c.metadata["start_char"])
        assert len(stored) >= 5                                   # the transcript really was chunked
        for chunk in stored:
            covered = captions_in(chunk.text, captions)
            assert is_whole_captions(chunk.text, captions), chunk.text
            assert chunk.metadata["start_seconds"] == covered[0].start
            assert chunk.metadata["end_seconds"] == covered[-1].start + covered[-1].duration
            assert len(chunk.text) <= 200 and chunk.metadata["split_block"] is False
        # lossless and in order: every caption appears exactly once
        assert " ".join(c.text for c in stored).split() == " ".join(c.text for c in captions).split()


def test_a_split_chunk_gets_the_time_range_of_its_own_captions(tmp_path, monkeypatch, make_env):
    captions = unpunctuated_captions(30)
    make_env(transcript=FakeTranscript(segments=captions))
    s = yt_settings(tmp_path, chunk_size=400)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    monkeypatch.setattr(ingest_v1, "embed", ContextLimitedEmbed(limit=260))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client)
        assert r.status_code == 200, r.text
        stored = sorted(points(vectors, collection), key=lambda c: c.metadata["start_char"])
        split = [c for c in stored if c.metadata["split_block"]]
        assert len(split) >= 2                                    # the split path really ran
        ranges = []
        for chunk in stored:
            covered = captions_in(chunk.text, captions)
            # split at caption boundaries, and each piece's range is exactly its own captions' range
            assert is_whole_captions(chunk.text, captions), chunk.text
            assert chunk.metadata["start_seconds"] == covered[0].start
            assert chunk.metadata["end_seconds"] == covered[-1].start + covered[-1].duration
            ranges.append((chunk.metadata["start_seconds"], chunk.metadata["end_seconds"]))
        # no piece inherits its parent's (or a sibling's) range: ranges are distinct and do not overlap
        assert len(set(ranges)) == len(ranges)
        assert all(prev_end <= next_start for (_, prev_end), (next_start, _) in zip(ranges, ranges[1:]))
        assert " ".join(c.text for c in stored).split() == " ".join(c.text for c in captions).split()


def test_an_oversized_caption_is_split_losslessly_and_keeps_its_own_time_range(tmp_path, monkeypatch, make_env):
    before = unpunctuated_captions(3, tag="pre")
    big = YouTubeSegment(9.0, 40.0, " ".join(f"big{k:03d}" for k in range(120)))   # ~840 chars, no punctuation
    after = unpunctuated_captions(3, start=49.0, tag="post")
    captions = [*before, big, *after]
    make_env(transcript=FakeTranscript(segments=captions))
    s = yt_settings(tmp_path, chunk_size=150)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        stored = sorted(points(vectors, collection), key=lambda c: c.metadata["start_char"])
        pieces = [c for c in stored if big in captions_in(c.text, captions)]
        assert len(pieces) >= 2                                   # the caption really exceeded one chunk
        for piece in pieces:
            # a piece holds only the oversized caption's text (never mixed with a neighbour) ...
            assert captions_in(piece.text, captions) == [big], piece.text
            # ... and keeps exactly that caption's original range, neither narrowed nor widened
            assert (piece.metadata["start_seconds"], piece.metadata["end_seconds"]) == (9.0, 49.0)
            assert piece.metadata["split_block"] is True and len(piece.text) <= 150
        assert " ".join(p.text for p in pieces).split() == big.text.split()        # no text lost
        others = [c for c in stored if c not in pieces]
        assert all(is_whole_captions(c.text, captions) for c in others)


def test_the_private_segment_list_never_reaches_stored_metadata(tmp_path, monkeypatch, make_env):
    captions = unpunctuated_captions(30)
    make_env(transcript=FakeTranscript(segments=captions))
    s = yt_settings(tmp_path, chunk_size=400)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    monkeypatch.setattr(ingest_v1, "embed", ContextLimitedEmbed(limit=260))   # include split chunks too
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        written = []
        original = app.state.vectors.upsert_tenant_batch

        def capture(collection_name, workspace_id, chunks):
            chunks = list(chunks)
            written.extend(chunks)
            return original(collection_name, workspace_id, chunks)
        monkeypatch.setattr(app.state.vectors, "upsert_tenant_batch", capture)
        assert submit_yt(client).status_code == 200
        assert written and any(c.metadata["split_block"] for c in written)
        for payload in written:                                    # the ChunkPayloads handed to the store
            assert ingest_v1._SEGMENT_SPANS not in payload.metadata
            assert {"start_seconds", "end_seconds", "source_type", "video_id"} <= payload.metadata.keys()
        for chunk in points(vectors, collection):                  # and what retrieval reads back
            assert ingest_v1._SEGMENT_SPANS not in chunk.metadata
