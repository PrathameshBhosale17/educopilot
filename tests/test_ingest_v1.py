"""P9c-min: synchronous PDF ingestion for Team 4C, end to end through the query route.

upload (capability URL) -> POST /v1/ingest -> fetch -> per-page extraction -> chunk -> embed
-> index generation -> activate -> POST /api/v1/query -> citation with the real page number.

Synthetic: real app, real pypdf, in-memory Qdrant, FakeRedis; the HTTP source is an
httpx.MockTransport, the embedder and the answer model are fakes. No network, no model.
"""
import logging
import uuid

import httpx
import pytest

import app.api.ingest_v1 as ingest_v1
from app.core.config import Settings
from app.services.ingest_store import IngestStore
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from app.services.vector_store import VectorStoreUnavailable
from tests._p8_support import A, B, FakeChat, answer_json, auth, p8_app, query_body, settings_for

ORIGIN = "http://127.0.0.1:3000"
CAPABILITY = "capability=SECRET-CAPABILITY-TOKEN"
DOC = "65f0c0ffee0000000000abcd"            # 4C sends its Mongo ObjectId hex
CITED = answer_json("Answer [C1].", ["C1"])


# ----------------------------------------------------------------- fixtures
def make_pdf(pages):
    """A minimal valid PDF with one text line per page (Helvetica, standard encoding)."""
    objects = ["<< /Type /Catalog /Pages 2 0 R >>", None,
               "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    kids = []
    for text in pages:
        content = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET" if text else ""
        objects.append(f"<< /Length {len(content)} >>\nstream\n{content}\nendstream")
        content_ref = len(objects)
        objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                       f"/Resources << /Font << /F1 3 0 R >> >> /Contents {content_ref} 0 R >>")
        kids.append(f"{len(objects)} 0 R")
    objects[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>"
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


class Source:
    """The 4C local-storage capability endpoint, served by an httpx.MockTransport."""

    def __init__(self):
        self.files, self.status, self.requests = {}, {}, []

    def url(self, name):
        return f"{ORIGIN}/api/local-storage/{A}/{name}?{CAPABILITY}"

    def transport(self):
        def handler(request):
            self.requests.append(request)
            name = request.url.path.rsplit("/", 1)[-1]
            if self.status.get(name, 200) != 200 or name not in self.files:
                return httpx.Response(self.status.get(name, 404))
            return httpx.Response(200, content=self.files[name], headers={"content-type": "application/pdf"})
        return httpx.MockTransport(handler)


class FakeEmbed:
    def __init__(self):
        self.calls, self.fail = 0, False

    async def __call__(self, texts, settings):
        self.calls += 1
        if self.fail:
            raise httpx.ConnectError("embedding service down")
        return [[1.0, 0.0] for _ in texts]


def ingest_settings(tmp_path):
    base = settings_for(tmp_path)
    return Settings(**{**base.model_dump(), "ingest_allowed_origins": ORIGIN,
                       "ingest_data_dir": str(tmp_path / "ingest")}, _env_file=None)


@pytest.fixture
def env(tmp_path, monkeypatch):
    s = ingest_settings(tmp_path)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    fake = FakeEmbed()
    monkeypatch.setattr(ingest_v1, "embed", fake)
    source = Source()
    chat = FakeChat(CITED)
    with p8_app(tmp_path, chat) as (client, app, vectors, collection):
        app.state.ingest_transport = source.transport()
        yield client, app, vectors, collection, source, fake, chat


def ingest_auth(workspace=A, **kw):
    return auth(workspace, aud="team4a-ingestion", scope="ingest", **kw)


def submit(client, source, name, document_id=DOC, file_type="pdf", workspace=A, **extra):
    return client.post("/v1/ingest", json={"document_id": document_id, "file_type": file_type,
                                           "file_url": source.url(name), **extra},
                       headers=ingest_auth(workspace))


def points(vectors, collection, workspace=A):
    from app.services.vector_store import RetrievalScope
    return vectors.tenant_corpus(collection, RetrievalScope(workspace), 10_000)


def store_of(app) -> IngestStore:
    return app.state.ingest_store


# ----------------------------------------------------------------- the vertical slice
def test_pdf_ingest_then_query_cites_the_real_page(env):
    client, app, vectors, collection, source, fake, chat = env
    source.files["report.pdf"] = make_pdf(["Cover page title", "", "Zebras sleep standing up on page three"])
    r = submit(client, source, "report.pdf")
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"job_id", "document_id", "generation", "state", "error", "chunks_indexed"}
    assert body["document_id"] == DOC and body["generation"] == 1 and body["state"] == "ready"
    assert body["error"] is None and body["chunks_indexed"] == 2 and uuid.UUID(body["job_id"]).version == 4
    stored = points(vectors, collection)
    assert sorted((p.metadata["page_number"], p.text) for p in stored) == [
        (1, "Cover page title"), (3, "Zebras sleep standing up on page three")]
    assert all(p.metadata["generation"] == 1 and p.metadata["source_type"] == "pdf" for p in stored)
    assert store_of(app).active_generations(A) == {DOC: 1}

    q = client.post("/api/v1/query", json=query_body("Zebras sleep standing"), headers=auth(A))
    assert q.status_code == 200, q.text
    [citation] = q.json()["source_attributions"]
    assert citation["document_id"] == DOC and citation["page_number"] == 3
    assert citation["chunk_id"] == f"{DOC}:g1:1"

    status = client.get(f"/v1/ingest/jobs/{body['job_id']}", headers=ingest_auth(A))
    assert status.status_code == 200 and status.json() == body


