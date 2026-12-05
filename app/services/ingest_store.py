"""Durable state for asynchronous Team 4C ingestion (P9a: storage only).

Nothing in the application creates, runs or serves jobs yet: there is no
route and no worker in P9a. Later phases connect this store to the source
fetcher, the ingestion pipeline, a background runner and the /v1 routes, and
make retrieval honour ``active_generations`` (P9b).

Layout under ``Settings.ingest_data_dir``::

    jobs/<job_id>.json                    one record per ingestion job
    registry/<sha256(workspace_id)>.json  per-workspace document state
    spool/<job_id>.bin                    fetched source bytes (source_fetch)

Rules:

- the workspace is always a caller argument that must come from the verified
  service token, never from a request body; job lookups are keyed by
  (workspace, job id), so another workspace's job reads as "not found";
- generations are assigned here, per (workspace, document), strictly
  increasing and never reused -- also across deletion and restarts;
- every write is: exclusive-create temp file -> write -> flush -> fsync ->
  os.replace, so a crash leaves either the old or the new file (plus at most a
  stray temp file, which ``recover()`` removes);
- one process only (local Qdrant already requires a single worker); a
  re-entrant lock serialises every read-modify-write;
- records never contain a source URL: only its origin and a SHA-256 of its
  path. The query string (which may carry a signed capability) is never stored.
- error messages are fixed text chosen by error code, never exception text.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Literal, get_args

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from app.models.canonical import IDENTIFIER_PATTERN, FileType, JobErrorCode, JobStatusResponse

logger = logging.getLogger("app.ingest_store")

# Same rule as app.core.auth.WORKSPACE_ID_RE (the verified token's workspace_id).
WORKSPACE_PATTERN = r"^[A-Za-z0-9_-]{1,128}$"
_WORKSPACE_RE = re.compile(WORKSPACE_PATTERN)
_DOCUMENT_RE = re.compile(IDENTIFIER_PATTERN)
_JOB_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
_SHA256_PATTERN = r"^[0-9a-f]{64}$"
_MAX_RECORD_BYTES = 1024 * 1024
_TEMP_SUFFIXES = (".tmp", ".part")

JobStateValue = Literal["queued", "processing", "ready", "failed"]
OPEN_STATES = frozenset({"queued", "processing"})

# Fixed, generic messages shown to Team 4C. Never built from exception text.
ERROR_MESSAGES: dict[str, str] = {
    "fetch_failed": "The source file could not be retrieved.",
    "unsupported_type": "The source file type is not supported.",
    "file_too_large": "The source file is too large.",
    "extract_failed": "The source could not be processed.",
    "no_text": "No readable content was found in the source.",
    "too_long": "The source content is too long.",
    "embed_failed": "The content could not be indexed. Try again later.",
    "internal": "An internal error occurred.",
    "interrupted": "Processing was interrupted. Try again.",
    "deleted": "The document was deleted before processing finished.",
}
assert set(ERROR_MESSAGES) == set(get_args(JobErrorCode)), "every job error code needs a fixed message"


class IngestStoreError(Exception):
    """Base class for store errors. Messages never contain paths or source URLs."""


class JobConflict(IngestStoreError):
    """The document already has a queued or processing job in this workspace."""


class QueueFull(IngestStoreError):
    """Too many open jobs; the caller should answer 429."""


class InvalidTransition(IngestStoreError):
    """The requested state change is not allowed from the job's current state."""


class StoreCorrupt(IngestStoreError):
    """A stored file failed validation. It is left in place for review."""


class _Record(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)


