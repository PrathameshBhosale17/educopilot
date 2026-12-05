"""DRAFT (scratchpad) — regression tests for the candidate follow-up rewrite. Copied into tests/ only if shipped."""
from types import SimpleNamespace

import pytest

from followup_rewrite import generation_query, is_more_detail


def hist(*questions):
    return SimpleNamespace(available=True, summary="", turns=[SimpleNamespace(query=q, answer="a") for q in questions])


@pytest.mark.parametrize("q", ["Can you say more about that?", "Explain that further.", "Give more details.", "Tell me more about it.",
                               "Elaborate.", "इसके बारे में और बताइए।", "इसे विस्तार से समझाइए।", "और बताइए"])
def test_more_detail_followups_are_rewritten(q):
    out = generation_query(q, hist("What is this document about?"))
    assert out.startswith(q) and 'previous question "What is this document about?"' in out and "did not mention" in out


@pytest.mark.parametrize("q", ["Summarise that in one sentence.", "Format that as bullet points.", "Explain it in simpler words",
                               "Translate that into Hindi", "Can you give an example?", "What about the Brasko lattice?",
                               "What colour does the water turn during the cycle?", "Give more details about operating systems",
                               "Why is the sky blue?"])
def test_other_messages_are_unchanged(q):
    assert generation_query(q, hist("What is this document about?")) == q


def test_no_history_unchanged():
    assert generation_query("Can you say more about that?", SimpleNamespace(available=True, summary="", turns=[])) == "Can you say more about that?"
    assert generation_query("Can you say more about that?", SimpleNamespace(available=False, summary="", turns=[])) == "Can you say more about that?"


def test_anchor_is_the_independent_question_of_a_chain():
    out = generation_query("Tell me more.", hist("What is deadlock?", "Give me an example"))
    assert 'previous question "What is deadlock?"' in out


def test_classifier():
    assert is_more_detail("Can you say more about that?") and not is_more_detail("Summarise that.")