def test_reingest_replaces_the_previous_generation(env):
    client, app, vectors, collection, source, _, _ = env
    source.files["v1.pdf"] = make_pdf(["Zebra old fact"])
    source.files["v2.pdf"] = make_pdf(["Intro", "Zebra new fact"])
    assert submit(client, source, "v1.pdf").json()["generation"] == 1
    r = submit(client, source, "v2.pdf")
    assert r.status_code == 200 and r.json()["generation"] == 2
    stored = points(vectors, collection)
    assert {p.metadata["generation"] for p in stored} == {2}            # old generation cleaned up
    assert store_of(app).active_generations(A) == {DOC: 2}
    [citation] = client.post("/api/v1/query", json=query_body("Zebra fact"),
                             headers=auth(A)).json()["source_attributions"]
    assert citation["page_number"] == 2


def test_failed_reingest_keeps_the_previous_generation_citable(env):
    client, app, vectors, collection, source, fake, _ = env
    source.files["v1.pdf"] = make_pdf(["Zebra original fact"])
    source.files["v2.pdf"] = make_pdf(["Zebra replacement fact"])
    assert submit(client, source, "v1.pdf").status_code == 200
    fake.fail = True
    r = submit(client, source, "v2.pdf")
    assert r.status_code == 502 and r.json()["error"]["code"] == "upstream_unavailable"
    assert store_of(app).active_generations(A) == {DOC: 1}
    jobs = [j for j in store_of(app)._all_jobs() if j.generation == 2]
    assert jobs[0].state == "failed" and jobs[0].error_code == "embed_failed"
    q = client.post("/api/v1/query", json=query_body("Zebra fact"), headers=auth(A)).json()
    assert [c["chunk_id"] for c in q["source_attributions"]] == [f"{DOC}:g1:0"]
    fake.fail = False
    assert submit(client, source, "v2.pdf").json()["generation"] == 3      # retry is not blocked


def test_index_failure_before_activation_never_publishes_partial_chunks(env, monkeypatch):
    client, app, vectors, collection, source, _, chat = env
    source.files["v1.pdf"] = make_pdf(["Zebra stable fact"])
    assert submit(client, source, "v1.pdf").status_code == 200
    real = vectors.upsert_tenant_batch

    def partial(collection_name, workspace_id, chunks):
        real(collection_name, workspace_id, chunks)      # chunks land, then the store "fails"
        raise VectorStoreUnavailable("qdrant went away")
    monkeypatch.setattr(vectors, "upsert_tenant_batch", partial)
    source.files["v2.pdf"] = make_pdf(["Zebra half written fact"])
    r = submit(client, source, "v2.pdf")
    assert r.status_code == 503
    assert store_of(app).active_generations(A) == {DOC: 1}
    q = client.post("/api/v1/query", json=query_body("Zebra fact"), headers=auth(A))
    assert "half written" not in q.text and q.json()["source_attributions"][0]["chunk_id"] == f"{DOC}:g1:0"


