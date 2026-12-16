"""Environment-driven application settings.

Requirement IDs: 7.1 (project scaffold / config), 7.2 (env-driven settings,
sane defaults for top_k/score_threshold/window_size/session TTL).

Security controls (Phase 1, plan.md "Security controls for this phase"):
- No secrets are hardcoded anywhere in this module. Every connection string
  / URL / credential-bearing setting is sourced from environment variables
  (optionally via a local `.env` file that is never committed) and has only
  non-sensitive defaults suitable for local development.
- Batch insert size is capped at 1000 server-side (``vector_store_batch_cap``)
  regardless of what a client requests; this value is read once here and
  enforced again defensively inside ``VectorStoreManager``.
- Session TTL defaults to 30 minutes to bound unbounded memory/PII exposure
  in Redis (used by the Phase 1 ConversationManager workstream).
"""

from __future__ import annotations

import re
from functools import lru_cache

from typing import Literal
from urllib.parse import urlsplit
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


# --- Team 4C ingestion source origins (P9a) -------------------------------
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "[::1]"})
_ORIGIN_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$")
MAX_INGEST_ORIGINS = 20


def normalize_ingest_origin(value: str) -> str:
    """Return ``scheme://host:port`` for an exact origin, or raise ``ValueError``.

    Only ``http``/``https`` with an ASCII host name or IPv4 address (or ``[::1]``);
    no user info, path, query or fragment. Plain ``http`` is allowed only for
    loopback hosts. The port is always explicit, so comparisons are exact.
    """
    raw = value.strip() if isinstance(value, str) else ""
    if not raw or len(raw) > 300 or any(ch in raw for ch in "\\@?#") or not raw.isascii():
        raise ValueError("an ingest origin must be exactly scheme://host[:port]")
    parts = urlsplit(raw)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("an ingest origin must be exactly scheme://host[:port]")
    try:
        port = parts.port
    except ValueError:
        raise ValueError("an ingest origin has an invalid port") from None
    host = (parts.hostname or "").lower()
    if host == "::1":
        host = "[::1]"
    elif not _ORIGIN_HOST_RE.match(host):
        raise ValueError("an ingest origin must name a plain host")
    port = port or (443 if scheme == "https" else 80)
    if not 1 <= port <= 65535:
        raise ValueError("an ingest origin has an invalid port")
    if scheme == "http" and host not in LOOPBACK_HOSTS:
        raise ValueError("plain http ingest origins are allowed only for loopback hosts")
    return f"{scheme}://{host}:{port}"