class JobRecord(_Record):
    version: Literal[1] = 1
    job_id: str = Field(pattern=_JOB_ID_RE.pattern)
    workspace_id: str = Field(pattern=WORKSPACE_PATTERN)
    document_id: str = Field(pattern=IDENTIFIER_PATTERN)
    generation: int = Field(ge=1, le=1_000_000)
    file_type: FileType
    title: str | None = Field(default=None, min_length=1, max_length=255)
    source_origin: str | None = Field(default=None, max_length=300)
    source_path_sha256: str | None = Field(default=None, pattern=_SHA256_PATTERN)
    state: JobStateValue
    error_code: JobErrorCode | None = None
    chunks_indexed: int | None = Field(default=None, ge=0)
    spool_sha256: str | None = Field(default=None, pattern=_SHA256_PATTERN)
    spool_bytes: int | None = Field(default=None, ge=0)
    created_at: float = Field(ge=0)
    updated_at: float = Field(ge=0)

    @model_validator(mode="after")
    def _consistent(self):
        if (self.state == "failed") != (self.error_code is not None):
            raise ValueError("error_code must be set exactly when the job failed")
        if self.chunks_indexed is not None and self.state != "ready":
            raise ValueError("chunks_indexed is only set on ready jobs")
        if (self.spool_sha256 is None) != (self.spool_bytes is None):
            raise ValueError("spool hash and size go together")
        return self

    def to_status(self) -> JobStatusResponse:
        """The public view (P6 contract). Never includes the source or spool details."""
        error = None
        if self.state == "failed":
            error = {"code": self.error_code, "message": ERROR_MESSAGES[self.error_code]}
        return JobStatusResponse(job_id=self.job_id, document_id=self.document_id, generation=self.generation,
                                 state=self.state, error=error, chunks_indexed=self.chunks_indexed)


class DocumentState(_Record):
    last_generation: int = Field(default=0, ge=0, le=1_000_000)
    active_generation: int | None = Field(default=None, ge=1)
    deleted_through: int = Field(default=0, ge=0)
    open_job_id: str | None = Field(default=None, pattern=_JOB_ID_RE.pattern)
    cleanup_pending: bool = False

    @model_validator(mode="after")
    def _consistent(self):
        if self.deleted_through > self.last_generation:
            raise ValueError("deleted_through cannot exceed last_generation")
        if self.active_generation is not None and not (
                self.deleted_through < self.active_generation <= self.last_generation):
            raise ValueError("active_generation must be newer than the last deletion and already assigned")
        return self


class WorkspaceRegistry(_Record):
    version: Literal[1] = 1
    workspace_id: str = Field(pattern=WORKSPACE_PATTERN)
    documents: dict[str, DocumentState] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _document_ids(self):
        for document_id in self.documents:
            if not _DOCUMENT_RE.match(document_id):
                raise ValueError("invalid document id in registry")
        return self


@dataclass(frozen=True)
class CleanupTask:
    """Delete every chunk of the document except ``keep_generation`` (None = delete all)."""
    workspace_id: str
    document_id: str
    keep_generation: int | None


@dataclass
class RecoveryReport:
    requeued: list[tuple[str, str]] = field(default_factory=list)       # (workspace_id, job_id)
    interrupted: list[tuple[str, str]] = field(default_factory=list)    # (workspace_id, job_id)
    cleanups: list[CleanupTask] = field(default_factory=list)
    removed_temp_files: int = 0
    removed_spool_files: int = 0
    expired_jobs: int = 0
    corrupt_files: list[str] = field(default_factory=list)              # file names only


def check_workspace_id(workspace_id: object) -> str:
    if not isinstance(workspace_id, str) or not _WORKSPACE_RE.match(workspace_id):
        raise ValueError("a valid workspace_id is required")
    return workspace_id


def check_document_id(document_id: object) -> str:
    if not isinstance(document_id, str) or not _DOCUMENT_RE.match(document_id):
        raise ValueError("a valid document_id is required")
    return document_id


def _is_job_id(job_id: object) -> bool:
    return isinstance(job_id, str) and bool(_JOB_ID_RE.match(job_id))


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
            size += len(block)
    return digest.hexdigest(), size


