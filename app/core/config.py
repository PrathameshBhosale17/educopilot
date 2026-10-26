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

from functools import lru_cache

from typing import Literal
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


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
    retrieval_corpus_cap: int = Field(default=10000, ge=1, le=100000)

    # --- Local video speech transcription ------------------------------
    video_whisper_model: str = Field(default="base", min_length=1, max_length=100)
    video_max_upload_mb: int = Field(default=256, ge=1, le=1024)
    video_max_duration_seconds: int = Field(default=3600, ge=10, le=14400)
    video_max_transcript_chars: int = Field(default=200000, ge=1000, le=1000000)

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

    @field_validator("qdrant_url", "redis_url", "ollama_url")
    @classmethod
    def _must_be_nonempty_url(cls, value: str) -> str:
        if not value or not value.strip():
            raise ValueError("URL settings must not be empty")
        return value.strip()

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
