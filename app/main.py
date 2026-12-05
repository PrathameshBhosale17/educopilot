"""Phase 1 workbench and validated foundation API. Req 1.1–1.6, 4.2–5.4,
7.1–7.2; Properties 1–3, 13–16. Full RAG query API remains Phase 3.
"""
from contextlib import asynccontextmanager
from dataclasses import asdict
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.exception_handlers import http_exception_handler
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, UUID4, ValidationError
from qdrant_client import QdrantClient
from redis.exceptions import RedisError

from app.core.auth import build_service_jwt_verifier
from app.core.config import Settings, get_settings
from app.core.errors import ApiError, code_for_status, error_response, is_canonical_path
from app.core.production import (blocked_response, is_production, legacy_workbench_enabled, route_allowed,
                                 validate_production_settings)
from app.models.schemas import RetrievalConfig
from app.services.conversation import ConversationManager
from app.services.ollama import OllamaChat, LLMUnavailable
from app.services.vector_store import ChunkPayload, VectorStoreManager, VectorStoreUnavailable, ChunkValidationError


_UUID4_ADAPTER = TypeAdapter(UUID4)


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class ChunkInput(Input):
    chunk_id: str = Field(min_length=1, max_length=256)
    document_id: str = Field(min_length=1, max_length=256)
    text: str = Field(min_length=1, max_length=8000)
    vector: list[float] = Field(min_length=1, max_length=65536)
    metadata: dict = Field(default_factory=dict)


class BatchInput(Input):
    chunks: list[ChunkInput] = Field(min_length=1, max_length=1000)


class SearchInput(Input):
    vector: list[float] = Field(min_length=1, max_length=65536)
    top_k: int = Field(default=5, ge=1, le=200)
    score_threshold: float = Field(default=0, ge=0, le=1)
    document_id: str | None = Field(default=None, min_length=1, max_length=256)


class TurnInput(Input):
    query: str = Field(min_length=1, max_length=2000)
    answer: str = Field(min_length=1, max_length=20000)


class FollowupInput(Input):
    query: str = Field(min_length=1, max_length=2000)


class ChatInput(FollowupInput):
    session_id: UUID4 | None = None
    retrieval_config: RetrievalConfig = Field(default_factory=RetrievalConfig)


