"""T4AB-02: questions with no searchable subject ("What is this document about?") were answered from a single
chunk, often from the wrong source, or declined.

1. When the keyword channel finds nothing, the semantic ranking is normalized on its own (before: only its #1
   reached the 0.5 threshold).
2. Overview questions also get the opening chunks of every source in scope (best-ranked sources first).
Synthetic: real app, in-memory Qdrant, fake embedder/model.
"""
import json

from app.api.canonical_query import _is_overview
from app.services.hybrid_retriever import OVERVIEW_DOCUMENTS, _openings, keyword_ranked_fusion
from app.models.schemas import RetrievalResult
from app.services.vector_store import ChunkPayload
from tests._p8_support import A, FakeChat, answer_json, auth, p8_app, query_body


class RecordingChat(FakeChat):
    def __init__(self, raw):
        super().__init__(raw)
        self.messages = []

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        self.messages.append(messages)
        return await super().generate(query, history, messages=messages, timeout=timeout,
                                      response_format=response_format)


def evidence_texts(messages):
    last = messages[-1]["content"]
    payload = last[last.index("["):last.rindex("]") + 1]
    return [item["text"] for item in json.loads(payload)]


def chunk(doc, index, text, vector, source_type="pdf"):
    md = {"index": index, "source_type": source_type, "title": f"{doc}.{'pdf' if source_type == 'pdf' else 'mp4'}"}
    md.update({"page_number": index + 1} if source_type == "pdf" else {"start_seconds": index * 60.0,
                                                                       "end_seconds": index * 60.0 + 59})
    return ChunkPayload(f"{doc}:{index}", doc, text, vector, md, A)


def result(cid, doc="d", index=0, text="some English text here"):
    return RetrievalResult(cid, doc, text, 0.0, {"index": index})


def test_semantic_ranking_counts_alone_when_no_keyword_matches():
    semantic = [result(f"c{i}") for i in range(5)]
    fused = keyword_ranked_fusion(semantic, [])
    assert [c.chunk_id for c in fused] == [f"c{i}" for i in range(5)]
    assert all(c.score >= 0.5 for c in fused)                 # all five can be used, not only the first
    with_keywords = keyword_ranked_fusion(semantic, [semantic[2]])
    # with keyword hits, agreement is still required (only each channel's #1 reaches 0.5 alone, as before)
    assert [c.chunk_id for c in with_keywords if c.score >= 0.5] == ["c2", "c0"]


def test_overview_questions_are_recognised():
    for q in ["What is this document about?", "What's this video about", "Summarize this lecture",
              "What are the main topics of the video?", "What does this PDF cover?"]:
        assert _is_overview(q), q
    for q in ["What is deadlock?", "Summarize the key point.", "What is paging in this document?",
              "Can you say more about that?"]:
        assert not _is_overview(q), q


def test_openings_take_the_first_chunks_of_the_best_ranked_sources_first():
    searchable = [result(f"{d}:{i}", d, i) for d in ("a", "b", "c", "d", "e") for i in range(4)]
    ranked = [searchable[5], searchable[2]]                   # b ranks first, then a
    openings = _openings(searchable, ranked)
    assert [c.chunk_id for c in openings[:4]] == ["b:0", "b:1", "a:0", "a:1"]
    assert len({c.document_id for c in openings}) == OVERVIEW_DOCUMENTS


def test_overview_question_sees_how_every_source_begins(tmp_path):
    chat = RecordingChat(answer_json("It covers operating systems and a neural network [C1] [C2] [C3].",
                                     ["C1", "C2", "C3"]))
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [
            chunk("os", 0, "Operating Systems course: processes, memory and file systems.", [0.0, 1.0]),
            chunk("os", 1, "Unit 1 introduces the kernel and system calls.", [0.0, 1.0]),
            *[chunk("os", i, f"Detail section {i} about page tables.", [0.1, 0.9]) for i in range(2, 9)],
            chunk("nn", 0, "But what is a neural network? Deep learning chapter one.", [0.2, 0.8], "video"),
            chunk("nn", 5, "Neurons hold a number called the activation.", [1.0, 0.0], "video"),
        ])
        body = client.post("/api/v1/query", json=query_body("What is this document about?"),
                           headers=auth(A)).json()
        texts = evidence_texts(chat.messages[-1])
        assert texts[0].startswith(("Operating Systems course", "But what is a neural network"))
        assert any(t.startswith("Operating Systems course") for t in texts)
        assert any(t.startswith("But what is a neural network") for t in texts)
        assert body["source_attributions"], body


def test_ordinary_question_is_not_given_openings(tmp_path):
    chat = RecordingChat(answer_json("Neurons hold an activation [C1].", ["C1"]))
    with p8_app(tmp_path, chat) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [
            chunk("os", 0, "Operating Systems course: processes, memory and file systems.", [0.0, 1.0]),
            chunk("nn", 5, "Neurons hold a number called the activation.", [1.0, 0.0], "video"),
        ])
        client.post("/api/v1/query", json=query_body("What do neurons hold?"), headers=auth(A))
        texts = evidence_texts(chat.messages[-1])
        assert texts[0] == "Neurons hold a number called the activation."
