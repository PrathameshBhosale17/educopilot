"""Timestamped video transcripts become persistent RAG evidence."""
import json
from unittest.mock import AsyncMock

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app
from app.services.video_transcriber import SpeechSegment, transcript_chunks


def test_transcript_chunks_preserve_text_and_timestamps():
    settings = Settings(_env_file=None, chunk_max_chars=32, embedding_context_tokens=256)
    segments = [SpeechSegment(1, 3, "First sentence about energy."),
                SpeechSegment(4, 7, "Second sentence about cells.")]
    text, chunks = transcript_chunks(segments, settings, "lecture.mp4")
    assert "".join(part.text for part, _, _ in chunks) == text
    assert chunks[0][1] == 1
    assert chunks[-1][2] == 7


def test_video_upload_transcript_download_and_chat(monkeypatch):
    settings = Settings(_env_file=None, storage_mode="demo", vector_size=2,
                        ollama_enabled=False, laya_enabled=False)
    monkeypatch.setattr("app.api.videos.embed", AsyncMock(side_effect=lambda texts, settings:
                        [[1., 0.] for _ in texts]))
    with TestClient(create_app(settings)) as client:
        client.app.state.video_transcriber.transcribe = lambda path: (
            [SpeechSegment(2, 5, "Mitochondria produce ATP in cells."),
             SpeechSegment(6, 9, "ATP provides usable energy.")], 10.)
        response = client.post("/api/v1/videos/ingest?filename=lecture.mp4",
                               content=b"fake-video", headers={"Content-Type": "video/mp4"})
        events = [json.loads(line) for line in response.text.splitlines()]
        assert response.status_code == 200
        assert [event["type"] for event in events] == ["transcript", "chunks", "progress", "stored"]
        document_id = events[-1]["document_id"]
        transcript = client.get(f"/api/v1/videos/{document_id}/transcript").json()
        assert transcript["text"] == events[0]["text"]
        assert transcript["chunks"][0]["start_seconds"] == 2
        assert "Mitochondria" in client.get(
            f"/api/v1/videos/{document_id}/transcript?format=txt").text
        assert client.get("/api/v1/documents/storage").json()["points"][0]["payload"]["source_type"] == "video"
        client.app.state.ollama.generate = AsyncMock(return_value=json.dumps({
            "answer": "Mitochondria produce ATP.", "citations": ["C1"]}))
        answer = client.post("/api/v1/chat", json={"query": "What produces ATP?",
            "retrieval_config": {"search_mode": "keyword", "score_threshold": 0, "top_k": 1}}).json()
        assert answer["sources"][0]["metadata"]["source_type"] == "video"
        assert answer["answer"].endswith("[1]")


def test_video_upload_limits_and_filename():
    settings = Settings(_env_file=None, storage_mode="demo", ollama_enabled=False,
                        video_max_upload_mb=1)
    with TestClient(create_app(settings)) as client:
        assert client.post("/api/v1/videos/ingest?filename=bad.txt", content=b"x").status_code == 422
        assert client.post("/api/v1/videos/ingest?filename=lecture.mp4",
                           content=b"x" * (1024 * 1024 + 1)).status_code == 413