def create_app(settings: Settings | None = None, vector_client=None, redis_client=None, ingest_store=None):
    settings = settings or get_settings()
    # Task 10: an unsafe production configuration stops startup (names settings, never values).
    validate_production_settings(settings)
    production = is_production(settings)

    @asynccontextmanager
    async def lifespan(app):
        nonlocal vector_client, redis_client
        if settings.storage_mode in {"local", "demo"}:
            from fakeredis import FakeRedis
            local_path = settings.qdrant_local_path or ("data/qdrant" if settings.storage_mode == "local" else None)
            if vector_client is None:
                # Embedded Qdrant is not thread-safe: serialize every call (app/services/local_qdrant.py).
                from app.services.local_qdrant import serialized
                vector_client = serialized(QdrantClient(path=local_path) if local_path else QdrantClient(":memory:"))
            redis_client = redis_client if redis_client is not None else FakeRedis(decode_responses=True)
        app.state.vectors = VectorStoreManager(vector_client, settings)
        app.state.conversations = ConversationManager(redis_client, settings)
        app.state.ollama = OllamaChat(settings)
        from app.services.embedder import Embedder
        from app.services.hybrid_retriever import HybridRetriever
        from app.services.llm_generator import LLMGenerator
        from app.services.laya_decision import LayaDecision
        from app.services.video_transcriber import VideoTranscriber
        app.state.retriever = HybridRetriever(app.state.vectors, Embedder(settings), settings)
        app.state.generator = LLMGenerator(app.state.ollama, settings)
        app.state.laya = LayaDecision(settings)
        app.state.video_transcriber = VideoTranscriber(settings)
        app.state.ollama.start()
        try:
            yield
        finally:
            await app.state.ollama.close()
            app.state.laya.close()
            app.state.vectors.close()
            app.state.conversations.close()

    # Task 10: no OpenAPI schema or interactive docs in production.
    docs_off = {"docs_url": None, "redoc_url": None, "openapi_url": None} if production else {}
    app = FastAPI(title="FORBERAG · RAG Foundation", version="0.1.0", lifespan=lifespan, **docs_off)
    from app.api.ingestion import router
    app.include_router(router)
    from app.api.okf import router as okf_router
    app.include_router(okf_router)
    from app.api.videos import router as video_router
    app.include_router(video_router)
    from app.api.youtube import router as youtube_router
    app.include_router(youtube_router)
    # Team 4C query/stream/seed/delete (P8); every route requires a team4b-query service token.
    from app.api.canonical_query import router as canonical_query_router, tenant_history
    app.include_router(canonical_query_router)
    # Team 4C synchronous PDF ingestion (P9c-min); every route requires a team4a-ingestion token.
    from app.api.ingest_v1 import router as ingest_v1_router
    app.include_router(ingest_v1_router)
    app.state.settings = settings
    # P9b: generation registry used by canonical query retrieval (None = opened lazily if present).
    app.state.ingest_store = ingest_store
    # Team 4C service-token verifier; None = not configured -> canonical routes answer 503.
    app.state.service_jwt = build_service_jwt_verifier(settings)

    @app.middleware("http")
    async def safeguards(request, call_next):
        # Bound streamed bodies too; Content-Length alone is not trustworthy.
        _bypass = {"/api/v1/videos/ingest"}
        if request.method in {"POST", "PUT", "PATCH"} and request.url.path not in _bypass:
            body = bytearray()
            async for part in request.stream():
                body.extend(part)
                if len(body) > 16 * 1024 * 1024:
                    if is_canonical_path(request.url.path):
                        return error_response(413, "payload_too_large")
                    return JSONResponse({"detail": "Request body exceeds 16 MiB"}, status_code=413)
            request._body = bytes(body)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'"
        if request.url.path in {"/docs", "/redoc"}:
            # FastAPI's documentation uses its standard CDN assets and inline
            # bootstrap. The workbench itself keeps its stricter self-only CSP.
            response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; img-src 'self' data: https://fastapi.tiangolo.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'self'"
        return response

    if not legacy_workbench_enabled(settings):
        # Task 10 (app/core/production.py): registered last, so it runs first -- a route that is not
        # allowlisted answers 404 before any body is read or any handler runs. Fails closed.
        @app.middleware("http")
        async def production_route_allowlist(request, call_next):
            if not route_allowed(request.method, request.url.path, "authorization" in request.headers):
                return blocked_response()
            return await call_next(request)

    @app.get("/healthz", include_in_schema=False)
    def healthz():
        # Liveness only: no configuration, versions, dependency names or states.
        return {"status": "ok"}

    @app.exception_handler(ApiError)
    async def api_error(request, exc):
        return error_response(exc.status, exc.code, headers=exc.headers or None)

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request, exc):
        if is_canonical_path(request.url.path):
            return error_response(exc.status_code, code_for_status(exc.status_code),
                                  headers=getattr(exc, "headers", None))
        return await http_exception_handler(request, exc)

    @app.exception_handler(Exception)
    async def unexpected_error(request, exc):
        # Never return exception text. Starlette still logs the traceback server-side.
        if is_canonical_path(request.url.path):
            return error_response(500, "internal")
        return PlainTextResponse("Internal Server Error", status_code=500)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request, exc):
        if is_canonical_path(request.url.path):
            fields = [".".join(str(part) for part in e["loc"]) for e in exc.errors()][:20]
            return error_response(422, "invalid_request", fields=fields)
        return JSONResponse({"detail": [{"loc": list(e["loc"]), "msg": e["msg"]} for e in exc.errors()]}, status_code=422)

    @app.exception_handler(ValueError)
    async def invalid_value(request, exc):
        if is_canonical_path(request.url.path):
            return error_response(422, "invalid_request")
        return JSONResponse({"detail": "Invalid input: check identifiers, dimensions, text and metadata limits."}, status_code=422)

    @app.exception_handler(VectorStoreUnavailable)
    async def unavailable(request, exc):
        if is_canonical_path(request.url.path):
            return error_response(503, "upstream_unavailable")
        detail = ("Cannot reach external Qdrant. Start your Qdrant server, or restart with STORAGE_MODE=local for persistent local storage."
                  if settings.storage_mode == "external" else
                  "Local Qdrant storage is unavailable. Restart the app with one worker and check write access to QDRANT_LOCAL_PATH.")
        return JSONResponse({"detail": detail}, status_code=503)

    @app.exception_handler(LLMUnavailable)
    async def llm_unavailable(request, exc):
        if is_canonical_path(request.url.path):
            return error_response(503, "llm_unavailable")
        return JSONResponse({"detail": str(exc)}, status_code=503)

    @app.get("/api/v1/chat/status")
    def chat_status(request: Request):
        return request.app.state.ollama.info()

    @app.post("/api/v1/chat")
    async def chat(body: ChatInput, request: Request):
        query = body.query.strip()
        if not query or len(query) > settings.max_query_length:
            raise HTTPException(422, "Enter a nonblank message within the configured query limit.")
        manager = request.app.state.conversations
        history = await run_in_threadpool(manager.get_history, body.session_id) if body.session_id else await run_in_threadpool(manager.create_session)
        if history.available and not history.exists:
            raise HTTPException(404, "Session expired or unknown. Start a new chat.")
        import httpx
        import re
        retrieval_query = query
        if history.available and history.turns and re.search(r'\b(it|its|that|they|them|more|also|why|elaborate)\b', query, re.I):
            previous = history.turns[-1].query
            room = settings.max_query_length - len(query) - 1
            retrieval_query = previous[:max(0, room)] + ' ' + query if room > 0 else query
        try:
            hits, context, decision = await request.app.state.retriever.retrieve(
                retrieval_query, body.retrieval_config, request.app.state.laya)
        except httpx.HTTPError as exc:
            raise LLMUnavailable('Cannot embed the query. Check Ollama and the embedding model.') from exc
        answer, sources, context_info = await request.app.state.generator.generate(query, history, context)
        stored_sources = [asdict(source) for source in sources]
        updated = await run_in_threadpool(manager.append_turn, history.session_id, query, answer, stored_sources)
        saved = updated.available and updated.exists
        return {"session_id": history.session_id, "answer": answer,
                "model": settings.ollama_model, "saved": saved, "history": updated,
                "sources": sources, "context": context_info, "retrieved_chunks": len(hits),
                "laya": decision}

    @app.get("/api/v1/foundation")
    def foundation(request: Request):
        from importlib.util import find_spec
        try:
            request.app.state.vectors._client.get_collections()
            vector_status = "up"
        except Exception:
            vector_status = "down"
        try:
            request.app.state.conversations.client.ping()
            redis_status = "up"
        except RedisError:
            redis_status = "down"
        return {"phase": 1, "mode": settings.storage_mode,
                "persistent": settings.storage_mode != "demo" or bool(settings.qdrant_local_path),
                "services": {"qdrant": vector_status, "redis": redis_status},
                "limits": {"batch_cap": settings.vector_store_batch_cap,
                           "top_k_max": settings.top_k_max,
                           "vector_size": settings.vector_size,
                           "session_ttl_seconds": settings.session_ttl_seconds,
                           "conversation_max_turns": settings.conversation_max_turns},
                "collection": settings.default_collection,
                "laya": {"enabled": settings.laya_enabled, "installed": find_spec("laya") is not None,
                         "timeout_seconds": settings.laya_timeout_seconds}}

    @app.post("/api/v1/collections/{collection}/chunks")
    def upsert(collection: str, body: BatchInput, request: Request):
        manager = request.app.state.vectors
        chunks = [ChunkPayload(**c.model_dump()) for c in body.chunks]
        # Validate the entire batch before creating any collection.
        from app.services.vector_store import _validate_chunk
        if len(chunks) > settings.vector_store_batch_cap:
            raise ChunkValidationError("batch exceeds cap")
        for chunk in chunks:
            _validate_chunk(chunk, settings)
        manager.ensure_collection(collection)
        return {"stored": manager.upsert_batch(chunks, collection)}

    @app.post("/api/v1/collections/{collection}/search")
    def search(collection: str, body: SearchInput, request: Request):
        return {"results": request.app.state.vectors.search_similar(
            body.vector, body.top_k, body.score_threshold, collection, body.document_id)}

    @app.delete("/api/v1/collections/{collection}/documents/{document_id}")
    def delete(collection: str, document_id: str, request: Request):
        request.app.state.vectors.delete_by_document(document_id, collection)
        return {"deleted": True}

    @app.delete("/api/v1/collections/{collection}/chunks/{chunk_id}")
    def delete_chunk(collection: str, chunk_id: str, request: Request):
        request.app.state.vectors.delete_by_chunk(chunk_id, collection)
        return {"deleted": True}

    @app.post("/api/v1/sessions", status_code=201)
    def create_session(request: Request):
        return request.app.state.conversations.create_session()

    @app.get("/api/v1/sessions/{session_id}/history")
    def history(session_id: str, request: Request):
        # Shared path with Team 4C. With an Authorization header the request is a Team 4C call:
        # verified, workspace-scoped, and never falls back to legacy handling on failure.
        if "authorization" in request.headers:
            return tenant_history(request, session_id)
        # Without a header: unchanged legacy behaviour, legacy session keys only.
        try:
            legacy_id = _UUID4_ADAPTER.validate_python(session_id)
        except ValidationError as exc:
            raise RequestValidationError([{**e, "loc": ("path", "session_id", *e["loc"])} for e in exc.errors()]) from None
        return request.app.state.conversations.get_history(legacy_id)

    @app.post("/api/v1/sessions/{session_id}/turns")
    def append(session_id: UUID4, body: TurnInput, request: Request):
        result = request.app.state.conversations.append_turn(session_id, body.query, body.answer)
        if result.available and not result.exists:
            raise HTTPException(404, "Session expired or unknown. Create a new session.")
        return result

    @app.post("/api/v1/sessions/{session_id}/resolve")
    def resolve(session_id: UUID4, body: FollowupInput, request: Request):
        return {"resolved_query": request.app.state.conversations.resolve_followup(body.query, session_id)}

    @app.post("/api/v1/config/validate")
    def validate_config(body: RetrievalConfig):
        return body

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(static / "index.html")

    return app


app = create_app()
