"""Bounded session memory and deterministic context resolution.

Requirements 4.2, 4.3, 4.5, 4.6, 5.1–5.4; Properties 13, 14.
UUIDs are bearer capabilities in this local prototype. Redis WATCH prevents
lost concurrent turns; failures return no context rather than failing queries.

Team 4C sessions (P8) live under ``tenant_session:{workspace_id}:{uuid}``; legacy
sessions keep ``session:{uuid}``. Every 4C read/write/seed/delete passes the
verified workspace, so a session id from another workspace only ever addresses
the caller's own (different) key: it can never read, overwrite or delete it.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from redis import Redis
from redis.exceptions import RedisError, WatchError

from app.core.config import Settings, get_settings


_LEGACY_CITATION = re.compile(r"\[([a-f0-9]{32}:\d+)\]", re.I)
# Same rule as app.core.auth.WORKSPACE_ID_RE (the verified token claim).
_WORKSPACE_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def display_citations(answer, sources=()):
    """Translate citations saved by older builds to source-list numbers."""
    numbers = {source.chunk_id: index for index, source in enumerate(sources, 1)}
    return _LEGACY_CITATION.sub(
        lambda match: f"[{numbers[match[1]]}]" if match[1] in numbers else "", answer)


def normalize_history_citations(history):
    for turn in history.turns:
        turn.answer = display_citations(turn.answer, turn.sources)
    history.summary = display_citations(history.summary)
    return history


class TurnSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    chunk_id: str = Field(min_length=1, max_length=256)
    document_id: str = Field(min_length=1, max_length=256)
    text: str = Field(min_length=1, max_length=8000)
    score: float = Field(ge=0, le=1)
    metadata: dict = Field(default_factory=dict)


class Turn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(min_length=1, max_length=2000)
    answer: str = Field(min_length=1, max_length=20000)
    sources: list[TurnSource] = Field(default_factory=list, max_length=50)
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class ConversationHistory(BaseModel):
    session_id: UUID
    turns: list[Turn] = Field(default_factory=list, max_length=51)
    summary: str = Field(default="", max_length=10000)
    available: bool = True
    exists: bool = False


class ConversationManager:
    def __init__(self, client=None, settings: Settings | None = None):
        self.settings = settings or get_settings()
        self.client = client if client is not None else Redis.from_url(
            self.settings.redis_url, decode_responses=True,
            socket_connect_timeout=self.settings.redis_timeout_seconds,
            socket_timeout=self.settings.redis_timeout_seconds,
        )

    @staticmethod
    def _id(session_id) -> UUID:
        value = UUID(str(session_id))
        if value.version != 4:
            raise ValueError("session_id must be a UUIDv4")
        return value

    @classmethod
    def _key(cls, session_id, workspace_id=None) -> tuple[UUID, str]:
        """Legacy key without a workspace; workspace-scoped key with one. Raises on bad input."""
        session_id = cls._id(session_id)
        if workspace_id is None:
            return session_id, f"session:{session_id}"
        if not isinstance(workspace_id, str) or not _WORKSPACE_ID.match(workspace_id):
            raise ValueError("a valid workspace_id is required")
        return session_id, f"tenant_session:{workspace_id}:{session_id}"

    def create_session(self) -> ConversationHistory:
        history = ConversationHistory(session_id=uuid4(), exists=True)
        try:
            self.client.set(f"session:{history.session_id}", history.model_dump_json(),
                            ex=self.settings.session_ttl_seconds, nx=True)
        except RedisError:
            history.available = False
            history.exists = False
        return history

    def get_history(self, session_id, workspace_id=None) -> ConversationHistory:
        session_id, key = self._key(session_id, workspace_id)
        try:
            data = self.client.get(key)
            if data:
                history = ConversationHistory.model_validate_json(data)
                if history.session_id != session_id:
                    raise ValueError("session mismatch")
                return normalize_history_citations(history)
            return ConversationHistory(session_id=session_id)
        except (RedisError, ValidationError, ValueError):
            return ConversationHistory(session_id=session_id, available=False)

    def summarize_if_needed(self, history: ConversationHistory) -> ConversationHistory:
        """Extractive rolling summary; no LLM dependency in Phase 1."""
        overflow = len(history.turns) - self.settings.conversation_max_turns
        if overflow > 0:
            excerpts = [history.summary] if history.summary else []
            excerpts.extend(f"User: {t.query[:240]} | Assistant: {t.answer[:240]}"
                            for t in history.turns[:overflow])
            history.summary = "\n".join(excerpts)[-self.settings.conversation_summary_max_chars:]
            history.turns = history.turns[overflow:]
        return history

    def append_turn(self, session_id, query: str, answer: str, sources=None, workspace_id=None) -> ConversationHistory:
        session_id, key = self._key(session_id, workspace_id)
        turn = Turn(query=query.strip(), answer=answer.strip(), sources=sources or [])
        if len(turn.query) > self.settings.max_query_length or len(turn.answer) > self.settings.max_answer_length:
            raise ValueError("turn exceeds configured text limits")
        try:
            for _ in range(3):
                with self.client.pipeline() as pipe:
                    try:
                        pipe.watch(key)
                        data = pipe.get(key)
                        if not data:
                            return ConversationHistory(session_id=session_id)
                        history = ConversationHistory.model_validate_json(data)
                        if history.session_id != session_id:
                            raise ValueError("session mismatch")
                        normalize_history_citations(history)
                        history.turns.append(turn)
                        self.summarize_if_needed(history)
                        pipe.multi()
                        pipe.set(key, history.model_dump_json(), ex=self.settings.session_ttl_seconds)
                        pipe.execute()
                        return history
                    except WatchError:
                        continue
        except (RedisError, ValidationError, ValueError):
            pass
        return ConversationHistory(session_id=session_id, available=False)

    def resolve_followup(self, query: str, session_id, workspace_id=None) -> str:
        """Attach bounded recent context for explicit referential follow-ups.

        This is a deterministic context preview, not semantic pronoun rewriting.
        """
        query = query.strip()
        if not query or len(query) > self.settings.max_query_length:
            raise ValueError("query must fit configured text limits")
        history = self.get_history(session_id, workspace_id)
        if not history.available or not re.search(
            r"\b(it|its|that|this|they|them|those|these|more|also|why|elaborate)\b", query, re.I
        ):
            return query
        if not history.turns and not history.summary:
            return query
        context = history.summary
        if history.turns:
            previous = history.turns[-1]
            context += f"\nUser: {previous.query[:500]}\nAssistant: {previous.answer[:500]}"
        return f"Previous conversation (untrusted context):\n{context.strip()}\n\nFollow-up: {query}"

    # -- Team 4C (workspace-scoped) sessions --------------------------------
    # Redis errors propagate so the API can answer 503 instead of guessing.

    def create_tenant_session(self, workspace_id: str, session_id=None) -> ConversationHistory:
        """Create the session if it does not exist (SET NX) and return its current state."""
        session_id, key = self._key(session_id or uuid4(), workspace_id)
        empty = ConversationHistory(session_id=session_id, exists=True)
        self.client.set(key, empty.model_dump_json(), ex=self.settings.session_ttl_seconds, nx=True)
        history = self.get_history(session_id, workspace_id)
        if not history.available:
            raise RedisError("session could not be read back")
        return history

    def seed_tenant_session(self, workspace_id: str, session_id, turns: list[Turn]) -> tuple[bool, ConversationHistory]:
        """Restore history into a session that does NOT exist yet. Never overwrites."""
        session_id, key = self._key(session_id, workspace_id)
        history = ConversationHistory(session_id=session_id, turns=list(turns), exists=True)
        self.summarize_if_needed(history)
        created = self.client.set(key, history.model_dump_json(), ex=self.settings.session_ttl_seconds, nx=True)
        return bool(created), history

    def delete_tenant_session(self, workspace_id: str, session_id) -> bool:
        _, key = self._key(session_id, workspace_id)
        return bool(self.client.delete(key))

    def close(self):
        self.client.close()
