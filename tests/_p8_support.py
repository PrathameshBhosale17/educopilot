"""Shared helpers for the P8 tests (not collected: no test_ prefix). No network, no model."""
import json
import time
import uuid
from contextlib import contextmanager
from unittest.mock import AsyncMock

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient

from app.api.ingestion import tenant_embedding_collection
from app.core.config import Settings
from app.main import create_app
from app.services.llm_generator import LLMGenerator
from app.services.ollama import LLMUnavailable
from app.services.vector_store import ChunkPayload

ISSUER = "https://educopilot.internal"
KID = "p8-test-kid"
KEY = ec.generate_private_key(ec.SECP256R1())
A, B = "ws-a", "ws-b"


def token(workspace=A, aud="team4b-query", scope="query", **overrides):
    now = int(time.time())
    claims = {"sub": "user-1", "workspace_id": workspace, "scope": scope, "iss": ISSUER, "aud": aud,
              "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())}
    claims.update(overrides)
    return jwt.encode(claims, KEY, algorithm="ES256", headers={"kid": KID})


def auth(workspace=A, **kw):
    return {"Authorization": "Bearer " + token(workspace, **kw)}


def answer_json(answer, citations):
    return json.dumps({"answer": answer, "citations": citations})


class FakeChat:
    """Stands in for OllamaChat. Returns fixed raw (structured JSON) model output."""

    def __init__(self, raw="", pieces=None, fail_at=None):
        self.raw, self.pieces, self.fail_at = raw, pieces, fail_at
        self.calls = 0
        self.closed = 0

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        self.calls += 1
        if self.fail_at is not None:
            raise LLMUnavailable("model failed at C:\\secret\\path")
        return self.raw

    async def stream_messages(self, messages, timeout=None, response_format=None):
        self.calls += 1
        pieces = self.pieces if self.pieces is not None else [self.raw]
        try:
            for index, piece in enumerate(pieces):
                if self.fail_at is not None and index == self.fail_at:
                    raise LLMUnavailable("model failed at C:\\secret\\path")
                yield piece
        finally:
            self.closed += 1


def pdf_chunk(workspace, doc, index, text, page, **extra):
    metadata = {"index": index, "source_type": "pdf", "title": f"{doc}.pdf", "page_number": page, **extra}
    return ChunkPayload(f"{doc}:{index}", doc, text, [1.0, 0.0], metadata, workspace)


def video_chunk(workspace, doc, index, text, start, end):
    metadata = {"index": index, "source_type": "video", "title": f"{doc}.mp4",
                "start_seconds": start, "end_seconds": end}
    return ChunkPayload(f"{doc}:{index}", doc, text, [1.0, 0.0], metadata, workspace)


def settings_for(tmp_path, with_keys=True):
    jwks = None
    if with_keys:
        jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(KEY.public_key()))
        jwk.update(kid=KID, use="sig", alg="ES256")
        jwks = tmp_path / "jwks.json"
        jwks.write_text(json.dumps({"keys": [jwk]}), encoding="utf-8")
    return Settings(_env_file=None, storage_mode="demo", vector_size=2, ollama_enabled=False,
                    ollama_model="llama3:latest", service_jwt_jwks_file=str(jwks) if jwks else None,
                    service_jwt_issuer=ISSUER, top_k_default=3, window_size_default=0)


@contextmanager
def p8_app(tmp_path, chat, with_keys=True):
    """Real app (demo storage, FakeRedis, in-memory Qdrant) with a fake model and embedder."""
    s = settings_for(tmp_path, with_keys)
    app = create_app(s)
    with TestClient(app, raise_server_exceptions=False) as client:
        app.state.generator = LLMGenerator(chat, s)
        embedder = AsyncMock()
        embedder.encode.return_value = [1.0, 0.0]
        app.state.retriever.embedder = embedder
        collection = tenant_embedding_collection(s)
        app.state.vectors.ensure_tenant_collection(collection)
        yield client, app, app.state.vectors, collection


def query_body(query="Atlas", session_id=None, retrieval_config=None):
    return {"query": query, "session_id": session_id, "retrieval_config": retrieval_config}


def ndjson(response):
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]