# ----------------------------------------------------------------- source and type failures
@pytest.mark.parametrize("status", [404, 403, 500, 302])
def test_fetch_failure_fails_the_job_and_can_be_retried(env, status):
    client, app, vectors, collection, source, _, _ = env
    source.files["doc.pdf"] = make_pdf(["Zebra text"])
    source.status["doc.pdf"] = status
    r = submit(client, source, "doc.pdf")
    assert r.status_code == 502 and points(vectors, collection) == []
    [job] = store_of(app)._all_jobs()
    assert (job.state, job.error_code) == ("failed", "fetch_failed")
    source.status["doc.pdf"] = 200
    assert submit(client, source, "doc.pdf").status_code == 200


def test_origin_not_allowed_is_refused_before_any_request(env):
    client, app, _, _, source, _, _ = env
    r = client.post("/v1/ingest", json={"document_id": DOC, "file_type": "pdf",
                                        "file_url": "http://127.0.0.1:9999/x.pdf?" + CAPABILITY},
                    headers=ingest_auth(A))
    assert r.status_code == 422 and source.requests == []
    assert app.state.ingest_store is None or app.state.ingest_store._all_jobs() == []


def test_youtube_is_refused_while_disabled(env):
    client, _, _, _, source, _, _ = env
    r = submit(client, source, "clip", file_type="youtube")
    assert r.status_code == 422 and r.json()["error"]["code"] == "unsupported_type" and source.requests == []


# ----------------------------------------------------------------- MP4 (local speech transcription)
MP4_BYTES = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64       # an MP4 header; the transcriber is faked


class FakeTranscriber:
    def __init__(self, segments=None, error=None):
        self.segments, self.error, self.paths, self.translate = segments, error, [], []

    def transcribe(self, path, translate_non_english=False):
        from app.services.video_transcriber import SpeechSegment
        self.paths.append(path)
        self.translate.append(translate_non_english)
        assert path.read_bytes() == MP4_BYTES                         # transcribes the fetched file itself
        if self.error is not None:
            raise self.error
        return [SpeechSegment(*seg) for seg in self.segments], 60.0


def test_mp4_ingest_then_query_cites_the_spoken_time(env):
    client, app, vectors, collection, source, _, chat = env
    source.files["lecture.mp4"] = MP4_BYTES
    app.state.video_transcriber = FakeTranscriber([
        (0.0, 4.0, "Welcome to lecture four on normalization."),
        (31.0, 36.9, "The database administrator is Professor Ilsa Varden."),
    ])
    r = submit(client, source, "lecture.mp4", file_type="mp4", title="kestrel_lecture.mp4")
    assert r.status_code == 200, r.text
    assert r.json()["state"] == "ready" and r.json()["chunks_indexed"] >= 1
    stored = points(vectors, collection)
    assert stored and all(p.metadata["source_type"] == "video" for p in stored)
    assert all("_segment_spans" not in p.metadata and "page_number" not in p.metadata for p in stored)
    assert min(p.metadata["start_seconds"] for p in stored) == 0.0
    assert max(p.metadata["end_seconds"] for p in stored) == 36.9
    assert all(p.metadata["title"] == "kestrel_lecture.mp4" for p in stored)
    assert list((store_of(app).spool_dir).iterdir()) == []              # spool removed
    assert app.state.video_transcriber.translate == [True]              # non-English speech comes out in English

    q = client.post("/api/v1/query", json=query_body("Who is the database administrator?"), headers=auth(A))
    assert q.status_code == 200, q.text
    [citation] = q.json()["source_attributions"]
    assert citation["document_title"] == "kestrel_lecture.mp4" and citation["page_number"] is None
    # 2026-12-11: the citation starts where the question's subject ("database administrator") is said
    assert citation["start_timestamp"] == 31.0 and citation["end_timestamp"] == 36.9


