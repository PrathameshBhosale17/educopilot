"""P9a: durable ingestion job store (no routes or workers exist yet)."""
import hashlib
import json
import os
import threading
import uuid
from typing import get_args

import pytest

from app.models.canonical import JobErrorCode, JobStatusResponse
from app.services import ingest_store as store_module
from app.services.ingest_store import (ERROR_MESSAGES, CleanupTask, IngestStore, InvalidTransition, JobConflict,
                                       QueueFull, StoreCorrupt)

WS_A, WS_B = "65f1c2a9e4b0a1b2c3d4e5f6", "75f1c2a9e4b0a1b2c3d4e5f7"
DOC = "65f1c2a9e4b0a1b2c3d4e5aa"
DAY = 86400.0


class Clock:
    def __init__(self, now=1_000_000.0):
        self.now = now

    def __call__(self):
        return self.now


def make(tmp_path, clock=None):
    return IngestStore(tmp_path / "ingest", clock=clock or Clock())


def spool(store, job, data=b"%PDF-1.7 test"):
    path = store.spool_path(job.job_id)
    path.write_bytes(data)
    return store.mark_spooled(job.workspace_id, job.job_id, hashlib.sha256(data).hexdigest(), len(data))


def finish(store, job, chunks=3):
    spool(store, job)
    store.start_processing(job.workspace_id, job.job_id)
    assert store.activate(job.workspace_id, job.document_id, job.generation)
    return store.complete(job.workspace_id, job.job_id, chunks)


def all_files(root):
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


def test_generations_are_server_assigned_and_strictly_increase(tmp_path):
    store = make(tmp_path)
    first = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    assert first.generation == 1 and first.state == "queued"
    finish(store, first)
    second = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    assert second.generation == 2
    store.fail(WS_A, second.job_id, "fetch_failed")
    assert store.create_job(WS_A, DOC, "pdf", queue_max=5).generation == 3


def test_open_job_conflicts_only_within_the_same_workspace(tmp_path):
    store = make(tmp_path)
    store.create_job(WS_A, DOC, "pdf", queue_max=5)
    with pytest.raises(JobConflict):
        store.create_job(WS_A, DOC, "pdf", queue_max=5)
    other = store.create_job(WS_B, DOC, "pdf", queue_max=5)   # same document id, other workspace
    assert other.generation == 1


def test_queue_limit(tmp_path):
    store = make(tmp_path)
    store.create_job(WS_A, "d1", "pdf", queue_max=2)
    store.create_job(WS_A, "d2", "pdf", queue_max=2)
    with pytest.raises(QueueFull):
        store.create_job(WS_A, "d3", "pdf", queue_max=2)


def test_get_job_is_scoped_to_the_workspace(tmp_path):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "mp4", queue_max=5)
    assert store.get_job(WS_A, job.job_id) == job
    assert store.get_job(WS_B, job.job_id) is None
    assert store.get_job(WS_A, str(uuid.uuid4())) is None
    for bad in ("../x", "", job.job_id.upper(), None):
        assert store.get_job(WS_A, bad) is None
    assert store.get_job("../ws", job.job_id) is None


@pytest.mark.parametrize("workspace,document", [("", DOC), ("../x", DOC), ("w" * 129, DOC), (WS_A, "../d"),
                                                (WS_A, ""), (WS_A, "d" * 129), (None, DOC)])
def test_identifiers_are_validated(tmp_path, workspace, document):
    with pytest.raises(ValueError):
        make(tmp_path).create_job(workspace, document, "pdf", queue_max=5)


def test_state_survives_a_new_store_instance(tmp_path):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5, title="Notes.pdf")
    finish(store, job, chunks=7)
    reopened = make(tmp_path)
    record = reopened.get_job(WS_A, job.job_id)
    assert record.state == "ready" and record.chunks_indexed == 7 and record.title == "Notes.pdf"
    assert reopened.active_generations(WS_A) == {DOC: 1}


def test_transitions_are_enforced(tmp_path):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    with pytest.raises(InvalidTransition):        # nothing fetched yet
        store.start_processing(WS_A, job.job_id)
    with pytest.raises(InvalidTransition):
        store.complete(WS_A, job.job_id, 1)
    finish(store, job)
    for action in (lambda: store.start_processing(WS_A, job.job_id), lambda: store.fail(WS_A, job.job_id, "internal"),
                   lambda: store.complete(WS_A, job.job_id, 1)):
        with pytest.raises(InvalidTransition):
            action()
    with pytest.raises(ValueError):
        store.fail(WS_A, store.create_job(WS_A, "d2", "pdf", queue_max=5).job_id, "Traceback: secret")


def test_error_messages_are_fixed_and_cover_every_code(tmp_path):
    assert set(ERROR_MESSAGES) == set(get_args(JobErrorCode))
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    status = store.fail(WS_A, job.job_id, "embed_failed").to_status()
    assert isinstance(status, JobStatusResponse)
    assert status.error.code == "embed_failed" and status.error.message == ERROR_MESSAGES["embed_failed"]


