"""YouTube links that still work when YouTube's captions cannot be used, with English text for Hindi lectures.

Found 2026-12-10: YouTube answered HTTP 429 (IpBlocked) to every caption download from this laptop while the
video's audio still downloaded, and many lectures only have Hindi auto-captions, which the English search,
answer checks and citation-time matcher cannot use. Order now: English captions -> YouTube's English translation
of the captions -> the audio, transcribed locally (translated to English) -> the original captions -> the error.

No network: the caption library, yt-dlp, and the speech model are fakes.
"""
import sys
import types
from pathlib import Path

import pytest

import app.api.ingest_v1 as ingest_v1
from app.processors.youtube_processor import YouTubeMetadata, YouTubeSegment
from app.services.video_transcriber import SpeechSegment, VideoTranscriber
from tests._p8_support import FakeChat, p8_app
from tests.test_ingest_v1 import points
from tests.test_youtube_ingest_v1 import (CITED, URL, FakeTranscript, _fake_library, _new_api, _Track,  # noqa: F401
                                          make_env, submit_yt, yt_settings)

HINDI = [YouTubeSegment(0.0, 4.0, "आज हम रिलेशनल मॉडल पढ़ेंगे"), YouTubeSegment(4.0, 4.0, "टपल और एट्रिब्यूट")]
SPOKEN = [YouTubeSegment(12.0, 5.0, "Today we will discuss the relational model."),
          YouTubeSegment(17.0, 6.0, "A table is called a relation and a row is a tuple.")]


class FakeAudio:
    """Stands in for youtube_audio_transcript: English text made from the audio, or a failure code."""

    def __init__(self, error=None):
        self.error, self.calls = error, 0

    def __call__(self, state, url):
        self.calls += 1
        if self.error:
            raise ingest_v1._JobFailed(self.error)
        return list(SPOKEN), YouTubeMetadata(video_id="bSrm9RXwBaI", title="Relational Model"), "en"


def captions(segments, language, error=None):
    fake = FakeTranscript(segments=segments, error=error)
    return lambda url: (*fake(url), language)


def ingest_v1_doc():
    from tests.test_ingest_v1 import DOC
    return DOC


def stored(vectors, collection):
    return sorted((c.metadata["start_seconds"], c.metadata["language"], c.text) for c in points(vectors, collection))


# ----------------------------------------------------------------- order of sources in the ingest job

def test_english_captions_are_used_as_before_and_no_audio_is_downloaded(tmp_path, make_env, monkeypatch):
    make_env()
    audio = FakeAudio()
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", audio)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
    assert audio.calls == 0


@pytest.mark.parametrize("error", ["fetch_failed", "no_text"])
def test_blocked_or_missing_captions_use_the_audio_in_english(tmp_path, make_env, monkeypatch, error):
    fake = make_env(transcript=FakeTranscript(error=error))
    audio = FakeAudio()
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", audio)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        chunks = stored(vectors, collection)
        assert {language for _, language, _ in chunks} == {"en"}
        assert chunks[0][0] == 12.0 and "relational model" in chunks[0][2]
        assert {c.metadata["title"] for c in points(vectors, collection)} == {"Relational Model"}
        # cached: a retry or another workspace repeats neither the caption request nor the transcription
        assert submit_yt(client, document_id="again").status_code == 200
    assert len(fake.urls) == 1 and audio.calls == 1


def test_hindi_only_captions_prefer_an_english_transcript_of_the_audio(tmp_path, make_env, monkeypatch):
    make_env(transcript=captions(HINDI, "hi"))
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", FakeAudio())
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        assert {language for _, language, _ in stored(vectors, collection)} == {"en"}


def test_hindi_captions_are_still_used_when_the_audio_cannot_be(tmp_path, make_env, monkeypatch):
    make_env(transcript=captions(HINDI, "hi"))
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", FakeAudio(error="fetch_failed"))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        chunks = stored(vectors, collection)
        assert {language for _, language, _ in chunks} == {"hi"} and "रिलेशनल" in chunks[0][2]