class IngestStore:
    """File-backed job and generation store. One instance per process."""

    def __init__(self, root: str | os.PathLike[str], *, clock: Callable[[], float] = time.time) -> None:
        self.root = Path(root).resolve()
        self.jobs_dir = self.root / "jobs"
        self.registry_dir = self.root / "registry"
        self.spool_dir = self.root / "spool"
        for directory in (self.jobs_dir, self.registry_dir, self.spool_dir):
            directory.mkdir(parents=True, exist_ok=True)
        self._clock = clock
        self._lock = threading.RLock()

    # ------------------------------------------------------------ file primitives
    def _replace(self, source: Path, target: Path) -> None:
        # Windows can briefly refuse a replace while a scanner holds the target.
        for attempt in range(5):
            try:
                os.replace(source, target)
                return
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))

    def _atomic_write(self, path: Path, record: BaseModel) -> None:
        data = json.dumps(record.model_dump(mode="json"), sort_keys=True, separators=(",", ":")).encode("utf-8")
        temp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
        descriptor = os.open(temp, flags, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            self._replace(temp, path)
        except BaseException:
            with contextlib.suppress(OSError):
                temp.unlink()
            raise

    @staticmethod
    def _read_json(path: Path) -> object:
        with path.open("rb") as handle:
            data = handle.read(_MAX_RECORD_BYTES + 1)
        if len(data) > _MAX_RECORD_BYTES:
            raise ValueError("record too large")
        return json.loads(data.decode("utf-8"))

    # ------------------------------------------------------------ paths
    def _job_path(self, job_id: str) -> Path:
        if not _is_job_id(job_id):
            raise ValueError("invalid job id")
        return self.jobs_dir / f"{job_id}.json"

    def spool_path(self, job_id: str) -> Path:
        """Where the fetched source of ``job_id`` is (to be) stored."""
        if not _is_job_id(job_id):
            raise ValueError("invalid job id")
        return self.spool_dir / f"{job_id}.bin"

    def _registry_path(self, workspace_id: str) -> Path:
        # Hashed: no workspace text in file names, and no case collisions on Windows.
        return self.registry_dir / (hashlib.sha256(workspace_id.encode("utf-8")).hexdigest() + ".json")

    # ------------------------------------------------------------ records
    def _read_job(self, job_id: str) -> JobRecord | None:
        path = self._job_path(job_id)
        if not path.is_file():
            return None
        try:
            record = JobRecord.model_validate(self._read_json(path))
        except (OSError, ValueError, ValidationError):
            logger.error("ingest job record failed validation and was left in place: %s", path.name)
            return None
        if record.job_id != job_id:
            logger.error("ingest job record does not match its file name and was ignored: %s", path.name)
            return None
        return record

    def _load_registry(self, workspace_id: str) -> WorkspaceRegistry:
        path = self._registry_path(workspace_id)
        if not path.is_file():
            return WorkspaceRegistry(workspace_id=workspace_id)
        try:
            registry = WorkspaceRegistry.model_validate(self._read_json(path))
        except (OSError, ValueError, ValidationError):
            raise StoreCorrupt("a workspace registry file failed validation") from None
        if registry.workspace_id != workspace_id:
            raise StoreCorrupt("a workspace registry file belongs to a different workspace")
        return registry

    def _save_document(self, registry: WorkspaceRegistry, document_id: str, state: DocumentState) -> WorkspaceRegistry:
        updated = registry.model_copy(update={"documents": {**registry.documents, document_id: state}})
        updated = WorkspaceRegistry.model_validate(updated.model_dump())   # re-validate before writing
        self._atomic_write(self._registry_path(registry.workspace_id), updated)
        return updated

    def _all_jobs(self, report: RecoveryReport | None = None) -> list[JobRecord]:
        jobs = []
        for path in sorted(self.jobs_dir.glob("*.json")):
            job_id = path.stem
            record = self._read_job(job_id) if _is_job_id(job_id) else None
            if record is None:
                if report is not None:
                    report.corrupt_files.append(path.name)
                continue
            jobs.append(record)
        return jobs

    def _write_job(self, record: JobRecord) -> JobRecord:
        record = JobRecord.model_validate(record.model_dump())   # re-validate before writing
        self._atomic_write(self._job_path(record.job_id), record)
        return record

    # ------------------------------------------------------------ public API
    def create_job(self, workspace_id: str, document_id: str, file_type: str, *, queue_max: int,
                   title: str | None = None, source_origin: str | None = None,
                   source_path_sha256: str | None = None) -> JobRecord:
        """Accept a job: assign the next generation and record it as ``queued``.

        Raises ``JobConflict`` if the document already has an open job in this
        workspace and ``QueueFull`` if ``queue_max`` jobs are already open.
        """
        check_workspace_id(workspace_id)
        check_document_id(document_id)
        if not isinstance(queue_max, int) or isinstance(queue_max, bool) or queue_max < 1:
            raise ValueError("queue_max must be a positive integer")
        with self._lock:
            registry = self._load_registry(workspace_id)
            document = registry.documents.get(document_id, DocumentState())
            if document.open_job_id is not None:
                existing = self._read_job(document.open_job_id)
                if existing is not None and existing.state in OPEN_STATES:
                    raise JobConflict("the document already has an open ingestion job")
            open_jobs = sum(1 for job in self._all_jobs() if job.state in OPEN_STATES)
            if open_jobs >= queue_max:
                raise QueueFull("too many open ingestion jobs")
            now = self._clock()
            job = JobRecord(job_id=str(uuid.uuid4()), workspace_id=workspace_id, document_id=document_id,
                            generation=document.last_generation + 1, file_type=file_type, title=title,
                            source_origin=source_origin, source_path_sha256=source_path_sha256,
                            state="queued", created_at=now, updated_at=now)
            path = self._job_path(job.job_id)
            if path.exists():   # a fresh uuid4 never collides; refuse rather than overwrite
                raise IngestStoreError("job id collision")
            # Job first, then registry: recover() repairs the registry if a crash falls between.
            self._write_job(job)
            self._save_document(registry, document_id, document.model_copy(
                update={"last_generation": job.generation, "open_job_id": job.job_id}))
            return job

    def get_job(self, workspace_id: str, job_id: str) -> JobRecord | None:
        """The job, or ``None`` if it does not exist or belongs to another workspace."""
        if not isinstance(workspace_id, str) or not _WORKSPACE_RE.match(workspace_id) or not _is_job_id(job_id):
            return None
        with self._lock:
            record = self._read_job(job_id)
        if record is None or record.workspace_id != workspace_id:
            return None
        return record

    def _owned(self, workspace_id: str, job_id: str) -> JobRecord:
        record = self.get_job(workspace_id, job_id)
        if record is None:
            raise IngestStoreError("job not found")
        return record

    def _close_document_job(self, record: JobRecord) -> None:
        registry = self._load_registry(record.workspace_id)
        document = registry.documents.get(record.document_id)
        if document is not None and document.open_job_id == record.job_id:
            self._save_document(registry, record.document_id, document.model_copy(update={"open_job_id": None}))

    def mark_spooled(self, workspace_id: str, job_id: str, sha256: str, size: int) -> JobRecord:
        """Record that the source bytes are in ``spool_path(job_id)`` (queued jobs only)."""
        with self._lock:
            record = self._owned(workspace_id, job_id)
            if record.state != "queued":
                raise InvalidTransition("only queued jobs can be spooled")
            return self._write_job(record.model_copy(update={
                "spool_sha256": sha256, "spool_bytes": size, "updated_at": self._clock()}))

    def start_processing(self, workspace_id: str, job_id: str) -> JobRecord:
        with self._lock:
            record = self._owned(workspace_id, job_id)
            if record.state != "queued" or record.spool_sha256 is None:
                raise InvalidTransition("only spooled, queued jobs can start processing")
            return self._write_job(record.model_copy(update={"state": "processing", "updated_at": self._clock()}))

    def complete(self, workspace_id: str, job_id: str, chunks_indexed: int) -> JobRecord:
        with self._lock:
            record = self._owned(workspace_id, job_id)
            if record.state != "processing":
                raise InvalidTransition("only processing jobs can complete")
            updated = self._write_job(record.model_copy(update={
                "state": "ready", "chunks_indexed": chunks_indexed, "updated_at": self._clock()}))
            self._close_document_job(updated)
            return updated

    def fail(self, workspace_id: str, job_id: str, code: str) -> JobRecord:
        """Fail an open job with a fixed error code. Failing a finished job is refused."""
        if code not in ERROR_MESSAGES:
            raise ValueError("unknown job error code")
        with self._lock:
            record = self._owned(workspace_id, job_id)
            if record.state not in OPEN_STATES:
                raise InvalidTransition("only open jobs can fail")
            updated = self._write_job(record.model_copy(update={
                "state": "failed", "error_code": code, "updated_at": self._clock()}))
            self._close_document_job(updated)
            return updated

    def activate(self, workspace_id: str, document_id: str, generation: int) -> bool:
        """Make ``generation`` the document's only citable generation (P9b reads this).

        Refused (False) if the generation was never assigned, the document was
        deleted at or after it, or a newer generation is already active.
        """
        check_workspace_id(workspace_id)
        check_document_id(document_id)
        with self._lock:
            registry = self._load_registry(workspace_id)
            document = registry.documents.get(document_id)
            if document is None or not isinstance(generation, int) or isinstance(generation, bool):
                return False
            if not document.deleted_through < generation <= document.last_generation:
                return False
            if document.active_generation is not None and generation < document.active_generation:
                return False
            self._save_document(registry, document_id, document.model_copy(
                update={"active_generation": generation, "cleanup_pending": True}))
            return True

    def may_publish(self, workspace_id: str, document_id: str, generation: int) -> bool:
        """True while ``generation`` could still become active (not deleted, not superseded)."""
        check_workspace_id(workspace_id)
        check_document_id(document_id)
        with self._lock:
            document = self._load_registry(workspace_id).documents.get(document_id)
        if document is None or not document.deleted_through < generation <= document.last_generation:
            return False
        return document.active_generation is None or generation > document.active_generation

    def active_generations(self, workspace_id: str) -> dict[str, int]:
        """Snapshot ``{document_id: active_generation}`` for one workspace (a copy)."""
        check_workspace_id(workspace_id)
        with self._lock:
            registry = self._load_registry(workspace_id)
        return {doc: state.active_generation for doc, state in registry.documents.items()
                if state.active_generation is not None}

    def mark_deleted(self, workspace_id: str, document_id: str) -> None:
        """Stop the document being citable now; fail its open job; schedule chunk deletion.

        Idempotent. Later submissions get a newer generation than the deletion.
        """
        check_workspace_id(workspace_id)
        check_document_id(document_id)
        with self._lock:
            registry = self._load_registry(workspace_id)
            document = registry.documents.get(document_id, DocumentState())
            if document.open_job_id is not None:
                record = self._read_job(document.open_job_id)
                if record is not None and record.state in OPEN_STATES:
                    self._write_job(record.model_copy(update={
                        "state": "failed", "error_code": "deleted", "updated_at": self._clock()}))
            self._save_document(registry, document_id, document.model_copy(update={
                "active_generation": None, "deleted_through": document.last_generation,
                "open_job_id": None, "cleanup_pending": True}))

    def pending_cleanups(self) -> list[CleanupTask]:
        tasks = []
        with self._lock:
            for path in sorted(self.registry_dir.glob("*.json")):
                try:
                    registry = WorkspaceRegistry.model_validate(self._read_json(path))
                except (OSError, ValueError, ValidationError):
                    continue
                if path != self._registry_path(registry.workspace_id):
                    continue
                for document_id, state in sorted(registry.documents.items()):
                    if state.cleanup_pending:
                        tasks.append(CleanupTask(registry.workspace_id, document_id, state.active_generation))
        return tasks

    def cleanup_done(self, task: CleanupTask) -> bool:
        """Clear the pending flag only if nothing changed since ``task`` was issued."""
        with self._lock:
            registry = self._load_registry(task.workspace_id)
            document = registry.documents.get(task.document_id)
            if document is None or not document.cleanup_pending or document.active_generation != task.keep_generation:
                return False
            self._save_document(registry, task.document_id, document.model_copy(update={"cleanup_pending": False}))
            return True

    # ------------------------------------------------------------ restart recovery
    def recover(self, *, retention_seconds: float) -> RecoveryReport:
        """Bring the store to a consistent state after a restart. Touches only this store's folders.

        - stray temp files (from interrupted writes) are removed;
        - an open job whose spooled source is intact is re-queued (processing is
          re-run from the start; chunk ids per generation make that idempotent);
        - an open job without an intact spool fails with ``interrupted``;
        - registries are repaired if a crash fell between a job write and its
          registry write (generations are never reused);
        - spool files of finished or unknown jobs are removed;
        - finished jobs older than ``retention_seconds`` are removed;
        - corrupt files are reported by name and left in place.
        """
        report = RecoveryReport()
        with self._lock:
            for directory in (self.jobs_dir, self.registry_dir, self.spool_dir):
                for path in directory.iterdir():
                    if path.is_file() and path.name.startswith(".") and path.name.endswith(_TEMP_SUFFIXES):
                        with contextlib.suppress(OSError):
                            path.unlink()
                            report.removed_temp_files += 1

            jobs = self._all_jobs(report)
            by_document: dict[tuple[str, str], list[JobRecord]] = {}
            for record in jobs:
                by_document.setdefault((record.workspace_id, record.document_id), []).append(record)

            survivors: dict[str, JobRecord] = {}
            for record in jobs:
                if record.state not in OPEN_STATES:
                    survivors[record.job_id] = record
                    continue
                newer_open = any(other.state in OPEN_STATES and other.generation > record.generation
                                 for other in by_document[(record.workspace_id, record.document_id)])
                spool = self.spool_path(record.job_id)
                intact = False
                if not newer_open and record.spool_sha256 is not None and spool.is_file():
                    try:
                        intact = _sha256_file(spool) == (record.spool_sha256, record.spool_bytes)
                    except OSError:
                        intact = False
                if intact:
                    updated = self._write_job(record.model_copy(update={"state": "queued",
                                                                        "updated_at": self._clock()}))
                    report.requeued.append((record.workspace_id, record.job_id))
                else:
                    updated = self._write_job(record.model_copy(update={
                        "state": "failed", "error_code": "interrupted", "updated_at": self._clock()}))
                    report.interrupted.append((record.workspace_id, record.job_id))
                survivors[record.job_id] = updated

            for workspace_id in sorted({record.workspace_id for record in survivors.values()}):
                try:
                    registry = self._load_registry(workspace_id)
                except StoreCorrupt:
                    report.corrupt_files.append(self._registry_path(workspace_id).name)
                    continue
                documents = dict(registry.documents)
                for (ws, document_id), records in by_document.items():
                    if ws != workspace_id:
                        continue
                    current = documents.get(document_id, DocumentState())
                    latest = max(survivors[r.job_id].generation for r in records)
                    open_ids = [survivors[r.job_id].job_id for r in records if survivors[r.job_id].state in OPEN_STATES]
                    repaired = current.model_copy(update={
                        "last_generation": max(current.last_generation, latest),
                        "open_job_id": open_ids[0] if open_ids else None})
                    if repaired != current:
                        documents[document_id] = DocumentState.model_validate(repaired.model_dump())
                if documents != registry.documents:
                    self._atomic_write(self._registry_path(workspace_id),
                                       WorkspaceRegistry(workspace_id=workspace_id, documents=documents))

            now = self._clock()
            for record in list(survivors.values()):
                if record.state not in OPEN_STATES and now - record.updated_at > retention_seconds:
                    with contextlib.suppress(OSError):
                        self._job_path(record.job_id).unlink()
                        report.expired_jobs += 1
                        del survivors[record.job_id]

            # A job file that failed validation keeps its spool too (left for review).
            unreadable = {path.stem for path in self.jobs_dir.glob("*.json")} - set(survivors)
            for path in self.spool_dir.iterdir():
                if not path.is_file() or path.name.startswith(".") or path.stem in unreadable:
                    continue
                owner = survivors.get(path.stem) if path.suffix == ".bin" and _is_job_id(path.stem) else None
                if owner is None or owner.state not in OPEN_STATES:
                    with contextlib.suppress(OSError):
                        path.unlink()
                        report.removed_spool_files += 1

        report.cleanups = self.pending_cleanups()
        return report
