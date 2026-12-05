"""Audit fix (2026-10-29): OOP_10122018.pdf failed ingestion (embed_failed) because one code-heavy chunk
(page 17, 475 bytes of C++) exceeded all-minilm's real context in Ollama ("the input length exceeds the
context length"). Such a chunk is now split (same page, same prefix) until it fits; other chunks are unchanged.
"""
import pytest

import app.api.ingest_v1 as ingest_v1
from tests._p8_support import A, FakeChat, answer_json, auth, p8_app, query_body
from tests.test_ingest_v1 import Source, ingest_settings, make_pdf, points, submit

CITED = answer_json("Answer [C1].", ["C1"])
MESSAGE = "Embedding input exceeds the model context. Use a model with a larger context."


class ContextLimitedEmbed:
    def __init__(self, limit):
        self.limit, self.calls = limit, []

    async def __call__(self, texts, settings):
        self.calls.append(len(texts))
        if any(len(t) > self.limit for t in texts):
            raise ValueError(MESSAGE)
        return [[1.0, 0.0] for _ in texts]


@pytest.fixture
def env(tmp_path, monkeypatch):
    s = ingest_settings(tmp_path)
    monkeypatch.setattr("tests._p8_support.settings_for", lambda *a, **k: s)
    source = Source()
    with p8_app(tmp_path, FakeChat(CITED)) as (client, app, vectors, collection):
        app.state.ingest_transport = source.transport()
        yield client, app, vectors, collection, source, monkeypatch


LONG = " ".join(f"cout<<a&&b<<endl{i};" for i in range(12))       # one long code line


def test_oversized_chunk_is_split_and_keeps_its_page(env):
    client, app, vectors, collection, source, monkeypatch = env
    fake = ContextLimitedEmbed(limit=120)
    monkeypatch.setattr(ingest_v1, "embed", fake)
    source.files["doc.pdf"] = make_pdf(["Short intro", LONG])
    r = submit(client, source, "doc.pdf")
    assert r.status_code == 200, r.text
    stored = points(vectors, collection)
    assert len(stored) == r.json()["chunks_indexed"] >= 3
    page2 = [c for c in stored if c.metadata["page_number"] == 2]
    assert len(page2) >= 2 and all(c.metadata["split_block"] for c in page2)
    assert "".join(c.text for c in sorted(page2, key=lambda c: c.metadata["start_char"])).split() == LONG.split()
    assert sorted(c.chunk_id for c in stored) == sorted(f"{c.document_id}:g1:{i}" for i, c in enumerate(stored))
    assert client.post("/api/v1/query", json=query_body("cout"), headers=auth(A)).json()["source_attributions"]


def test_other_embedding_errors_still_fail_the_job(env):
    client, app, vectors, collection, source, monkeypatch = env

    async def broken(texts, settings):
        raise ValueError("Embedding dimensions do not match VECTOR_SIZE")
    monkeypatch.setattr(ingest_v1, "embed", broken)
    source.files["doc.pdf"] = make_pdf(["Zebra fact"])
    assert submit(client, source, "doc.pdf").status_code == 502
    assert points(vectors, collection) == []


def test_a_chunk_that_never_fits_fails_cleanly(env):
    client, app, vectors, collection, source, monkeypatch = env
    monkeypatch.setattr(ingest_v1, "embed", ContextLimitedEmbed(limit=5))
    source.files["doc.pdf"] = make_pdf([LONG])
    r = submit(client, source, "doc.pdf")
    assert r.status_code == 502 and points(vectors, collection) == []
    assert app.state.ingest_store.active_generations(A) == {}