@pytest.mark.parametrize("audio_error, code, status", [("fetch_failed", "fetch_failed", 502),
                                                        ("too_long", "too_long", 413),
                                                        ("no_text", "fetch_failed", 502)])
def test_when_nothing_works_the_clearest_error_is_reported(tmp_path, make_env, monkeypatch, audio_error, code,
                                                           status):
    make_env(transcript=FakeTranscript(error="fetch_failed"))
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", FakeAudio(error=audio_error))
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        r = submit_yt(client)
        assert r.status_code == status and "youtu" not in r.text
        [job] = app.state.ingest_store._all_jobs()
        assert job.state == "failed" and job.error_code == code
        assert points(vectors, collection) == []


def test_other_failures_never_download_audio(tmp_path, make_env, monkeypatch):
    make_env(transcript=FakeTranscript(error="internal"))
    audio = FakeAudio()
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", audio)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 503
    assert audio.calls == 0


def test_the_fallback_can_be_switched_off(tmp_path, make_env, monkeypatch):
    make_env(transcript=captions(HINDI, "hi"))
    settings = yt_settings(tmp_path).model_copy(update={"youtube_audio_fallback": False})
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: settings)
    audio = FakeAudio()
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", audio)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200
        assert {language for _, language, _ in stored(vectors, collection)} == {"hi"}
    assert audio.calls == 0


def test_hindi_captions_cached_earlier_are_upgraded_to_english(tmp_path, make_env, monkeypatch):
    make_env(transcript=captions(HINDI, "hi"))
    audio = FakeAudio(error="fetch_failed")
    monkeypatch.setattr(ingest_v1, "youtube_audio_transcript", audio)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        assert submit_yt(client).status_code == 200                       # Hindi cached (audio unavailable)
        assert ingest_v1.cached_captions(app.state.settings, "bSrm9RXwBaI")[2] == "hi"
        audio.error = None                                                 # later, the audio can be used
        assert submit_yt(client, document_id="retry").status_code == 200
        assert ingest_v1.cached_captions(app.state.settings, "bSrm9RXwBaI")[2] == "en"
        by_document = {}
        for chunk in points(vectors, collection):
            by_document.setdefault(chunk.document_id, set()).add(chunk.metadata["language"])
        assert by_document == {ingest_v1_doc(): {"hi"}, "retry": {"en"}}


# ----------------------------------------------------------------- YouTube's English translation of captions

class _TranslatableTrack(_Track):
    is_translatable = True

    def __init__(self, code, generated, translation=None, translate_error=None):
        super().__init__(code, generated)
        self._translation, self._translate_error = translation, translate_error
        self.translated_to = []

    def translate(self, language_code):
        self.translated_to.append(language_code)
        if self._translate_error:
            raise self._translate_error
        return _Track(language_code, self.is_generated, items=self._translation)


def _quiet_titles(monkeypatch):
    import app.processors.youtube_processor as yp
    monkeypatch.setattr(ingest_v1, "youtube_title", lambda video_id: "Lecture")
    monkeypatch.setattr(yp, "_fetch_metadata_ytdlp", lambda url: {})


def test_hindi_captions_come_back_in_youtubes_english_translation_with_their_times(monkeypatch):
    _quiet_titles(monkeypatch)
    track = _TranslatableTrack("hi", True, translation=[{"start": 3.25, "duration": 2.0, "text": "relational model"}])
    _fake_library(monkeypatch, _new_api([track]))
    segments, meta, language = ingest_v1.fetch_youtube_transcript(URL)
    assert language == "en" and track.translated_to == ["en"]
    assert [(s.start, s.duration, s.text) for s in segments] == [(3.25, 2.0, "relational model")]


