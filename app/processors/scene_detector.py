"""Scene/keyframe extraction from MP4 video at configurable intervals.
Extracts keyframes at fixed intervals (default: 30 s) using OpenCV,
saving screenshots to disk for downstream OCR and RAG indexing.
Falls back gracefully when OpenCV is not installed.
"""
from __future__ import annotations
import logging
import os
from pathlib import Path
from typing import List, Optional
logger = logging.getLogger(__name__)
try:
    import cv2  # type: ignore
    OPENCV_AVAILABLE = True
except ImportError:
    OPENCV_AVAILABLE = False
class KeyframeInfo:
    """Holds metadata for a single extracted keyframe."""
    __slots__ = ("timestamp_seconds", "file_path")
    def __init__(self, timestamp_seconds: float, file_path: str) -> None:
        self.timestamp_seconds = timestamp_seconds
        self.file_path = file_path
    def to_dict(self) -> dict:
        return {"timestamp_seconds": self.timestamp_seconds, "file_path": self.file_path}
class SceneDetector:
    """Extracts keyframes from an MP4 video at configurable intervals.
    By default, one frame is captured every ``keyframe_interval`` seconds
    (30 s), so a 2-minute video yields 4 frames (at 0 s, 30 s, 60 s, 90 s).
    Each frame is saved as a JPEG under ``output_dir``.
    """
    def __init__(
        self,
        keyframe_interval: int = 30,
        output_dir: str = "./storage/frames",
    ) -> None:
        self.keyframe_interval = max(1, keyframe_interval)
        self.output_dir = output_dir
        os.makedirs(self.output_dir, exist_ok=True)
    # ------------------------------------------------------------------
    def extract_keyframes(
        self,
        video_path: str,
        duration: float,
        job_id: str,
    ) -> List[KeyframeInfo]:
        """Return a list of :class:`KeyframeInfo` objects for saved frames.
        Returns an empty list when OpenCV is unavailable or on any error.
        """
        if not OPENCV_AVAILABLE:
            logger.warning("OpenCV is not installed – skipping keyframe extraction.")
            return []
        if duration <= 0:
            return []
        keyframes: List[KeyframeInfo] = []
        count = max(1, int(duration // self.keyframe_interval))
        try:
            cap = cv2.VideoCapture(video_path)
            if not cap.isOpened():
                logger.warning("SceneDetector: could not open %s", video_path)
                return []
            fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
            for i in range(count):
                ts = i * self.keyframe_interval
                if ts > duration:
                    break
                frame_no = int(ts * fps)
                cap.set(cv2.CAP_PROP_POS_FRAMES, frame_no)
                ok, frame = cap.read()
                if not ok:
                    continue
                out_path = os.path.join(
                    self.output_dir, f"{job_id}_frame_{i:04d}_{int(ts):06d}s.jpg"
                )
                cv2.imwrite(out_path, frame)
                keyframes.append(KeyframeInfo(timestamp_seconds=ts, file_path=out_path))
            cap.release()
        except Exception:
            logger.exception("SceneDetector: failed to extract keyframes from %s", video_path)
        return keyframes