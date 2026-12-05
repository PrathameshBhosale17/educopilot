"""Thread-safe access to an embedded (local-mode) Qdrant client.

Integration audit fix (2026-10-29, round 5). ``QdrantClient(path=...)`` and ``QdrantClient(":memory:")`` run
Qdrant inside this process on a SQLite file and numpy arrays, and are not safe for concurrent use. FastAPI runs
the synchronous vector-store calls in a thread pool, so two requests at once (Team 4C deletes a workspace's
documents in parallel; two uploads finish together; a query during an upsert) reached the client from several
threads. Live result on the laptop: one ``DELETE /v1/documents`` answered 500 with
``sqlite3.OperationalError: not an error``; a sandbox repro made 7 of 8 parallel deletes fail while the
in-memory index had already dropped the points, so the SQLite file and memory disagreed (deleted chunks could
come back after a restart).

``serialized`` wraps such a client so that every public method call holds one process-wide lock. It is only
applied to the embedded clients ``create_app`` constructs itself; a Qdrant server (``QDRANT_URL``) is
unaffected. Nothing about the client's behaviour, the collections or the models changes.
"""
from __future__ import annotations

import functools
import threading
from typing import Any


class SerializedQdrantClient:
    """Forwards public attributes of ``client``; callables run while holding one re-entrant lock."""

    def __init__(self, client: Any) -> None:
        self._inner = client
        self._lock = threading.RLock()

    @property
    def inner(self) -> Any:
        return self._inner

    def __getattr__(self, name: str) -> Any:
        attribute = getattr(self._inner, name)
        if name.startswith("_") or not callable(attribute):
            return attribute

        @functools.wraps(attribute)
        def locked(*args, **kwargs):
            with self._lock:
                return attribute(*args, **kwargs)

        return locked


def serialized(client: Any) -> Any:
    """Wrap an embedded Qdrant client once (idempotent)."""
    return client if isinstance(client, SerializedQdrantClient) else SerializedQdrantClient(client)
