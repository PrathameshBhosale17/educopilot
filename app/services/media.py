"""Multimedia extractors: PDF, image, and video -> plain text.

Each function turns one uploaded file into text that the existing chunking +
embedding + Qdrant pipeline can ingest unchanged. PDF is parsed locally with
pypdf. Images (caption + visible text) and video/audio (spoken transcript) use
a free cloud provider (Groq by default, an OpenAI-compatible endpoint) over
HTTPS. No credentials are hardcoded: the key comes from ``settings.groq_api_key``
(loaded from the gitignored ``.env``). Provider/errors are raised as ValueError
with an actionable message so the ingest stream reports them cleanly.

Video note: the file's audio track is transcribed by the provider directly
(Groq accepts .mp4/.m4a/etc.), so no ffmpeg install is required for clips within
the size cap. Larger clips must be trimmed/compressed first.
"""
from __future__ import annotations

import base64
import io

import httpx

IMAGE_EXTENSIONS = ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp')
# Video containers and bare audio the provider can transcribe from directly.
MEDIA_EXTENSIONS = ('.mp4', '.mov', '.webm', '.mkv', '.m4a', '.mp3', '.wav', '.ogg', '.flac', '.mpeg', '.mpga')

_IMAGE_MIME = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
}

_IMAGE_PROMPT = (
    "Describe this image in detail for search and retrieval. First give a "
    "concise description of what it shows. Then, under a line 'Visible text:', "
    "transcribe any text that appears in the image exactly. If there is no "
    "visible text, write 'Visible text: none'."
)


def is_media_file(filename: str) -> bool:
    """True for any extension handled by this module (pdf/image/video/audio)."""
    lower = filename.lower()
    return lower.endswith('.pdf') or lower.endswith(IMAGE_EXTENSIONS) or lower.endswith(MEDIA_EXTENSIONS)


def extract_media(data: bytes, filename: str, settings) -> str:
    """Dispatch one media file to its extractor and return plain text."""
    lower = filename.lower()
    if len(data) > settings.media_max_bytes:
        limit = settings.media_max_bytes // (1024 * 1024)
        raise ValueError(f"Maximum media file size is {limit} MiB. Trim or compress the file.")
    if lower.endswith('.pdf'):
        return extract_pdf(data)
    if lower.endswith(IMAGE_EXTENSIONS):
        return caption_image(data, filename, settings)
    if lower.endswith(MEDIA_EXTENSIONS):
        return transcribe_media(data, filename, settings)
    raise ValueError("Unsupported media type.")


def extract_pdf(data: bytes) -> str:
    """Extract the text layer of a PDF, one blank-line-separated page per block."""
    try:
        from pypdf import PdfReader
    except ImportError as exc:  # pragma: no cover - dependency guard
        raise ValueError("PDF support needs pypdf. Run: pip install pypdf") from exc
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            try:
                reader.decrypt("")
            except Exception as exc:  # noqa: BLE001 - any decrypt failure is user-facing
                raise ValueError("This PDF is password protected. Remove the password first.") from exc
        pages = []
        for number, page in enumerate(reader.pages, start=1):
            text = (page.extract_text() or "").strip()
            if text:
                pages.append(f"[Page {number}]\n{text}")
    except ValueError:
        raise
    except Exception as exc:  # noqa: BLE001 - malformed PDFs surface as one clear error
        raise ValueError("Invalid or unreadable PDF file.") from exc
    if not pages:
        raise ValueError(
            "No selectable text found in this PDF. It looks scanned/image-only; "
            "image-PDF OCR is a later phase."
        )
    return "\n\n".join(pages)


def _vision_config(settings):
    """(key, base_url, model) for image captioning. Prefers a dedicated vision
    key (e.g. Gemini), falling back to the Groq key/url if none is set."""
    key = (settings.vision_api_key or "").strip()
    if key:
        return key, settings.vision_url, settings.vision_model
    key = (settings.groq_api_key or "").strip()
    if key:
        return key, settings.groq_url, settings.vision_model
    raise ValueError(
        "No vision key configured. Set VISION_API_KEY in .env (e.g. a free "
        "Google Gemini key) to enable image ingestion."
    )


def _require_transcription_key(settings):
    key = (settings.groq_api_key or "").strip()
    if not key:
        raise ValueError(
            "No transcription key configured. Set GROQ_API_KEY in .env to enable "
            "video/audio ingestion."
        )
    return key


def caption_image(data: bytes, filename: str, settings) -> str:
    """Return a caption plus transcribed visible text for one image."""
    key, base_url, model = _vision_config(settings)
    ext = '.' + filename.lower().rsplit('.', 1)[-1]
    mime = _IMAGE_MIME.get(ext, 'image/png')
    data_uri = f"data:{mime};base64," + base64.b64encode(data).decode('ascii')
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": _IMAGE_PROMPT},
            {"type": "image_url", "image_url": {"url": data_uri}},
        ]}],
        "max_tokens": 700,
        "temperature": 0.2,
    }
    body = _post_json(base_url, "/chat/completions", key, payload, settings.media_timeout_seconds)
    try:
        text = body["choices"][0]["message"]["content"].strip()
    except (KeyError, IndexError, TypeError, AttributeError) as exc:
        raise ValueError("Unexpected response from the vision model.") from exc
    if not text:
        raise ValueError("The vision model returned no description for this image.")
    return f"Image: {filename}\n\n{text}"


def transcribe_media(data: bytes, filename: str, settings) -> str:
    """Return the spoken transcript of a video/audio file."""
    key = _require_transcription_key(settings)
    files = {"file": (filename, data, "application/octet-stream")}
    form = {"model": settings.groq_whisper_model, "response_format": "json"}
    url = settings.groq_url.rstrip('/') + "/audio/transcriptions"
    try:
        with httpx.Client(timeout=settings.media_timeout_seconds, trust_env=False) as client:
            response = client.post(url, headers={"Authorization": f"Bearer {key}"}, data=form, files=files)
    except httpx.HTTPError as exc:
        raise ValueError("Could not reach the transcription service. Check your network.") from exc
    _raise_for_provider(response)
    try:
        text = response.json().get("text", "").strip()
    except (ValueError, AttributeError) as exc:
        raise ValueError("Unexpected response from the transcription model.") from exc
    if not text:
        raise ValueError("No speech could be transcribed from this file.")
    return f"Transcript: {filename}\n\n{text}"


def _post_json(base_url: str, path: str, key: str, payload: dict, timeout: float) -> dict:
    url = base_url.rstrip('/') + path
    try:
        with httpx.Client(timeout=timeout, trust_env=False) as client:
            response = client.post(url, headers={"Authorization": f"Bearer {key}"}, json=payload)
    except httpx.HTTPError as exc:
        raise ValueError("Could not reach the vision service. Check your network.") from exc
    _raise_for_provider(response)
    try:
        return response.json()
    except ValueError as exc:
        raise ValueError("Unexpected non-JSON response from the media provider.") from exc


def _raise_for_provider(response: httpx.Response) -> None:
    if response.status_code == 401:
        raise ValueError("Media provider rejected the API key. Check GROQ_API_KEY.")
    if response.status_code == 404:
        raise ValueError("Configured media model was not found. Check GROQ_VISION_MODEL / GROQ_WHISPER_MODEL.")
    if response.status_code == 413:
        raise ValueError("The media file is too large for the provider. Trim or compress it.")
    if response.status_code == 429:
        raise ValueError("Media provider rate limit reached. Wait a moment and retry.")
    if response.status_code >= 400:
        detail = response.text[:300]
        raise ValueError(f"Media provider error ({response.status_code}): {detail}")
