"""Timestamped speech transcription for uploaded video files and YouTube audio.

With GROQ_API_KEY set, Groq's hosted Whisper (``app.services.groq_transcriber``) is tried first; if it fails
for any reason, the local faster-whisper model below runs exactly as before."""
import logging
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

from app.services import groq_transcriber

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SpeechSegment:
    start: float
    end: float
    text: str


class VideoTranscriber:
    def __init__(self, settings):
        self.settings = settings
        self._model = None
        self._lock = Lock()

    def transcribe(self, path: Path, translate_non_english: bool = False) -> tuple[list[SpeechSegment], float]:
        """Timed speech segments and the duration. With ``translate_non_english`` (YouTube audio fallback),
        speech the model detects as non-English is translated to English, keeping its timestamps, so the
        English search, answer checks and citation times work; uploaded MP4s keep the default."""
        try:
            import av
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise RuntimeError("Video transcription is not installed. Run pip install -r requirements.txt.") from exc

        try:
            with av.open(str(path)) as container:
                if not container.streams.audio:
                    raise ValueError("This video has no audio track to transcribe.")
                duration = float(container.duration / av.time_base) if container.duration else 0.0
                if not duration:
                    stream = container.streams.audio[0]
                    duration = float(stream.duration * stream.time_base) if stream.duration else 0.0
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError("The video could not be opened or has an unsupported format.") from exc
        if not duration or duration > self.settings.video_max_duration_seconds:
            raise ValueError(f"Video duration must be known and at most {self.settings.video_max_duration_seconds} seconds.")

        # Groq's larger hosted Whisper first (only with a key); any failure falls back to the local model.
        if groq_transcriber.enabled(self.settings):
            try:
                found = groq_transcriber.transcribe(path, self.settings, translate_non_english)
            except groq_transcriber.GroqUnavailable as exc:
                logger.warning("Groq transcription unavailable (%s); using the local Whisper model", exc)
            else:
                if found:
                    if sum(len(text) + 1 for _, _, text in found) > self.settings.video_max_transcript_chars:
                        raise ValueError("Transcript exceeds the configured length limit.")
                    logger.info("speech transcribed by Groq (%s): %d segments",
                                self.settings.video_groq_model, len(found))
                    return [SpeechSegment(start, end, text) for start, end, text in found], duration
                logger.warning("Groq returned no speech; using the local Whisper model")

        # The model is shared and decoded under one lock to bound local CPU/GPU use.
        with self._lock:
            if self._model is None:
                self._model = WhisperModel(self.settings.video_whisper_model,
                                           device="cpu", compute_type="int8")
            try:
                if translate_non_english:
                    from faster_whisper.audio import decode_audio
                    audio = decode_audio(str(path))
                    found, info = self._model.transcribe(audio, beam_size=5,
                        vad_filter=True, condition_on_previous_text=False)
                    if (info.language or "en") != "en":      # detected before any segment is decoded
                        found, _ = self._model.transcribe(audio, beam_size=5, vad_filter=True,
                            condition_on_previous_text=False, task="translate", language=info.language)
                else:
                    found, _ = self._model.transcribe(str(path), beam_size=5,
                        vad_filter=True, condition_on_previous_text=False)
                segments = []
                total_chars = 0
                for item in found:
                    value = item.text.strip()
                    if not value:
                        continue
                    total_chars += len(value) + 1
                    if total_chars > self.settings.video_max_transcript_chars:
                        raise ValueError("Transcript exceeds the configured length limit.")
                    segments.append(SpeechSegment(round(max(0., item.start), 2),
                                                  round(max(item.start, item.end), 2), value))
            except ValueError:
                raise
            except Exception as exc:
                raise RuntimeError("Video transcription failed. Check the model download and audio track.") from exc
        if not segments:
            raise ValueError("No speech was detected in the video.")
        return segments, duration


def transcript_chunks(segments, settings, filename):
    """Use the existing lossless chunker, then map each chunk to speech times."""
    from app.services.chunking import contextual_chunks

    text = " ".join(segment.text for segment in segments)
    spans = []
    cursor = 0
    for segment in segments:
        spans.append((cursor, cursor + len(segment.text), segment))
        cursor += len(segment.text) + 1
    parts = contextual_chunks(text, settings, title=filename, concept_type="video transcript")
    timed = []
    for part in parts:
        covered = [segment for start, end, segment in spans
                   if end > part.start and start < part.end]
        if covered:
            timed.append((part, covered[0].start, covered[-1].end))
    return text, timed