def test_english_captions_are_never_translated(monkeypatch):
    _quiet_titles(monkeypatch)
    english = _TranslatableTrack("en", False)
    _fake_library(monkeypatch, _new_api([_TranslatableTrack("hi", True), english]))
    _, _, language = ingest_v1.fetch_youtube_transcript(URL)
    assert language == "en" and english.translated_to == []


def test_without_a_translation_the_original_captions_are_returned(monkeypatch):
    _quiet_titles(monkeypatch)
    NotTranslatable = type("TranslationLanguageNotAvailable", (Exception,), {})
    _fake_library(monkeypatch, _new_api([_TranslatableTrack("hi", True, translate_error=NotTranslatable("x"))]))
    segments, _, language = ingest_v1.fetch_youtube_transcript(URL)
    assert language == "hi" and segments[0].text == "hi text"


def test_a_blocked_translation_is_reported_as_blocked(monkeypatch):
    _quiet_titles(monkeypatch)
    IpBlocked = type("IpBlocked", (Exception,), {})
    _fake_library(monkeypatch, _new_api([_TranslatableTrack("hi", True, translate_error=IpBlocked("429"))]))
    with pytest.raises(ingest_v1._JobFailed) as info:
        ingest_v1.fetch_youtube_transcript(URL)
    assert info.value.code == "fetch_failed"


# ----------------------------------------------------------------- the audio download itself (fake yt-dlp)

class FakeYoutubeDL:
    info = {"title": "Lecture 7: Relational Model", "duration": 3373, "filesize": 54_600_000}
    extract_error = None
    calls = []

    def __init__(self, options):
        self.options = options

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=False):
        FakeYoutubeDL.calls.append(("info", url, download))
        assert self.options["logger"].__class__ is ingest_v1._QuietLogger and self.options["noplaylist"]
        if FakeYoutubeDL.extract_error:
            raise FakeYoutubeDL.extract_error
        return dict(FakeYoutubeDL.info)

    def process_ie_result(self, info, download=True):
        FakeYoutubeDL.calls.append(("download", self.options["format"], self.options["max_filesize"]))
        Path(self.options["outtmpl"].replace("%(ext)s", "m4a")).write_bytes(b"\x00" * 64)
        return info


@pytest.fixture
def fake_ytdlp(monkeypatch, tmp_path):
    module = types.ModuleType("yt_dlp")
    module.YoutubeDL = FakeYoutubeDL
    monkeypatch.setitem(sys.modules, "yt_dlp", module)
    FakeYoutubeDL.info = {"title": "Lecture 7: Relational Model", "duration": 3373, "filesize": 54_600_000}
    FakeYoutubeDL.extract_error = None
    FakeYoutubeDL.calls = []
    seen = {}

    def transcribe(state, path, translate_non_english=False):
        seen.update(path=Path(path), exists=Path(path).exists(), translate=translate_non_english)
        return list(SPOKEN)
    monkeypatch.setattr(ingest_v1, "transcribe_video", transcribe)
    state = types.SimpleNamespace(settings=yt_settings(tmp_path))
    return state, seen


def test_audio_is_downloaded_once_transcribed_in_english_and_deleted(fake_ytdlp):
    state, seen = fake_ytdlp
    segments, meta, language = ingest_v1.youtube_audio_transcript(state, URL)
    assert language == "en" and segments == SPOKEN and meta.title == "Lecture 7: Relational Model"
    assert meta.video_id == "bSrm9RXwBaI"
    assert FakeYoutubeDL.calls[0] == ("info", "https://www.youtube.com/watch?v=bSrm9RXwBaI", False)
    assert FakeYoutubeDL.calls[1] == ("download", ingest_v1.YOUTUBE_AUDIO_FORMAT, state.settings.youtube_audio_max_bytes)
    assert seen["exists"] and seen["translate"] is True
    assert not seen["path"].exists() and not seen["path"].parent.exists()          # temporary folder removed