def test_status_view_and_records_never_contain_a_url(tmp_path):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5, source_origin="http://localhost:3000",
                           source_path_sha256=hashlib.sha256(b"/api/local-storage/x").hexdigest())
    finish(store, job)
    status = store.get_job(WS_A, job.job_id).to_status().model_dump(mode="json")
    assert set(status) == {"job_id", "document_id", "generation", "state", "error", "chunks_indexed"}
    for path in (tmp_path / "ingest").rglob("*.json"):
        text = path.read_text(encoding="utf-8")
        assert "capability" not in text and "local-storage" not in text and "?" not in text


def test_activation_rules(tmp_path):
    store = make(tmp_path)
    assert not store.activate(WS_A, DOC, 1)                        # never assigned
    g1 = finish(store, store.create_job(WS_A, DOC, "pdf", queue_max=5))
    g2 = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    assert store.active_generations(WS_A) == {DOC: 1}               # g2 not citable while running
    assert store.may_publish(WS_A, DOC, g2.generation) and not store.may_publish(WS_A, DOC, g1.generation)
    assert not store.activate(WS_A, DOC, 3)                        # not assigned yet
    assert store.activate(WS_A, DOC, 2)
    assert not store.activate(WS_A, DOC, 1)                        # never go back
    assert store.active_generations(WS_A) == {DOC: 2}


def test_active_generations_are_per_workspace_copies(tmp_path):
    store = make(tmp_path)
    finish(store, store.create_job(WS_A, DOC, "pdf", queue_max=5))
    snapshot = store.active_generations(WS_A)
    snapshot[DOC] = 99
    assert store.active_generations(WS_A) == {DOC: 1}
    assert store.active_generations(WS_B) == {}
    with pytest.raises(ValueError):
        store.active_generations("../x")


def test_delete_stops_citation_fails_open_job_and_is_idempotent(tmp_path):
    store = make(tmp_path)
    finish(store, store.create_job(WS_A, DOC, "pdf", queue_max=5))
    running = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    store.mark_deleted(WS_A, DOC)
    store.mark_deleted(WS_A, DOC)
    assert store.active_generations(WS_A) == {}
    failed = store.get_job(WS_A, running.job_id)
    assert failed.state == "failed" and failed.error_code == "deleted"
    assert not store.may_publish(WS_A, DOC, running.generation) and not store.activate(WS_A, DOC, running.generation)
    assert CleanupTask(WS_A, DOC, None) in store.pending_cleanups()
    again = store.create_job(WS_A, DOC, "pdf", queue_max=5)      # re-upload after delete
    assert again.generation == 3 and store.may_publish(WS_A, DOC, 3)


def test_cleanup_done_only_for_the_generation_it_was_issued_for(tmp_path):
    store = make(tmp_path)
    finish(store, store.create_job(WS_A, DOC, "pdf", queue_max=5))
    task = store.pending_cleanups()[0]
    assert task == CleanupTask(WS_A, DOC, 1)
    finish(store, store.create_job(WS_A, DOC, "pdf", queue_max=5))   # newer activation meanwhile
    assert not store.cleanup_done(task)
    newest = store.pending_cleanups()[0]
    assert newest == CleanupTask(WS_A, DOC, 2) and store.cleanup_done(newest)
    assert store.pending_cleanups() == []


def test_registry_file_names_are_hashed_and_case_safe(tmp_path):
    store = make(tmp_path)
    store.create_job("WorkspaceA", DOC, "pdf", queue_max=5)
    store.create_job("workspacea", DOC, "pdf", queue_max=5)
    names = sorted(p.name for p in store.registry_dir.iterdir())
    assert len(names) == 2 and all(len(n) == len("0" * 64 + ".json") for n in names)
    assert all("orkspace" not in n for n in names)


