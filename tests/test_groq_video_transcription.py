"""Groq hosted Whisper for MP4/YouTube speech, with the local model as the fallback (no network: fakes)."""
from types import SimpleNamespace

import httpx
import numpy as np
import pytest

from app.services import groq_transcriber
from app.services.video_transcriber import SpeechSegment, VideoTranscriber


def _settings(**extra):
    base = dict(groq_api_key="test-key", groq_url="https://groq.invalid/openai/v1", video_groq_enabled=True,
                video_groq_model="whisper-large-v3", video_groq_chunk_seconds=60, media_timeout_seconds=5,
                video_whisper_model="base", video_max_duration_seconds=3600, video_max_transcript_chars=200000)
    base.update(extra)
    return SimpleNamespace(**base)


def _wav(path, seconds):
    import av
    with av.open(str(path), mode="w", format="wav") as out:
        stream = out.add_stream("pcm_s16le", rate=16000)
        stream.layout = "mono"
        pcm = (np.sin(np.arange(16000 * seconds) / 16000 * 2 * np.pi * 220) * 3000).astype(np.int16).reshape(1, -1)
        frame = __import__("av").AudioFrame.from_ndarray(pcm, format="s16", layout="mono")
        frame.sample_rate = 16000
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)
    return path


def _fake_client(monkeypatch, handler):
    real = httpx.Client
    monkeypatch.setattr(groq_transcriber.httpx, "Client",
                        lambda **kw: real(transport=httpx.MockTransport(handler), **kw))


def test_enabled_only_with_a_key():
    assert groq_transcriber.enabled(_settings())
    assert not groq_transcriber.enabled(_settings(groq_api_key=None))
    assert not groq_transcriber.enabled(_settings(groq_api_key="  "))
    assert not groq_transcriber.enabled(_settings(video_groq_enabled=False))


def test_english_pieces_are_transcribed_with_offsets(tmp_path, monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json={"language": "English", "segments": [
            {"start": 1.0, "end": 3.5, "text": " Hello ", "no_speech_prob": 0.01, "avg_logprob": -0.2},
            {"start": 50.0, "end": 55.0, "text": "Thank you.", "no_speech_prob": 0.9, "avg_logprob": -1.5}]})

    _fake_client(monkeypatch, handler)
    found = groq_transcriber.transcribe(_wav(tmp_path / "a.wav", 90), _settings(), True)
    assert calls == ["/openai/v1/audio/transcriptions"] * 2          # two 60 s pieces, no translation
    assert found == [(1.0, 3.5, "Hello"), (61.0, 63.5, "Hello")]    # silence guess dropped, second piece shifted


def test_non_english_speech_is_translated(tmp_path, monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path.rsplit("/", 1)[-1])
        text = "Le processus" if calls[-1] == "transcriptions" else "The process"
        return httpx.Response(200, json={"language": "french", "segments": [{"start": 0, "end": 2, "text": text}]})

    _fake_client(monkeypatch, handler)
    found = groq_transcriber.transcribe(_wav(tmp_path / "a.wav", 90), _settings(), True)
    assert calls == ["transcriptions", "translations", "translations"]
    assert [t for _, _, t in found] == ["The process", "The process"]


@pytest.mark.parametrize("reply", [httpx.Response(429, json={}), httpx.Response(200, text="not json"),
                                   httpx.Response(200, json={"text": "no segments"})])
def test_groq_problems_raise_unavailable(tmp_path, monkeypatch, reply):
    _fake_client(monkeypatch, lambda request: reply)
    with pytest.raises(groq_transcriber.GroqUnavailable):
        groq_transcriber.transcribe(_wav(tmp_path / "a.wav", 5), _settings(), True)


class _FakeLocalModel:
    loaded = 0

    def __init__(self, *a, **k):
        _FakeLocalModel.loaded += 1

    def transcribe(self, audio, **kwargs):
        return iter([SimpleNamespace(start=0.0, end=2.0, text=" local words ")]), SimpleNamespace(language="en")


def test_groq_result_is_used_without_the_local_model(tmp_path, monkeypatch):
    monkeypatch.setattr(groq_transcriber, "transcribe", lambda *a: [(0.0, 2.0, "cloud words")])
    monkeypatch.setattr("faster_whisper.WhisperModel", _FakeLocalModel)
    _FakeLocalModel.loaded = 0
    segments, duration = VideoTranscriber(_settings()).transcribe(_wav(tmp_path / "a.wav", 5), True)
    assert segments == [SpeechSegment(0.0, 2.0, "cloud words")] and round(duration) == 5
    assert _FakeLocalModel.loaded == 0


@pytest.mark.parametrize("groq_key", [None, "test-key"])
def test_local_model_runs_without_key_or_when_groq_fails(tmp_path, monkeypatch, groq_key):
    def failing(*a):
        raise groq_transcriber.GroqUnavailable("HTTP 503")

    monkeypatch.setattr(groq_transcriber, "transcribe", failing)
    monkeypatch.setattr("faster_whisper.WhisperModel", _FakeLocalModel)
    segments, _ = VideoTranscriber(_settings(groq_api_key=groq_key)).transcribe(_wav(tmp_path / "a.wav", 5), True)
    assert segments == [SpeechSegment(0.0, 2.0, "local words")]
