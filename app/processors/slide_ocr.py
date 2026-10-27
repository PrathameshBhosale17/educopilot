"""Slide/keyframe OCR using RapidOCR.
Used alongside :class:`~app.processors.scene_detector.SceneDetector` to
extract text from lecture slides captured as keyframe JPEG images.
Falls back gracefully when RapidOCR is not installed.
"""
from __future__ import annotations
import logging
from pathlib import Path
from typing import Optional
logger = logging.getLogger(__name__)
try:
    from rapidocr_onnxruntime import RapidOCR  # type: ignore
    _ocr_engine: Optional[RapidOCR] = None
    def _get_ocr_engine() -> RapidOCR:
        global _ocr_engine
        if _ocr_engine is None:
            _ocr_engine = RapidOCR()
        return _ocr_engine
    RAPIDOCR_AVAILABLE = True
except ImportError:
    RAPIDOCR_AVAILABLE = False
    _get_ocr_engine = None  # type: ignore
class SlideOCR:
    """Extracts text from a keyframe image using RapidOCR.
    Falls back gracefully (returns ``None``) when the library is missing or
    the image cannot be read.
    """
    def __init__(self, enabled: bool = True) -> None:
        self.enabled = enabled and RAPIDOCR_AVAILABLE
    def extract_text(self, image_path: str) -> Optional[str]:
        """Return OCR text for *image_path*, or ``None`` on failure."""
        if not self.enabled:
            return None
        if not Path(image_path).is_file():
            return None
        try:
            engine = _get_ocr_engine()
            result, _ = engine(image_path)
            if not result:
                return None
            lines = [item[1] for item in result if item and len(item) > 1 and item[1]]
            return "\n".join(lines) if lines else None
        except Exception:
            logger.debug("SlideOCR: could not read %s", image_path, exc_info=True)
            return None