@pytest.mark.parametrize("info, code", [({"duration": 3601}, "too_long"),
                                        ({"filesize": 10**10}, "too_long"),
                                        ({"is_live": True}, "no_text"),
                                        ({"live_status": "is_upcoming"}, "no_text"),
                                        ({"duration": None}, "no_text")])
def test_limits_are_checked_before_anything_is_downloaded(fake_ytdlp, info, code):
    state, seen = fake_ytdlp
    FakeYoutubeDL.info = {**FakeYoutubeDL.info, **info}
    with pytest.raises(ingest_v1._JobFailed) as failure:
        ingest_v1.youtube_audio_transcript(state, URL)
    assert failure.value.code == code
    assert [c[0] for c in FakeYoutubeDL.calls] == ["info"] and not seen


def test_an_unavailable_video_is_a_fetch_failure(fake_ytdlp):
    state, seen = fake_ytdlp
    FakeYoutubeDL.extract_error = RuntimeError("Private video")
    with pytest.raises(ingest_v1._JobFailed) as failure:
        ingest_v1.youtube_audio_transcript(state, URL)
    assert failure.value.code == "fetch_failed" and not seen


# ----------------------------------------------------------------- the speech model's translate mode

class _Info:
    def __init__(self, language):
        self.language = language


class FakeWhisper:
    def __init__(self, language):
        self.language, self.calls = language, []

    def transcribe(self, audio, **options):
        self.calls.append((audio, options))
        text = "translated" if options.get("task") == "translate" else "spoken"
        return iter([types.SimpleNamespace(start=1.0, end=2.5, text=f" {text} ")]), _Info(self.language)


@pytest.fixture
def fake_media(monkeypatch, tmp_path):
    class Container:
        streams = types.SimpleNamespace(audio=[object()])
        duration = 60_000_000

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False
    av = types.ModuleType("av")
    av.time_base = 1_000_000
    av.open = lambda path: Container()
    audio_module = types.ModuleType("faster_whisper.audio")
    audio_module.decode_audio = lambda path: f"decoded:{Path(path).name}"
    whisper = types.ModuleType("faster_whisper")
    whisper.WhisperModel = object
    whisper.audio = audio_module
    monkeypatch.setitem(sys.modules, "av", av)
    monkeypatch.setitem(sys.modules, "faster_whisper", whisper)
    monkeypatch.setitem(sys.modules, "faster_whisper.audio", audio_module)
    path = tmp_path / "audio.m4a"
    path.write_bytes(b"\x00")
    return path


def transcriber_with(model, tmp_path):
    transcriber = VideoTranscriber(yt_settings(tmp_path))
    transcriber._model = model
    return transcriber


def test_non_english_speech_is_translated_to_english_with_its_times(fake_media, tmp_path):
    model = FakeWhisper("hi")
    segments, duration = transcriber_with(model, tmp_path).transcribe(fake_media, translate_non_english=True)
    assert segments == [SpeechSegment(1.0, 2.5, "translated")] and duration == 60.0
    assert [options.get("task") for _, options in model.calls] == [None, "translate"]
    assert model.calls[1][1]["language"] == "hi" and model.calls[1][0] == "decoded:audio.m4a"


def test_english_speech_is_transcribed_once(fake_media, tmp_path):
    model = FakeWhisper("en")
    segments, _ = transcriber_with(model, tmp_path).transcribe(fake_media, translate_non_english=True)
    assert segments == [SpeechSegment(1.0, 2.5, "spoken")] and len(model.calls) == 1


def test_uploaded_mp4s_are_transcribed_exactly_as_before(fake_media, tmp_path):
    model = FakeWhisper("hi")
    segments, _ = transcriber_with(model, tmp_path).transcribe(fake_media)
    assert segments == [SpeechSegment(1.0, 2.5, "spoken")]
    [(audio, options)] = model.calls
    assert audio == str(fake_media) and "task" not in options
