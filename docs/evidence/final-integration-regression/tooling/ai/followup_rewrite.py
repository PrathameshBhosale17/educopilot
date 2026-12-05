"""Task 9 candidate — the minimal shared-integration follow-up rewrite (scratchpad; evaluated before any project change).

A "more detail" follow-up (a DF-01 follow-up that asks for more about the previous answer) is passed to the existing
generator as an explicit request. Everything else (summaries, formats, translations, subject changes, first messages,
independent questions) is passed unchanged. The stored turn, the echo check and the citations keep the user's own
words; only the generator's question text changes.
"""
import re

from app.api.canonical_query import _conversation_topic, _is_followup

_MORE_DETAIL = re.compile(
    r"\b(?:say|tell(?:\s+me)?|explain|give(?:\s+me)?|share|know)\s+(?:a\s+(?:bit|little)\s+|some\s+|much\s+)?more\b"
    r"|\bmore\s+(?:details?|information|info)\b|\belaborate\b|\bexpand\s+on\b|\bgo\s+deeper\b"
    r"|\bin\s+(?:more\s+|greater\s+)?(?:depth|detail)\b|\bfurther\b"
    r"|और\s+(?:बताइए|बताइये|बताओ|बताएं|बताएँ|जानकारी|विस्तार)|विस्तार\s+से|अधिक\s+(?:जानकारी|विस्तार)",
    re.IGNORECASE)


def is_more_detail(query: str) -> bool:
    return bool(_MORE_DETAIL.search(query or "")) and _is_followup(query)


def generation_query(query: str, history) -> str:
    """The question text the generator sees (see module docstring)."""
    if not getattr(history, "available", False) or not history.turns or not is_more_detail(query):
        return query
    topic = _conversation_topic(history)
    anchor = (topic[0] if topic else history.turns[-1].query).strip()
    return (f'{query}\n(Follow-up to the previous question "{anchor}". Give additional details from the evidence '
            "that the previous answer did not mention.)")
