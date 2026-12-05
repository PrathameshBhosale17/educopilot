"""Keyword search across scripts: English questions against Hindi lecture captions (and the reverse).

Hindi captions write English technical terms in Devanagari ("एब्स्ट्रैक्शन" = abstraction). The
phonetic keys let an English question find them, without making two words of the SAME script match
through a key (English documents rank as before), and question words no longer outweigh the topic.
"""
from dataclasses import dataclass, field

import pytest

from app.services.bm25_index import BM25Index, devanagari_key, latin_key, query_tokens, tokenize


@dataclass
class Chunk:
    chunk_id: str
    text: str
    metadata: dict = field(default_factory=dict)
    score: float = 0.0


@pytest.mark.parametrize("english, devanagari", [
    ("abstraction", "एब्स्ट्रैक्शन"), ("instance", "इंस्टेंस"), ("schema", "स्कीमा"), ("database", "डेटाबेस"),
    ("independence", "इंडिपेंडेंस"), ("normalization", "नॉर्मलाइजेशन"), ("query", "क्वेरी"), ("level", "लेवल"),
])
def test_an_english_term_and_its_devanagari_spelling_share_a_key(english, devanagari):
    assert latin_key(english) == devanagari_key(devanagari)


def test_indic_words_are_kept_whole_and_danda_splits():
    assert tokenize("एब्स्ट्रैक्शन क्या है। Data") == ["एब्स्ट्रैक्शन", "क्या", "है", "data"]


def test_question_words_are_not_searched_unless_nothing_else_is_left():
    assert query_tokens("What is abstraction?")[:1] == ["abstraction"]
    assert "what" not in query_tokens("What is abstraction?")
    assert query_tokens("what is") == ["what", "is"]


HINDI_LECTURE = [
    Chunk("c0", "आज हम DBMS के बारे में पढ़ेंगे what is the plan ठीक है"),
    Chunk("c1", "डेटा एब्स्ट्रैक्शन का मतलब है सिस्टम कुछ डिटेल्स हाइड करता है"),
    Chunk("c2", "डेटाबेस का इंस्टेंस मतलब किसी मोमेंट पर स्टोर्ड डेटा"),
    Chunk("c3", "स्कीमा डेटाबेस का ओवरऑल डिज़ाइन होता है"),
]


@pytest.mark.parametrize("question, expected", [
    ("What is abstraction?", "c1"),
    ("what is instance of DB", "c2"),
    ("Explain schema", "c3"),
])
def test_an_english_question_finds_the_hindi_caption_that_answers_it(question, expected):
    assert BM25Index(HINDI_LECTURE).search(question, 4)[0].chunk_id == expected


def test_a_devanagari_question_finds_english_text():
    notes = [Chunk("e0", "Paging divides memory into frames."), Chunk("e1", "Data abstraction hides details.")]
    assert BM25Index(notes).search("एब्स्ट्रैक्शन क्या है", 2)[0].chunk_id == "e1"


def test_english_words_never_match_each_other_through_a_key():
    # "process" and "price" share a consonant skeleton; within one script only real words match.
    notes = [Chunk("e0", "The price of memory."), Chunk("e1", "Paging divides memory into frames.")]
    assert BM25Index(notes).search("What is a process?", 2) == []


# ----------------------------------------------------------------- fusion: text the embedder cannot read
def test_semantic_blind_detects_mostly_non_latin_text():
    from app.services.hybrid_retriever import semantic_blind
    assert semantic_blind("डेटा एब्स्ट्रैक्शन का मतलब है सिस्टम कुछ डिटेल्स हाइड करता है DBMS")
    assert not semantic_blind("Paging divides memory into frames of equal size.")
    assert not semantic_blind("ok")                                   # too short to judge


def test_hindi_chunks_found_by_keywords_pass_the_threshold_english_fusion_is_unchanged():
    from app.services.hybrid_retriever import keyword_ranked_fusion, reciprocal_rank_fusion
    hindi = [Chunk(f"h{i}", "डेटा एब्स्ट्रैक्शन का मतलब है सिस्टम कुछ डिटेल्स हाइड करता है") for i in range(4)]
    english = [Chunk(f"e{i}", "Abstraction hides the details of how data is stored.") for i in range(3)]
    semantic = [english[0], hindi[3], english[1], english[2]]       # the embedder ranks Hindi text at random
    keyword = [hindi[0], hindi[1], english[0], hindi[2]]
    fused = {c.chunk_id: c.score for c in keyword_ranked_fusion(semantic, keyword)}
    assert all(fused[f"h{i}"] >= 0.5 for i in range(3))              # every keyword hit is citable
    assert "h3" not in fused                                          # an embedding-only hit on Hindi text is not
    plain = {c.chunk_id: c.score for c in reciprocal_rank_fusion([semantic, keyword])}
    assert {k: fused[k] for k in ("e0", "e1", "e2")} == {k: plain[k] for k in ("e0", "e1", "e2")}


def test_abstraction_also_finds_abstract():
    assert "abstract" in query_tokens("What is abstraction?")
    notes = [Chunk("e0", "Paging divides memory."), Chunk("e1", "DBMS provides an abstract view of data.")]
    assert BM25Index(notes).search("What is abstraction?", 2)[0].chunk_id == "e1"