def test_atomic_write_keeps_the_old_file_when_replace_fails(tmp_path, monkeypatch):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    before = store._job_path(job.job_id).read_bytes()

    def broken_replace(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(store_module.os, "replace", broken_replace)
    with pytest.raises(OSError):
        store.fail(WS_A, job.job_id, "internal")
    monkeypatch.undo()
    assert store._job_path(job.job_id).read_bytes() == before
    assert not [p for p in (tmp_path / "ingest").rglob("*.tmp")]


def test_a_corrupt_registry_is_reported_and_never_overwritten(tmp_path):
    store = make(tmp_path)
    store.create_job(WS_A, DOC, "pdf", queue_max=5)
    path = store._registry_path(WS_A)
    path.write_text("{not json", encoding="utf-8")
    with pytest.raises(StoreCorrupt):
        store.create_job(WS_A, "d2", "pdf", queue_max=5)
    assert path.read_text(encoding="utf-8") == "{not json"


def test_registry_of_another_workspace_is_rejected(tmp_path):
    store = make(tmp_path)
    store.create_job(WS_A, DOC, "pdf", queue_max=5)
    store._registry_path(WS_A).replace(store._registry_path(WS_B))
    with pytest.raises(StoreCorrupt):
        store.active_generations(WS_B)


def test_concurrent_submissions_for_one_document_create_one_job(tmp_path):
    store = make(tmp_path)
    results, barrier = [], threading.Barrier(8)

    def submit():
        barrier.wait()
        try:
            results.append(store.create_job(WS_A, DOC, "pdf", queue_max=50).generation)
        except JobConflict:
            results.append("conflict")

    threads = [threading.Thread(target=submit) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results, key=str) == [1] + ["conflict"] * 7


def test_recover_requeues_intact_jobs_and_interrupts_the_rest(tmp_path):
    store = make(tmp_path)
    intact = store.create_job(WS_A, "d1", "pdf", queue_max=9)
    spool(store, intact)
    processing = store.create_job(WS_A, "d2", "pdf", queue_max=9)
    spool(store, processing)
    store.start_processing(WS_A, processing.job_id)
    unfetched = store.create_job(WS_A, "d3", "pdf", queue_max=9)
    tampered = store.create_job(WS_A, "d4", "pdf", queue_max=9)
    spool(store, tampered)
    store.spool_path(tampered.job_id).write_bytes(b"%PDF-changed")

    report = make(tmp_path).recover(retention_seconds=7 * DAY)
    assert sorted(report.requeued) == sorted([(WS_A, intact.job_id), (WS_A, processing.job_id)])
    assert sorted(report.interrupted) == sorted([(WS_A, unfetched.job_id), (WS_A, tampered.job_id)])
    assert store.get_job(WS_A, processing.job_id).state == "queued"
    assert store.get_job(WS_A, unfetched.job_id).error_code == "interrupted"
    assert not store.spool_path(tampered.job_id).exists()
    assert store.spool_path(intact.job_id).exists()
    with pytest.raises(JobConflict):                 # requeued jobs are still the open job
        store.create_job(WS_A, "d1", "pdf", queue_max=9)
    assert store.create_job(WS_A, "d3", "pdf", queue_max=9).generation == 2


def test_recover_repairs_a_registry_write_lost_in_a_crash(tmp_path):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    spool(store, job)
    store._registry_path(WS_A).unlink()               # crash between job write and registry write
    report = make(tmp_path).recover(retention_seconds=7 * DAY)
    assert report.requeued == [(WS_A, job.job_id)]
    with pytest.raises(JobConflict):
        store.create_job(WS_A, DOC, "pdf", queue_max=5)
    store.fail(WS_A, job.job_id, "internal")
    assert store.create_job(WS_A, DOC, "pdf", queue_max=5).generation == 2   # generation 1 is never reused


def test_recover_removes_only_its_own_leftovers(tmp_path):
    clock = Clock()
    store = make(tmp_path, clock)
    old = finish(store, store.create_job(WS_A, "d1", "pdf", queue_max=9))
    store.spool_path(old.job_id).write_bytes(b"leftover")                        # finished job's spool
    (store.jobs_dir / f".{old.job_id}.json.abc.tmp").write_bytes(b"x")          # interrupted write
    (store.spool_dir / f".{uuid.uuid4()}.bin.abc.part").write_bytes(b"x")      # interrupted fetch
    (store.spool_dir / f"{uuid.uuid4()}.bin").write_bytes(b"orphan")            # no job at all
    outside = tmp_path / "outside.tmp"
    outside.write_bytes(b"keep")
    clock.now += 3 * DAY
    recent = finish(store, store.create_job(WS_A, "d2", "pdf", queue_max=9))
    clock.now += 5 * DAY                                                         # old: 8 days, recent: 5 days

    report = store.recover(retention_seconds=7 * DAY)
    assert report.removed_temp_files == 2 and report.removed_spool_files == 3 and report.expired_jobs == 1
    assert store.get_job(WS_A, old.job_id) is None and store.get_job(WS_A, recent.job_id) is not None
    assert outside.read_bytes() == b"keep"
    assert all_files(store.spool_dir) == []
    assert store.active_generations(WS_A) == {"d1": 1, "d2": 1}


def test_recover_reports_and_keeps_corrupt_job_files(tmp_path):
    store = make(tmp_path)
    job = store.create_job(WS_A, DOC, "pdf", queue_max=5)
    spool(store, job)
    path = store._job_path(job.job_id)
    path.write_text(json.dumps({"job_id": job.job_id, "state": "weird"}), encoding="utf-8")
    report = store.recover(retention_seconds=7 * DAY)
    assert path.name in report.corrupt_files and path.exists()
    assert store.spool_path(job.job_id).exists()      # kept for review together with its record


def test_store_writes_only_inside_its_root(tmp_path):
    store = make(tmp_path)
    finish(store, store.create_job(WS_A, DOC, "pdf", queue_max=5))
    store.mark_deleted(WS_A, DOC)
    store.recover(retention_seconds=7 * DAY)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["ingest"]
    assert {p.parts[0] for p in (tmp_path / "ingest").rglob("*") if p.is_file()
            for p in [p.relative_to(tmp_path / "ingest")]} <= {"jobs", "registry"}
    assert not os.listdir(store.spool_dir)
