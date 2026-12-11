"""Precise media citations: a video citation seeks to where the cited sentence is said, not to the first
second of its (about one minute long) chunk.

New ingests store a caption timeline per chunk (ingest_v1.SEGMENT_TIMES) and use exact caption starts;
chunks indexed before that estimate the time from the match's position in the chunk text. Synthetic:
real app, in-memory Qdrant, fake embedder/model, fake transcript (no network).
"""
from types import SimpleNamespace

import app.api.ingest_v1 as ingest_v1
from app.api.canonical_query import ESTIMATE_LEAD_SECONDS, SEEK_WINDOW_SECONDS, _citing_sentences, _seek_time
from app.processors.youtube_processor import YouTubeSegment
from app.services.vector_store import ChunkPayload
from tests._p8_support import A, FakeChat, answer_json, auth, p8_app, query_body
from tests.test_ingest_v1 import points
from tests.test_youtube_ingest_v1 import make_env, submit_yt  # noqa: F401 - fixture

THRASHING = answer_json("Thrashing happens when page faults dominate [C1].", ["C1"])


def chunk(text, metadata):
    return SimpleNamespace(text=text, metadata=metadata)


def test_new_ingest_stores_the_caption_timeline_of_each_chunk(tmp_path, make_env):
    make_env()
    with p8_app(tmp_path, FakeChat(THRASHING)) as (client, _, vectors, collection):
        assert submit_yt(client).status_code == 200
        [stored] = points(vectors, collection)
        times = stored.metadata[ingest_v1.SEGMENT_TIMES]
        assert [t for _, t in times] == [0.0, 4.0, 300.0, 306.0]
        for offset, _ in times[1:]:                        # each offset is where that caption's text starts
            assert stored.text[offset - 1] == " "
        assert stored.text[times[2][0]:].startswith("Zebra fact")


def test_youtube_citation_seeks_to_the_cited_caption(tmp_path, make_env):
    make_env()
    with p8_app(tmp_path, FakeChat(THRASHING)) as (client, _, _, _):
        assert submit_yt(client).status_code == 200
        [a] = client.post("/api/v1/query", json=query_body("What is thrashing?"), headers=auth(A)).json()["source_attributions"]
        assert (a["start_timestamp"], a["end_timestamp"]) == (300.0, 310.0)


def test_citation_without_a_clear_match_keeps_the_chunk_start(tmp_path, make_env):
    make_env()
    unrelated = answer_json("Kernels schedule processes fairly [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(unrelated)) as (client, _, _, _):
        assert submit_yt(client).status_code == 200
        body = client.post("/api/v1/query", json=query_body(), headers=auth(A)).json()
        for a in body["source_attributions"]:               # (withheld if unsupported; never moved)
            assert a["start_timestamp"] == 0.0


def test_chunk_indexed_before_the_timeline_gets_an_estimated_time(tmp_path):
    text = ("Welcome everyone, today we start with a short history of computing machines and their makers. "
            "Then we look at memory hierarchies, caches and registers in some detail for a while. "
            "Finally deadlock appears when processes wait on each other in a circular chain forever.")
    old = ChunkPayload("vid:0", "vid", text, [1.0, 0.0],
                       {"index": 0, "source_type": "video", "title": "vid.mp4",
                        "start_seconds": 100.0, "end_seconds": 160.0}, A)
    model = answer_json("Deadlock appears when processes wait on each other in a circular chain [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(model)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [old])
        [a] = client.post("/api/v1/query", json=query_body("What is deadlock?"), headers=auth(A)).json()["source_attributions"]
    position = text.index("Finally") / len(text)
    expected = 100.0 + 60.0 * position - ESTIMATE_LEAD_SECONDS
    assert a["end_timestamp"] == 160.0
    assert 130.0 < a["start_timestamp"] <= 160.0
    assert abs(a["start_timestamp"] - expected) <= 8.0


def test_long_sparse_chunk_without_a_timeline_keeps_its_start():
    # 19 short captions over 8 minutes (lecturer writing on the board): position in the text says little
    text = "intro words here " * 5 + "deadlock appears when processes wait on each other in a circular chain"
    md = {"start_seconds": 2812.0, "end_seconds": 3302.0}
    assert _seek_time(chunk(text, md), ["Deadlock appears when processes wait in a circular chain [1]."],
                      2812.0, 3302.0) == 2812.0


def test_each_citation_uses_its_own_sentence():
    answer = "Paging splits memory into frames [1]. Thrashing happens when page faults dominate [2]."
    citing = _citing_sentences(answer)
    assert citing[1] == ["Paging splits memory into frames [1]."]
    assert citing[2] == ["Thrashing happens when page faults dominate [2]."]


def test_marker_groups_after_the_full_stop_belong_to_the_right_sentences():
    # seen live: llama3 lists citations without placing them; LLMGenerator appends " [1] [2]" at the end
    appended = "Edges make up a loop. A long line is one long edge. [1] [2]"
    citing = _citing_sentences(appended)
    assert citing[1] == citing[2] == ["Edges make up a loop.", "A long line is one long edge."]
    placed = "Paging uses frames. [1] Thrashing hurts. [2] Unrelated closing remark."
    citing = _citing_sentences(placed)
    assert citing == {1: ["Paging uses frames."], 2: ["Thrashing hurts."]}
    mixed = "Paging uses frames [1]. Thrashing hurts. [2]"
    assert _citing_sentences(mixed) == {1: ["Paging uses frames [1]."], 2: ["Thrashing hurts."]}


def test_seek_time_never_leaves_the_chunk_and_ignores_bad_timelines():
    text = "alpha beta gamma delta " * 10 + "zebra thrashing faults dominate memory pages"
    md = {"segment_times": [[0, 10.0], [len(text) - 45, 999.0], ["x", 12.0], [5000, 13.0]]}
    t = _seek_time(chunk(text, md), ["Thrashing faults dominate memory pages [1]."], 10.0, 70.0)
    assert 10.0 <= t <= 70.0                               # 999.0 is outside the chunk: ignored
    assert _seek_time(chunk(text, md), [], 10.0, 70.0) == 10.0
    assert _seek_time(chunk(text, md), ["Thrashing faults [1]."], 10.0, None) == 10.0


def test_timeline_is_capped_to_fit_chunk_metadata():
    covered = [(i * 10, i * 10 + 9, float(i), float(i) + 1) for i in range(200)]
    times = ingest_v1.segment_times(covered, 0)
    assert len(times) == ingest_v1.MAX_SEGMENT_TIMES and times[0] == [0, 0.0]
    assert times == sorted(times)


def test_whisper_style_segments_get_exact_times_too():
    segs = [YouTubeSegment(float(i * 7), 7.0, f"Sentence number {i} talks about topic{i} carefully.")
            for i in range(12)]
    settings = SimpleNamespace(embedding_context_tokens=512, chunk_max_chars=1200, max_chunk_text_length=8000)
    chunks = ingest_v1.youtube_chunks(segs, settings, "lecture.mp4", ingest_v1.VIDEO_CONCEPT_TYPE)
    part, start, end, spans = max(chunks, key=lambda c: len(c[3]))
    assert len(spans) >= 3
    last = spans[-1][2]                                    # the chunk's last caption, well after its start
    n = int(last // 7)
    md = ingest_v1._source_for(part, {"start_seconds": start, "end_seconds": end, ingest_v1._SEGMENT_SPANS: spans})
    t = _seek_time(chunk(part.text, md), [f"Sentence number {n} talks about topic{n} carefully [1]."], start, end)
    assert start < last - SEEK_WINDOW_SECONDS <= t <= last         # at most one short lead-in early
