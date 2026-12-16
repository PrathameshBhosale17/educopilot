"""Cloud speech-to-text for MP4 uploads and YouTube audio: Groq's hosted Whisper (whisper-large-v3).

``VideoTranscriber`` uses this first, only when GROQ_API_KEY is set and VIDEO_GROQ_ENABLED is on. Any failure
(no network, rejected key, rate limit, file too large, unexpected reply) raises ``GroqUnavailable`` and the
caller falls back to the local faster-whisper model, exactly as before this was added.

The audio is decoded to 16 kHz mono, sent in pieces of ``video_groq_chunk_seconds`` (small Opus files, about
3 MB per 10 minutes, under Groq's 25 MB free-tier limit), and each piece's timestamps are shifted by its
offset. The first piece's detected language decides whether the speech is translated to English. The key,
file names and URLs are never logged.
"""
from __future__ import annotations

import io

import httpx

SAMPLE_RATE = 16000
MAX_UPLOAD_BYTES = 24 * 1024 * 1024


class GroqUnavailable(Exception):
    """Groq could not transcribe this audio; the local model is used instead."""


def enabled(settings) -> bool:
    return bool(getattr(settings, "video_groq_enabled", False)
                and (getattr(settings, "groq_api_key", None) or "").strip())


def _is_english(language) -> bool:
    value = str(language or "").strip().lower()
    return value in ("", "en", "english") or value.startswith("en-")


def _encode(piece) -> bytes:
    """One piece of 16 kHz mono float audio as a small Ogg/Opus file."""
    import av
    import numpy as np

    buffer = io.BytesIO()
    with av.open(buffer, mode="w", format="ogg") as out:
        stream = out.add_stream("libopus", rate=SAMPLE_RATE)
        stream.layout = "mono"
        stream.bit_rate = 32000
        pcm = (np.clip(piece, -1.0, 1.0) * 32767).astype(np.int16).reshape(1, -1)
        frame = av.AudioFrame.from_ndarray(pcm, format="s16", layout="mono")
        frame.sample_rate = SAMPLE_RATE
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)
    return buffer.getvalue()


def _request(client: httpx.Client, settings, endpoint: str, data: bytes) -> dict:
    form = {"model": settings.video_groq_model, "response_format": "verbose_json", "temperature": "0"}
    try:
        response = client.post(settings.groq_url.rstrip("/") + "/audio/" + endpoint,
                               headers={"Authorization": f"Bearer {settings.groq_api_key.strip()}"},
                               data=form, files={"file": ("audio.ogg", data, "audio/ogg")})
    except httpx.HTTPError:
        raise GroqUnavailable("network error") from None
    if response.status_code != 200:
        raise GroqUnavailable(f"HTTP {response.status_code}")
    try:
        body = response.json()
        segments = body["segments"]
    except (ValueError, KeyError, TypeError):
        raise GroqUnavailable("unexpected reply") from None
    if not isinstance(segments, list):
        raise GroqUnavailable("unexpected reply")
    return body


def _segments(body: dict, offset: float) -> list[tuple[float, float, str]]:
    found = []
    for item in body["segments"]:
        try:
            start, end = float(item["start"]), float(item["end"])
            text = str(item.get("text") or "").strip()
        except (KeyError, TypeError, ValueError):
            raise GroqUnavailable("unexpected reply") from None
        # Whisper's own rule for silence: likely no speech and a low-confidence guess ("Thank you.").
        if float(item.get("no_speech_prob") or 0) > 0.6 and float(item.get("avg_logprob") or 0) < -1.0:
            continue
        if text:
            found.append((round(offset + max(0.0, start), 2), round(offset + max(start, end), 2), text))
    return found


def transcribe(path, settings, translate_non_english: bool) -> list[tuple[float, float, str]]:
    """``[(start, end, text)]`` for the speech in ``path``, times in seconds from the start of the file."""
    try:
        from faster_whisper.audio import decode_audio
        audio = decode_audio(str(path), sampling_rate=SAMPLE_RATE)
    except Exception:  # noqa: BLE001 - the local path reports unreadable files with its own messages
        raise GroqUnavailable("audio could not be decoded") from None
    step = int(settings.video_groq_chunk_seconds * SAMPLE_RATE)
    found: list[tuple[float, float, str]] = []
    translate = False
    with httpx.Client(timeout=settings.media_timeout_seconds, trust_env=False) as client:
        for index, start in enumerate(range(0, len(audio), step)):
            try:
                data = _encode(audio[start:start + step])
            except Exception:  # noqa: BLE001
                raise GroqUnavailable("audio could not be encoded") from None
            if len(data) > MAX_UPLOAD_BYTES:
                raise GroqUnavailable("audio piece too large")
            if index == 0:
                body = _request(client, settings, "transcriptions", data)
                translate = translate_non_english and not _is_english(body.get("language"))
                if translate:
                    body = _request(client, settings, "translations", data)
            else:
                body = _request(client, settings, "translations" if translate else "transcriptions", data)
            found.extend(_segments(body, start / SAMPLE_RATE))
    return found