def test_mp4_chunks_keep_each_segment_time_range(env, monkeypatch):
    client, app, vectors, collection, source, _, _ = env
    monkeypatch.setattr(app.state.settings, "chunk_max_chars", 60)
    source.files["lecture.mp4"] = MP4_BYTES
    app.state.video_transcriber = FakeTranscriber([
        (7.4, 13.6, "The Kestrel Library stores every loan in one table."),
        (44.1, 50.1, "Second normal form means no partial dependency."),
    ])
    assert submit(client, source, "lecture.mp4", file_type="mp4").json()["chunks_indexed"] == 2
    collection = ingest_v1.tenant_embedding_collection(app.state.settings)
    ranges = sorted((p.metadata["start_seconds"], p.metadata["end_seconds"]) for p in points(vectors, collection))
    assert ranges == [(7.4, 13.6), (44.1, 50.1)]


@pytest.mark.parametrize("error, status, job_code", [
    (ValueError("No speech was detected in the video."), 422, "no_text"),
    (ValueError("This video has no audio track to transcribe."), 422, "no_text"),
    (ValueError("Video duration must be known and at most 3600 seconds."), 413, "too_long"),
    (ValueError("The video could not be opened or has an unsupported format."), 422, "extract_failed"),
    (RuntimeError("Video transcription failed."), 503, "internal"),
])
def test_mp4_transcription_failures_fail_the_job_cleanly(env, error, status, job_code):
    client, app, vectors, collection, source, _, _ = env
    source.files["clip.mp4"] = MP4_BYTES
    app.state.video_transcriber = FakeTranscriber(error=error)
    r = submit(client, source, "clip.mp4", file_type="mp4")
    assert r.status_code == status, r.text
    [job] = store_of(app)._all_jobs()
    assert job.error_code == job_code and points(vectors, collection) == []
    assert list((store_of(app).spool_dir).iterdir()) == []


def test_a_file_that_is_not_an_mp4_is_refused_before_transcription(env):
    client, app, vectors, collection, source, _, _ = env
    source.files["fake.mp4"] = b"%PDF-1.4 not a video"
    app.state.video_transcriber = transcriber = FakeTranscriber([(0.0, 1.0, "never")])
    r = submit(client, source, "fake.mp4", file_type="mp4")
    assert r.status_code == 422 and r.json()["error"]["code"] == "unsupported_type"
    assert transcriber.paths == [] and points(vectors, collection) == []


@pytest.mark.parametrize("content, status, job_code", [
    (b"not a pdf at all", 422, "unsupported_type"),
    (b"%PDF-1.4 truncated garbage", 422, "extract_failed"),
    (None, 422, "no_text"),
])
def test_bad_pdf_content_fails_cleanly(env, content, status, job_code):
    client, app, vectors, collection, source, _, _ = env
    source.files["bad.pdf"] = content if content is not None else make_pdf(["", ""])
    r = submit(client, source, "bad.pdf")
    assert r.status_code == status, r.text
    [job] = store_of(app)._all_jobs()
    assert job.error_code == job_code and points(vectors, collection) == []
    assert list((store_of(app).spool_dir).iterdir()) == []              # spool removed


def test_open_job_for_the_same_document_conflicts(env):
    client, app, _, _, source, _, _ = env
    source.files["doc.pdf"] = make_pdf(["Zebra"])
    assert submit(client, source, "doc.pdf").status_code == 200        # opens the store
    store_of(app).create_job(A, "busyDoc", "pdf", queue_max=20)
    assert submit(client, source, "doc.pdf", document_id="busyDoc").status_code == 409


# ----------------------------------------------------------------- auth, isolation, contract
def test_ingest_requires_the_ingestion_audience(env):
    client, _, _, _, source, _, _ = env
    source.files["doc.pdf"] = make_pdf(["Zebra"])
    body = {"document_id": DOC, "file_type": "pdf", "file_url": source.url("doc.pdf")}
    assert client.post("/v1/ingest", json=body).status_code == 401
    assert client.post("/v1/ingest", json=body, headers=auth(A)).status_code in (401, 403)   # query token
    assert source.requests == []