class Settings(BaseSettings):
    """Central, env-driven configuration for the RAG service.

    All fields can be overridden via environment variables (or a `.env`
    file, see `.env.example`) using the field name upper-cased, e.g.
    ``QDRANT_URL``, ``TOP_K_DEFAULT``. No field carries a real secret
    default -- credentials must be supplied by the deployment environment.
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # --- Service identity -------------------------------------------------
    app_name: str = Field(default="advanced-rag-semantic-search")
    environment: str = Field(default="development")
    storage_mode: Literal["local", "demo", "external"] = "local"

    # --- Qdrant (vector store) ---------------------------------------------
    qdrant_url: str = Field(default="http://localhost:6333")
    qdrant_api_key: str | None = Field(default=None)
    qdrant_grpc_port: int = Field(default=6334, ge=1, le=65535)
    qdrant_prefer_grpc: bool = Field(default=False)
    qdrant_timeout_seconds: float = Field(default=10.0, gt=0)

    default_collection: str = Field(default="documents", pattern=r"^[A-Za-z0-9_-]{1,128}$")
    vector_size: int = Field(default=384, gt=0)
    embedding_model: str = "all-minilm"
    embedding_context_tokens: int = Field(default=512, ge=64, le=131072)
    chunk_max_chars: int = Field(default=1200, ge=32, le=8000)
    qdrant_local_path: str | None = None
    distance_metric: Literal["Cosine", "Dot", "Euclid", "Manhattan"] = "Cosine"

    # --- Remote embedding API (Colab / Qwen3-Embedding-8B) ----------------
    # Set EMBED_API_URL to the ngrok/Colab endpoint that exposes Qwen3.
    # When set, the local embed() function calls this API instead of Ollama.
    # EMBED_API_KEY is sent as a Bearer token; leave empty if the Colab
    # notebook does not require authentication.
    embed_api_url: str | None = Field(default=None)
    embed_api_key: str | None = Field(default=None)
    embed_api_timeout_seconds: float = Field(default=120.0, gt=0)

    # --- Retry / resilience --------------------------------------------
    vector_store_max_retries: int = Field(default=3, ge=1, le=10)
    vector_store_backoff_base_seconds: float = Field(default=0.5, gt=0)

    # --- Batching / payload limits --------------------------------------
    vector_store_batch_cap: int = Field(default=1000, gt=0, le=1000)
    max_chunk_text_length: int = Field(default=8000, gt=0)
    max_metadata_bytes: int = Field(default=4096, gt=0)

    # --- Redis (conversation state; used by agent-conversation-manager) --
    redis_url: str = Field(default="redis://localhost:6379/0")
    session_ttl_seconds: int = Field(default=1800, gt=0)  # 30 minutes
    redis_timeout_seconds: float = Field(default=2.0, gt=0, le=10)
    conversation_max_turns: int = Field(default=6, ge=1, le=50)
    conversation_summary_max_chars: int = Field(default=2000, ge=100, le=10000)
    max_answer_length: int = Field(default=20000, ge=1, le=20000)

    # --- Ollama (LLM generation; used in Phase 2) -----------------------
    ollama_url: str = Field(default="http://localhost:11434")
    ollama_model: str = Field(default="gemma3:1b", min_length=1)
    ollama_timeout_seconds: float = Field(default=120.0, gt=0)
    ollama_enabled: bool = True
    ollama_auto_start: bool = True
    ollama_auto_pull: bool = True
    ollama_startup_timeout_seconds: float = Field(default=30, gt=0)
    ollama_pull_timeout_seconds: float = Field(default=900, gt=0)
    ollama_max_tokens: int = Field(default=512, ge=1, le=4096)
    rag_generation_timeout_seconds: float = Field(default=120, gt=0)
    ollama_context_tokens: int = Field(default=8192, ge=2048, le=131072)
    # How long Ollama keeps the model loaded after a request ("30m", "1h", "-1" = always). Ollama's own
    # default is 5 minutes, after which the next question first waits for the model to load again.
    ollama_keep_alive: str = Field(default="30m", pattern=r"^(-1|0|\d{1,5}(ms|s|m|h)?)$")
    # When the uploaded materials cannot answer a question (the reply would be "The available documents do not
    # provide enough context..."), answer from the model's general knowledge instead. That answer is clearly
    # labelled as not coming from the materials and has no citations. Answers grounded in the materials are
    # unchanged. False restores the plain "not enough context" reply.
    general_answer_fallback: bool = True
    retrieval_corpus_cap: int = Field(default=10000, ge=1, le=100000)

    # --- Local video speech transcription ------------------------------
    video_whisper_model: str = Field(default="base", min_length=1, max_length=100)
    video_max_upload_mb: int = Field(default=256, ge=1, le=1024)
    video_max_duration_seconds: int = Field(default=3600, ge=10, le=14400)
    video_max_transcript_chars: int = Field(default=200000, ge=1000, le=1000000)
    # MP4 and YouTube speech through Groq's hosted Whisper (whisper-large-v3), used only when GROQ_API_KEY is
    # set. Non-English speech uses Groq's translation to English. Any Groq failure (no network, bad key, rate
    # limit) falls back to the local model above. The audio is sent in pieces of this many seconds.
    video_groq_enabled: bool = True
    video_groq_model: str = Field(default="whisper-large-v3", min_length=1, max_length=100)
    video_groq_chunk_seconds: int = Field(default=600, ge=60, le=1800)
    # YouTube links whose captions cannot be used (YouTube blocks caption downloads, the video has none, or
    # they are not in English): download only the audio and transcribe it with the model above, translating
    # non-English speech to English. Same duration limit as uploaded videos.
    youtube_audio_fallback: bool = True
    youtube_audio_max_bytes: int = Field(default=150 * 1024 * 1024, ge=1024 * 1024, le=1024 * 1024 * 1024)

    # --- Optional local LAYA passage decision layer ---------------------
    laya_enabled: bool = False
    laya_timeout_seconds: float = Field(default=20.0, gt=0, le=60)

    # --- Retrieval defaults (Req 4.1, 4.7; Property 15, 16) --------------
    top_k_default: int = Field(default=5, ge=1, le=100)
    top_k_max: int = Field(default=50, ge=1, le=200)
    score_threshold_default: float = Field(default=0.5, ge=0.0, le=1.0)
    window_size_default: int = Field(default=3, ge=0, le=20)
    max_query_length: int = Field(default=2000, gt=0)

    # --- Evaluation pipeline (Phase 3) ------------------------------------
    evaluation_batch_cap: int = Field(default=50, gt=0, le=50)

    # --- Multimedia ingestion (PDF / image / video) ----------------------
    # PDF is parsed locally with pypdf. Image captioning/OCR and video
    # transcription call a free cloud provider (Groq by default) over HTTPS;
    # no key is committed -- supply GROQ_API_KEY via .env. Model tags drift,
    # so they are env-overridable and provider errors are surfaced verbatim.
    media_max_bytes: int = Field(default=25 * 1024 * 1024, gt=0)  # 25 MiB (Groq free audio cap)
    media_timeout_seconds: float = Field(default=120.0, gt=0)
    # Transcription (video/audio -> text): Groq Whisper.
    groq_api_key: str | None = Field(default=None)
    groq_url: str = Field(default="https://api.groq.com/openai/v1")
    groq_whisper_model: str = Field(default="whisper-large-v3-turbo", min_length=1)
    # Vision (image -> caption + OCR): a separate OpenAI-compatible endpoint,
    # default Google Gemini's free tier (Groq exposes no vision model). Falls
    # back to the Groq key/url if a dedicated vision key is not set.
    vision_api_key: str | None = Field(default=None)
    vision_url: str = Field(default="https://generativelanguage.googleapis.com/v1beta/openai")
    vision_model: str = Field(default="gemini-2.0-flash", min_length=1)

    # --- Internal service JWT verification (Team 4C -> 4A/4B) -----------
    # Public keys only (a JWKS file outside the repository). Missing or invalid
    # values disable every Team 4C-facing route with 503 (fail closed); legacy
    # workbench routes are unaffected.
    service_jwt_jwks_file: str | None = None
    service_jwt_issuer: str | None = None
    service_jwt_leeway_seconds: int = Field(default=30, ge=0, le=120)
    service_jwt_max_ttl_seconds: int = Field(default=300, ge=30, le=3600)
    service_jwt_replay_cache_size: int = Field(default=100_000, ge=100, le=1_000_000)

    # --- Team 4C asynchronous ingestion (P9) ------------------------------
    # Durable job records, the per-workspace generation registry and fetched
    # source files live under INGEST_DATA_DIR (default: inside the git-ignored
    # /data folder). INGEST_ALLOWED_ORIGINS is a comma-separated list of exact
    # origins (scheme://host[:port]) that PDF/MP4 sources may be fetched from;
    # empty (the default) allows none. Plain http only for loopback hosts.
    # YouTube ingestion stays off unless INGEST_YOUTUBE_ENABLED=true. Size
    # limits reuse MEDIA_MAX_BYTES (PDF) and VIDEO_MAX_UPLOAD_MB (MP4).
    ingest_data_dir: str = Field(default="data/ingest", min_length=1, max_length=240)
    ingest_allowed_origins: str = Field(default="", max_length=4000)
    ingest_youtube_enabled: bool = False
    ingest_fetch_connect_timeout_seconds: float = Field(default=10.0, gt=0, le=60)
    ingest_fetch_total_timeout_seconds: float = Field(default=120.0, gt=0, le=1800)
    ingest_fetch_concurrency: int = Field(default=2, ge=1, le=4)
    ingest_queue_max: int = Field(default=20, ge=1, le=200)
    ingest_job_retention_days: int = Field(default=7, ge=1, le=90)

    # --- Team 4C production hardening (Task 10, app/core/production.py) ---
    # ENVIRONMENT=production serves only Team 4C's service-token routes and /healthz.
    # LEGACY_WORKBENCH_ENABLED: unset = workbench on in development; false = off.
    # Ignored in production, where the workbench is always off.
    legacy_workbench_enabled: bool | None = None

    @field_validator("legacy_workbench_enabled", mode="before")
    @classmethod
    def _empty_flag_is_unset(cls, value):
        # `LEGACY_WORKBENCH_ENABLED=` (empty, as in .env.example) means "use the default".
        return None if isinstance(value, str) and not value.strip() else value

    @field_validator("qdrant_url", "redis_url", "ollama_url")
    @classmethod
    def _must_be_nonempty_url(cls, value: str) -> str:
        if not value or not value.strip():
            raise ValueError("URL settings must not be empty")
        return value.strip()

    @field_validator("ingest_allowed_origins")
    @classmethod
    def _valid_ingest_origins(cls, value: str) -> str:
        origins = [normalize_ingest_origin(part) for part in value.split(",") if part.strip()]
        if len(origins) > MAX_INGEST_ORIGINS:
            raise ValueError(f"at most {MAX_INGEST_ORIGINS} ingest origins are allowed")
        return ",".join(dict.fromkeys(origins))

    def ingest_origins(self) -> tuple[str, ...]:
        """The normalized allow-list (empty tuple = no PDF/MP4 source is allowed)."""
        return tuple(origin for origin in self.ingest_allowed_origins.split(",") if origin)

    @field_validator("top_k_max")
    @classmethod
    def _top_k_max_at_least_default(cls, value: int, info) -> int:
        default = info.data.get("top_k_default")
        if default is not None and value < default:
            raise ValueError("top_k_max must be >= top_k_default")
        return value


@lru_cache
def get_settings() -> Settings:
    """Return a process-wide cached ``Settings`` instance.

    Cached with ``lru_cache`` so environment variables are parsed once;
    call ``get_settings.cache_clear()`` in tests that need to reload env.
    """

    return Settings()