def test_job_status_is_workspace_scoped(env):
    client, _, vectors, collection, source, _, _ = env
    source.files["doc.pdf"] = make_pdf(["Zebra private to A"])
    job_id = submit(client, source, "doc.pdf").json()["job_id"]
    assert client.get(f"/v1/ingest/jobs/{job_id}", headers=ingest_auth(B)).status_code == 404
    assert client.get(f"/v1/ingest/jobs/{uuid.uuid4()}", headers=ingest_auth(A)).status_code == 404
    assert client.get("/v1/ingest/jobs/not-a-job", headers=ingest_auth(A)).status_code == 404
    assert points(vectors, collection, B) == []
    q = client.post("/api/v1/query", json=query_body("Zebra private"), headers=auth(B)).json()
    assert q["answer"] == INSUFFICIENT_CONTEXT and q["source_attributions"] == []


def test_same_document_id_in_two_workspaces_is_independent(env):
    client, app, vectors, collection, source, _, _ = env
    source.files["a.pdf"] = make_pdf(["Zebra in A"])
    source.files["b.pdf"] = make_pdf(["Other", "Zebra in B"])
    assert submit(client, source, "a.pdf", workspace=A).status_code == 200
    assert submit(client, source, "b.pdf", workspace=B).status_code == 200
    assert {p.text for p in points(vectors, collection, A)} == {"Zebra in A"}
    [cb] = client.post("/api/v1/query", json=query_body("Zebra"), headers=auth(B)).json()["source_attributions"]
    assert cb["page_number"] == 2


@pytest.mark.parametrize("extra", [{"workspace_id": A}, {"generation": 5}, {"unknown": 1}])
def test_body_is_exactly_the_4c_contract(env, extra):
    client, _, _, _, source, _, _ = env
    source.files["doc.pdf"] = make_pdf(["Zebra"])
    assert submit(client, source, "doc.pdf", **extra).status_code == 422
    assert source.requests == []


def test_capability_url_never_leaks(env, caplog):
    client, app, _, _, source, fake, _ = env
    source.files["doc.pdf"] = make_pdf(["Zebra"])
    fake.fail = True
    with caplog.at_level(logging.DEBUG):
        r = submit(client, source, "doc.pdf")
    assert r.status_code == 502
    assert "SECRET-CAPABILITY-TOKEN" not in caplog.text and "SECRET-CAPABILITY-TOKEN" not in r.text
    stored = "".join(p.read_text(encoding="utf-8") for p in store_of(app).jobs_dir.glob("*.json"))
    assert "SECRET-CAPABILITY-TOKEN" not in stored and "local-storage" not in stored


# ----------------------------------------------------------------- restart recovery
def test_restart_fails_interrupted_jobs_so_the_document_can_be_resubmitted(tmp_path, monkeypatch):
    s = ingest_settings(tmp_path)
    # A previous process died mid-job: spooled and processing, never finished.
    old = IngestStore(tmp_path / "ingest")
    job = old.create_job(A, DOC, "pdf", queue_max=20)
    spool = old.spool_path(job.job_id)
    data = make_pdf(["Zebra"])
    spool.write_bytes(data)
    import hashlib
    old.mark_spooled(A, job.job_id, hashlib.sha256(data).hexdigest(), len(data))
    old.start_processing(A, job.job_id)

    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    monkeypatch.setattr(ingest_v1, "embed", FakeEmbed())
    source = Source()
    source.files["doc.pdf"] = data
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        app.state.ingest_transport = source.transport()
        r = submit(client, source, "doc.pdf")
        assert r.status_code == 200 and r.json()["generation"] == 2
        stale = app.state.ingest_store.get_job(A, job.job_id)
        assert (stale.state, stale.error_code) == ("failed", "interrupted")
        assert not spool.exists()


def test_app_start_creates_no_ingest_folders(tmp_path, monkeypatch):
    s = ingest_settings(tmp_path)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, _, _):
        assert client.get(f"/v1/ingest/jobs/{uuid.uuid4()}", headers=ingest_auth(A)).status_code == 404
        assert app.state.ingest_store is None
    assert not (tmp_path / "ingest").exists()
