"""Team 4C-facing query and session routes (P8).

Wire contract = Team 4C's own client (team4c/services/teamB/client.ts, types/teamB.ts):

- POST   /api/v1/query                     {query, session_id|null, retrieval_config|null}
         -> {answer, session_id, source_attributions[], retrieval_metadata}
- POST   /api/v1/query/stream              same body -> NDJSON {"type":"delta","text"} ...
         then exactly one {"type":"done", ...same body as /api/v1/query} or {"type":"error","detail"}
         ?draft=1 (opt-in): provisional {"type":"draft","text"} events first, while the model writes; they
         are UNVERIFIED and never saved. The verified delta/done (or error) events follow unchanged.
- GET    /api/v1/sessions/{id}/history     200 (exists) / 404 (unknown or another workspace's)
- POST   /api/v1/sessions/{id}/seed        {turns:[{role,content,timestamp?}]} -> {session_id, seeded, turn_count}
- DELETE /api/v1/sessions/{id}             -> {deleted}

Every route requires a verified service token for audience ``team4b-query`` (scope ``query``);
the workspace comes only from that token. Retrieval uses ``retrieve_scoped`` (P7) and sessions use
workspace-scoped keys. Citations are built only from chunks the model cited AND that carry valid
source metadata inside the caller's scope; otherwise the answer fails closed to "not enough
context" with no citations. Nothing about a citation is invented.
"""
from __future__ import annotations

import difflib
import json
import logging
import re
from contextlib import aclosing
from pathlib import Path
from dataclasses import asdict
from types import SimpleNamespace
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import ValidationError
from redis.exceptions import RedisError
from starlette.concurrency import run_in_threadpool

from app.core.auth import ServicePrincipal, require_service_principal
from app.core.errors import SAFE_MESSAGES, ApiError
from app.models.canonical import (CanonicalQueryRequest, CanonicalQueryResponse, CanonicalSourceAttribution,
                                  DeleteSessionResponse, RetrievalMetadata, SeedRequest, SeedResponse,
                                  SessionHistoryResponse, SessionTurn)
from app.models.schemas import RetrievalConfig
from app.services.conversation import Turn
from app.services.ingest_store import IngestStore, StoreCorrupt
from app.services.llm_generator import INSUFFICIENT_CONTEXT
from app.services.ollama import LLMUnavailable
from app.services.vector_store import ChunkValidationError, RetrievalScope

logger = logging.getLogger("app.canonical_query")
# T4AB-07: the app configures no logging, so INFO lines are never printed. The per-answer diagnostic line has
# its own console handler (numbers and fixed words only); every other log line is unchanged.
outcome_logger = logging.getLogger("app.canonical_query.outcome")
if not outcome_logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s:     %(message)s"))
    outcome_logger.addHandler(_handler)
    outcome_logger.setLevel(logging.INFO)
    outcome_logger.propagate = False

AUDIENCE = "team4b-query"
router = APIRouter(tags=["Team 4C query"])
_principal = require_service_principal(AUDIENCE)
# DF-01: follow-up detection. A message is a follow-up when it has no subject of its own ("Give me an example",
# "Summarize in 3 bullet points", "Continue", "Why?") or refers back to the conversation ("What are its
# advantages?", "Compare with paging") while naming at most a few topic words of its own. A full independent
# question ("Why is the sky blue?", "What is it called when a process waits forever for a resource?") is not.
_FOLLOWUP = re.compile(
    r"\b(?:it|its|it's|this|that|these|those|they|them|their|theirs|the\s+(?:above|previous|last|same|former|latter)|"
    r"(?:the\s+)?(?:first|second|third|last|other|next)\s+one|what\s+about|how\s+about|"
    r"compare\s+(?:it\s+|this\s+|that\s+|them\s+)?(?:with|to|against))\b"
    r"|^\W*(?:and|also|but|so|then)\b|\balso\b"
    r"|(?:इसे|इसका|इसकी|इसके|इसमें|इसको|यह|वह|उसे|उसका|उसकी|उसके|उन्हें|और)(?=\s|$|[?।.!,])", re.IGNORECASE)
# Devanagari vowel signs are not \w in Python, so the block is listed explicitly (as in _WORD below).
_TOPIC_WORD = re.compile(r"(?:[^\W\d_]|[ऀ-ॿ])+(?:'[^\W\d_]+)?", re.UNICODE)
# Words that never name a subject: function words, question words, pronouns and the vocabulary of follow-up
# instructions (examples, simplification, summaries, translation, elaboration, continuation, formats).
_NOT_TOPIC = frozenset("""
the and are was were been being does did done for from with about into over than too very can could would should
will shall may might must please you your yours our what which who whom whose when where why how what's whats
tell give show write make let lets get help want need know like just also more again some any another other one
ones much many few lot lots bit little way ways its this that these those they them their theirs there here now
then but also really okay thanks thank yes sure
explain explanation elaborate elaborated expand summarize summarise summary summarized summarised simplify
simplified simple simpler simplest easy easier easiest plain layman laymans layman's terms words word sentence
sentences line lines paragraph paragraphs point points bullet bullets list steps step short shorter shorten brief
briefly briefer detail details detailed depth deeper example examples illustrate illustration
analogy continue continued keep rest next further translate translation translated hindi english marathi tamil
telugu bengali gujarati kannada malayalam punjabi urdu spanish french german language rephrase rewrite reword
repeat clarify clear clearer code program diagram table chart tldr eli understand understood mean means meaning
version form format answer previous above same compare comparison again else anything something difference
""".split())
# Hindi function words, so a short Hindi follow-up ("इसे सरल शब्दों में समझाइए") is not mistaken for a new topic.
_NOT_TOPIC_HI = frozenset("इसे इसका इसकी इसके इसमें इसको यह वह उसे उसका उसकी उसके उन्हें और में को का की के है हैं से पर "
                          "भी क्या कैसे क्यों कृपया सरल आसान शब्दों उदाहरण समझाइए समझाओ समझाएं बताइए बताओ हिंदी अंग्रेज़ी "
                          "सारांश संक्षेप विस्तार जारी रखें दीजिए दो एक".split())
# Ordinary two-letter English words, never an acronym even when a question is typed in capitals.
_SHORT_WORDS = frozenset("am an as at be by do go he hi if in is it me my no of ok on or so to up us we".split())
MAX_TOPIC_WORDS_IN_FOLLOWUP = 3
MAX_CHAINED_FOLLOWUPS = 3
_SUMMARY_QUERY = re.compile(r"User: (.*?) \| Assistant:")
# Exactly Team 4C's TeamBSourceAttribution fields (types/teamB.ts), nothing else on the wire.
WIRE_ATTRIBUTION_FIELDS = ("document_id", "document_title", "chunk_id", "relevance_score",
                           "page_number", "section_heading", "start_timestamp", "end_timestamp")


class _Unverifiable(Exception):
    """A cited chunk lacks the metadata needed for a truthful citation."""


# ----------------------------------------------------------------- input helpers
def _session_id(value) -> UUID:
    try:
        parsed = UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        raise ApiError(422, "invalid_request", reason="malformed session id") from None
    if parsed.version != 4:
        raise ApiError(422, "invalid_request", reason="session id is not UUIDv4")
    return parsed


async def _query_body(request: Request) -> CanonicalQueryRequest:
    # Parsed after authentication, so an unauthenticated caller never learns about validation.
    try:
        return CanonicalQueryRequest.model_validate_json(await request.body())
    except ValidationError as exc:
        raise RequestValidationError([{**e, "loc": ("body", *e["loc"])} for e in exc.errors()]) from None


async def _session_body(request: Request, model):
    try:
        return model.model_validate_json(await request.body())
    except ValidationError:
        raise ApiError(422, "invalid_request", reason="session body validation") from None


# ----------------------------------------------------------------- citations
def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _attribution(index: int, chunk, sentences: list[str] | None = None,
                 subject: frozenset[str] = frozenset()) -> CanonicalSourceAttribution:
    """Build one citation strictly from stored metadata (written by ingestion); never guessed.

    A media citation's start is the moment inside the chunk where its citing ``sentences`` are said
    (``_seek_time``; always within the chunk's stored range), or the chunk start when that is unclear."""
    md = chunk.metadata
    source_type = md.get("source_type")
    title = md.get("title")
    if source_type not in ("pdf", "video", "youtube") or not isinstance(title, str) or not title.strip():
        raise _Unverifiable("missing source_type/title")
    fields = dict(citation=index, document_id=chunk.document_id, document_title=title.strip()[:512],
                  chunk_id=chunk.chunk_id, source_type=source_type,
                  relevance_score=max(0.0, min(1.0, float(chunk.score))))
    if source_type == "pdf":
        page = md.get("page_number")
        if not isinstance(page, int) or isinstance(page, bool) or page < 1:
            raise _Unverifiable("pdf citation without a valid page_number")
        fields["page_number"] = page
        heading = md.get("section_heading")
        if isinstance(heading, str) and heading.strip():
            fields["section_heading"] = heading.strip()[:512]
    else:
        start, end = md.get("start_seconds"), md.get("end_seconds")
        if not _number(start) or start < 0:
            raise _Unverifiable("media citation without a valid start time")
        fields["start_timestamp"] = float(start)
        if end is not None:
            if not _number(end) or end < start:
                raise _Unverifiable("media citation with an invalid end time")
            fields["end_timestamp"] = float(end)
        fields["start_timestamp"] = _seek_time(chunk, sentences or [], float(start),
                                               None if end is None else float(end), subject)
    return CanonicalSourceAttribution(**fields)


# Audit fix (2026-10-29): llama3 sometimes says the evidence does not answer the question and still
# cites chunks. Such an answer must not carry citations: it is replaced by the standard
# insufficient-context answer. Only the opening sentence is checked, so an answer that is grounded
# but mentions a gap later on keeps its citations.
# DF-02a: what the model calls the material it was given. "context switch" / "context window" / "in the
# context of paging" are subject matter, not the evidence, so those uses never count.
_EVIDENCE = (r"(?:(?:context|evidence|documents?|sources?|excerpts?|passages?|transcripts?|materials?|lectures?|"
             r"videos?|slides|notes|course\s+(?:materials?|content)|"
             r"(?:provided|given|supplied|retrieved|available|uploaded)\s+(?:text|information|materials?|data|files?|"
             r"content))(?!\s+(?:of|switch(?:es|ing)?|windows?|length|menu)\b))")
_QUALIFIER = r"(?:the\s+|your\s+|these\s+|this\s+|any\s+of\s+the\s+)?(?:provided\s+|given\s+|uploaded\s+|available\s+|retrieved\s+)?"
_NEG = r"(?:does not|doesn't|do not|don't|did not|didn't|cannot|can't|fails? to)"
_PASSIVE = (r"(?:mentioned|found|covered|discussed|provided|specified|stated|addressed|included|available|explained|"
            r"described|present|given)")
_DECLINE_RES = (
    # "The provided context does not mention X" / "The lecture doesn't talk about that"
    re.compile(r"\b" + _EVIDENCE + r"\b[^.!?।]{0,80}?\b" + _NEG + r"\s+(?:\w+\s+){0,2}?(?:contain|mention|"
               r"provide|include|say|discuss|cover|specify|state|address|answer|describe|explain|define|talk|go\s+into|"
               r"touch\s+on|deal\s+with|refer\s+to|have|offer|give)\b", re.IGNORECASE),
    # "There is no / isn't any information about X", "I found no mention of X"
    re.compile(r"\b(?:there\s*(?:is|are|'s|was|were)\s*(?:no|not\s+any|n't\s+any)|i\s+(?:found|have|see|could\s+find|"
               r"can\s+find)\s+no|contains?\s+no|provides?\s+no|(?:offers?|gives?)\s+no)\s+(?:\w+\s+){0,2}?"
               r"(?:information|mention|evidence|details|data|content|reference|discussion|explanation|answer)\b",
               re.IGNORECASE),
    # "This is not mentioned in the provided context" / "this topic isn't covered in your materials"
    re.compile(r"(?:\bnot|n't)\s+(?:explicitly\s+|directly\s+|specifically\s+)?" + _PASSIVE + r"\s+(?:in|by|within)\s+"
               + _QUALIFIER + _EVIDENCE + r"\b", re.IGNORECASE),
    # "I cannot find ...", "I'm unable to answer ...", "I don't have enough information ..."
    re.compile(r"\bi\s+(?:cannot|can't|am unable to|could not|couldn't|was unable to|am not able to)\s+"
               r"(?:find|answer|determine|locate|identify)\b", re.IGNORECASE),
    # "we" is common in explanations ("we cannot determine the optimal replacement without future
    # references"), so it only counts when it is about answering / finding the information itself.
    re.compile(r"\bwe\s+(?:cannot|can't|are unable to|could not|couldn't|were unable to|are not able to)\s+(?:answer\b|"
               r"(?:find|locate|identify)\s+(?:any|anything|this|that|it|the\s+answer|an\s+answer|information|details|"
               r"a\s+mention|mention|where)\b)", re.IGNORECASE),
    re.compile(r"\bi'?m\s+(?:unable|not\s+able)\s+to\s+(?:find|answer|determine|locate|identify)\b", re.IGNORECASE),
    re.compile(r"\b(?:i|we)\s+(?:do not|don't)\s+have\s+(?:enough\s+|sufficient\s+|any\s+)?(?:information|context|"
               r"details|evidence|data)\b", re.IGNORECASE),
    re.compile(r"^\W*i\s+(?:do not|don't)\s+know\b", re.IGNORECASE),
    # "No algorithm is mentioned in the provided evidence" / "No relevant information was found in the uploaded files"
    re.compile(r"\bno\s+(?:\w+\s+){0,3}?(?:is|are|was|were)\s+(?:explicitly\s+|directly\s+)?(?:mentioned|found|given|"
               r"provided|discussed|described|specified|covered)\s+in\s+" + _QUALIFIER + _EVIDENCE + r"\b", re.IGNORECASE),
    # "Based on the provided context, deadlock is not discussed"
    re.compile(r"\b(?:based\s+on|according\s+to|in|from|within)\s+" + _QUALIFIER + _EVIDENCE + r"\b[^.!?।]{0,100}?"
               r"\b(?:is|are|was|were|has|have)(?:\s+not|n't)(?:\s+been)?\s+(?:explicitly\s+|directly\s+|specifically\s+)?"
               + _PASSIVE + r"\b", re.IGNORECASE),
    # "The answer is not in the documents" / "... is not present in the transcript"
    re.compile(r"\b(?:is|are|was|were)(?:\s+not|n't)\s+(?:\w+\s+)?(?:in|within|part\s+of)\s+" + _QUALIFIER + _EVIDENCE
               + r"\b", re.IGNORECASE),
    # "The documents only cover process scheduling, not deadlocks"
    re.compile(r"\b" + _EVIDENCE + r"\b[^.!?।]{0,60}?\bonly\s+(?:covers?|discuss(?:es)?|mentions?|talks?\s+about|"
               r"focus(?:es)?\s+on|describes?|deals?\s+with|contains?|explains?|address(?:es)?)\b[^.!?।]{0,120}?"
               r"(?:,\s*|\s+)(?:but\s+|and\s+)?not\b", re.IGNORECASE),
    # "The transcript ... says nothing about Python" / "Nothing is said about X in the documents"
    re.compile(r"\b" + _EVIDENCE + r"\b[^.!?।]{0,80}?\b(?:says?|mentions?|contains?|discuss(?:es)?|states?|covers?)"
               r"\s+nothing\b", re.IGNORECASE),
    re.compile(r"\bnothing\s+(?:is|was|has\s+been)\s+(?:said|mentioned|stated|discussed|covered)\s+(?:about\s+"
               r"[^.!?।]{0,60}?\s+)?(?:in|by)\s+" + _QUALIFIER + _EVIDENCE + r"\b", re.IGNORECASE),
    # "There is not enough information in the documents" / "The provided context is insufficient"
    re.compile(r"\b(?:not\s+enough|insufficient)\s+(?:information|context|evidence|details?|data)\s+(?:in|within|from)\s+"
               + _QUALIFIER + _EVIDENCE + r"\b", re.IGNORECASE),
    re.compile(r"\b" + _EVIDENCE + r"\b[^.!?।]{0,40}?\b(?:is|are)\s+(?:insufficient|not\s+sufficient|inadequate)\b",
               re.IGNORECASE),
    # Hindi: "दिए गए संदर्भ में इसकी कोई जानकारी नहीं है" (evidence word ... information/mention ... नहीं)
    re.compile(r"(?:संदर्भ|दस्तावेज़?|सामग्री|ट्रांसक्रिप्ट|वीडियो|लेक्चर)[^.!?।]{0,60}(?:जानकारी|उल्लेख|विवरण|जवाब|उत्तर)"
               r"[^.!?।]{0,20}नहीं"),
    # Task 7 (found live 2026-11-19): declines that name no evidence word kept their citations.
    # English: "No information was found about X" / "No relevant details are available". Only
    # finding/availability verbs count, so "No information is lost ..." stays an answer.
    re.compile(r"\bno\s+(?:relevant\s+|specific\s+|further\s+|additional\s+|other\s+)?(?:information|mention|details?|"
               r"explanation|references?)\s+(?:was|is|were|are|could\s+be|can\s+be|has\s+been|have\s+been)\s+"
               r"(?:found|available|provided|given|located|identified)\b", re.IGNORECASE),
    # Hindi: "X के बारे में कोई जानकारी नहीं (मिली/है)" — "no information ABOUT X". The about-phrase is
    # required, so lecture content such as "प्रोसेस को दूसरे प्रोसेस की कोई जानकारी नहीं होती" is not a decline.
    re.compile(r"(?:के\s+बारे\s+में|के\s+विषय\s+में|इस\s+बारे\s+में)\s+(?:कोई|कुछ)\s+(?:भी\s+)?जानकारी\s+नहीं"),
    # Hindi: "कोई (भी) जानकारी नहीं मिली / उपलब्ध नहीं" — "no information was found / is available".
    re.compile(r"(?:कोई|कुछ)\s+(?:भी\s+)?जानकारी\s+(?:नहीं\s+मिल(?:ी|ती|\s+सकी|\s+पाई)|उपलब्ध\s+नहीं)"),
)
# A bare non-answer such as "Not mentioned." / "Unknown" / "I don't know" (seen live with citations attached).
_BARE_DECLINE = re.compile(r"^\W*(?:it is |this is )?(?:not (?:explicitly )?(?:mentioned|found|specified|stated|provided|"
                           r"available|given|known|covered)|unknown|no (?:information|answer|mention|data)(?: "
                           r"(?:found|available|given|provided))?|n/?a|none|i (?:do not|don't) know|(?:i'?m |i am )?not sure|"
                           r"(?:cannot|can't) (?:be )?(?:answered|determined)|(?:insufficient|not enough) (?:information|"
                           r"context|evidence)|no relevant (?:information|content|context)(?: (?:found|available))?)\W*$",
                           re.IGNORECASE)
# Task 7 (found live 2026-11-19): a WHOLE answer that is only a Hindi non-answer ("नहीं" = "no", "पता नहीं" =
# "don't know", "जानकारी नहीं है" = "no information") arrived with 7 citations: one common word passes the
# support check. Whole-answer match only, so "नहीं, जावा में ... [1]" (an explained answer) is unaffected.
# llama3 phrases these many ways ("नहीं बताया गया है" = "it has not been stated" was a second live variant), so
# the rule is lexical rather than a phrase list: the whole answer contains "नहीं" and EVERY word is a non-content
# word (negation, said/stated/given/found, information/answer/mention, pronouns, postpositions, auxiliaries).
# Any content word ("कॉपी", "ऑब्जेक्ट", "डेडलॉक") or any Latin/number token makes it an answer, not a decline.
_HI_NEGATION = frozenset({"नहीं", "नही", "नहीँ"})
_HI_NON_CONTENT = _HI_NEGATION | frozenset("""
है हैं था थी थे हो होता होती होते गया गई गए गयी किया की के का को में से पर भी ही तो और या
कोई कुछ इस इसके इसका इसकी इसमें इसको इसे यह वह उस उसके उसका उसकी इन इनके उन उनके बारे विषय
मुझे हमें मैं हम आप पता मालूम जानकारी उत्तर जवाब उल्लेख जिक्र विवरण उपलब्ध
बताया बताई बताए दिया दी दिए कहा कही कहे लिखा लिखी मिला मिली मिले मिल सका सकी सके पाया पाई
""".split())
_HI_TOKEN = re.compile(r"[ऀ-ॣ०-ॿ]+|[A-Za-z0-9]+")   # the danda ।/॥ (U+0964/5) is punctuation


def _bare_hindi_decline(text: str) -> bool:
    tokens = _HI_TOKEN.findall(text)
    return (bool(tokens) and any(t in _HI_NEGATION for t in tokens)
            and all(t in _HI_NON_CONTENT for t in tokens))
# DF-02a: sentences that carry no content of their own: apologies/openers and offers to look elsewhere.
# Deliberately narrow (whole sentence, resource-directed suggestions only) so a real answer sentence never matches.
_FILLER = re.compile(
    r"^\W*(?:(?:(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:sorry|afraid)|sorry|my\s+apologies|apologies|i\s+apologi[sz]e|"
    r"unfortunately|hmm+|ok(?:ay)?|well|(?:that'?s\s+a\s+|a\s+)?(?:great|good)\s+question|here\s+is\s+what\s+i\s+found|"
    r"let\s+me\s+(?:check|see|look)|to\s+answer\s+your\s+question)\W*"
    r"|(?:please\s+|you\s+(?:may|might|could|can)\s+(?:want\s+to\s+|need\s+to\s+|try\s+to\s+)?|consider\s+|try\s+)"
    r"(?:consult|refer\s+to|check|look\s+at|upload|provide|add|share|search|ask)\b.*\b(?:documents?|files?|materials?|"
    r"sources?|textbooks?|lectures?|notes|videos?|resources?|references?|instructors?|teachers?|books?|chapters?)\b.*"
    r"|(?:let\s+me\s+know|feel\s+free)\b.*"
    r"|if\s+you\s+have\s+(?:any\s+)?(?:other|more|further|additional)\s+questions\b.*)$", re.IGNORECASE)
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?।])\s+")


def _sentences(answer: str) -> list[str]:
    """The answer's sentences (citation marks removed); decimals such as 3.5 are not split."""
    text = _CITE_MARK.sub(" ", answer or "")
    return [s.strip() for s in _SENTENCE_SPLIT.split(text) if re.search(r"\w", s)]


def _is_decline_sentence(sentence: str) -> bool:
    return any(rx.search(sentence[:400]) for rx in _DECLINE_RES)


def _declines(answer: str) -> bool:
    """True when the answer, as a whole, says the evidence does not answer the question.

    That is: a bare non-answer, or the first sentence of substance (after content-free openers such
    as "Sorry." or "Good question.") is a decline. An answer that starts with supported content and
    only later notes a gap ("... [C1]. The context does not mention fibers.") is NOT a decline and
    keeps its citations (intentional: it is a grounded partial answer).
    """
    bare = _CITE_MARK.sub(" ", (answer or "")[:200])
    if _BARE_DECLINE.match(bare) or _bare_hindi_decline(bare):
        return True
    substantive = [s for s in _sentences(answer) if not _FILLER.match(s)]
    if not substantive:
        return bool(_sentences(answer))          # only apologies/openers: nothing was answered
    return _is_decline_sentence(substantive[0])


# Audit fix (2026-10-29), found live: for questions whose answer is not in the documents, llama3 sometimes
# answers from general knowledge and still cites unrelated chunks (e.g. a C++ copy-constructor answer citing a
# database page). An answer whose content words are almost absent from every cited chunk is not supported
# by its citations, so it is withheld like any other unverifiable answer. Deliberately coarse: grounded
# answers quote or paraphrase their evidence (measured live: >= 0.5 of content words), unsupported ones
# share almost nothing with it (measured: 0.0-0.2).
_WORD = re.compile(r"[^\W\d_][\w\u0900-\u097F'-]{3,}", re.UNICODE)
_CITE_MARK = re.compile(r"\[(?:C)?\d+\]")
_STOPWORDS = frozenset("""this that with from have been were which their there these those about into when where what will
would could should them they then than also such only other some more most very each both used uses using does done
make made like over under between because while after before within without through being shall upon your here
answer question provided context evidence document documents source sources information based mentioned
fact facts algorithm algorithms method methods concept concepts example examples type types term terms""".split())
MIN_SUPPORT = 0.25
MIN_WORDS_FOR_SUPPORT_CHECK = 4
SHORT_ANSWER_SUPPORT = 0.6     # a short answer's words must mostly occur in its evidence
# Lecture captions are often Hindi written in Devanagari with English technical terms transliterated
# ("टाइम क्वांटम" = "time quantum"). Words are also compared by a rough consonant skeleton so an English
# answer can be checked against Devanagari evidence. Deliberately lenient (edit distance 1).
_DEVANAGARI = {**dict.fromkeys("कखक़ख़", "k"), **dict.fromkeys("गघग़", "g"), **dict.fromkeys("चछ", "c"),
               **dict.fromkeys("जझ", "j"), "ज़": "z", **dict.fromkeys("टठतथ", "t"), **dict.fromkeys("डढदधड़ढ़", "d"),
               **dict.fromkeys("नणञङं", "n"), "प": "p", **dict.fromkeys("फफ़", "f"), **dict.fromkeys("बभ", "b"),
               "म": "m", "र": "r", "ऱ": "r", "ल": "l", "ळ": "l", **dict.fromkeys("शषस", "s")}
_LATIN_SUBS = (("ph", "f"), ("th", "t"), ("sh", "s"), ("ch", "c"), ("ck", "k"), ("x", "ks"), ("q", "k"), ("c", "k"))


def _skeleton(word: str) -> str:
    if any("\u0900" <= ch <= "\u097f" for ch in word):
        out = "".join(_DEVANAGARI.get(ch, "") for ch in word).replace("c", "k")
    else:
        out = word.lower()
        for a, b in _LATIN_SUBS:
            out = out.replace(a, b)
        out = re.sub(r"[^bcdfgjklmnprstvz]", "", out).replace("v", "")
    out = re.sub(r"(.)\1+", r"\1", out)
    return out[:-1] if len(out) > 3 and out.endswith("s") else out      # plural / possessive


def _near(a: str, b: str) -> bool:
    """Edit distance <= 1 (insert, delete or substitute one letter)."""
    if a == b:
        return True
    if abs(len(a) - len(b)) > 1:
        return False
    if len(a) > len(b):
        a, b = b, a
    i = j = edits = 0
    while i < len(a) and j < len(b):
        if a[i] != b[j]:
            edits += 1
            if edits > 1:
                return False
            if len(a) == len(b):
                i += 1
            j += 1
        else:
            i += 1
            j += 1
    return edits + (len(b) - j) <= 1


def _content_words(text: str) -> set[str]:
    return {w.lower().strip("'-") for w in _WORD.findall(_CITE_MARK.sub(" ", text or ""))} - _STOPWORDS


def _matcher(evidence: set[str]):
    """A test "does this answer word occur in the evidence words?", directly or by consonant skeleton
    (so an English answer word also matches its Devanagari transliteration)."""
    skeletons = {_skeleton(w) for w in evidence}
    by_length: dict[int, set[str]] = {}
    for sk in skeletons:
        by_length.setdefault(len(sk), set()).add(sk)

    def supported(word: str) -> bool:
        if word in evidence:
            return True
        sk = _skeleton(word.split("'")[0])
        if len(sk) < 5:                      # short skeletons must match exactly ("bnkr" is not "bnk")
            return len(sk) >= 2 and sk in skeletons
        return any(_near(sk, other) for n in (len(sk) - 1, len(sk), len(sk) + 1) for other in by_length.get(n, ()))
    return supported


# ----------------------------------------------------------------- precise media citation times
# A video chunk covers about a minute of speech, but the cited sentence is usually said in a few seconds
# of it. The citation therefore seeks to the part of the chunk that best matches the sentence(s) carrying
# that citation, instead of the chunk's first second:
#  - chunks indexed with a caption timeline (ingest_v1.SEGMENT_TIMES) use the exact caption start;
#  - older chunks (no timeline) of up to a minute estimate the time from the match's position in the chunk
#    text, minus a short lead-in, so no material has to be processed again.
# The time never leaves the chunk's own [start, end] range, and without a clear match the chunk start is
# kept, exactly as before.
SEEK_WINDOW_SECONDS = 8.0       # words matched within this span after a start time count for that start
ESTIMATE_LEAD_SECONDS = 2.0     # an estimated time starts a little early rather than mid-sentence
ESTIMATE_PIECE_CHARS = 90       # pieces of a chunk without a timeline (about 5 s of speech)
# An estimate assumes steady speech. Lectures also have long quiet stretches (writing on the board: measured
# chunks of 19 short captions over 8 minutes), where it could land further off than the chunk start.
MAX_ESTIMATE_SPAN_SECONDS = 60.0
MIN_SEEK_MATCHES = 2            # distinct answer words a part of the chunk must contain to be chosen
_DISPLAY_MARK = re.compile(r"\[(\d+)\]")


_ONLY_MARKS = re.compile(r"^\W*(?:\[\d+\]\W*)+$")
_LEADING_MARKS = re.compile(r"^\s*(?:\[\d+\]\s*)+")


def _citing_sentences(answer: str) -> dict[int, list[str]]:
    """{display citation number: the answer sentences that carry it}.

    A marker group standing alone ("... is. [1]") belongs to the sentence before it. A marker group at the
    very end that follows unmarked sentences (the model listed its citations without placing them, and
    LLMGenerator appended them) belongs to every sentence that carries no marker of its own."""
    pieces = [p for p in _SENTENCE_SPLIT.split(answer or "") if p.strip()]
    sentences: list[tuple[str, list[int]]] = []
    for index, piece in enumerate(pieces):
        lead = _LEADING_MARKS.match(piece)
        if lead and sentences and not _ONLY_MARKS.match(piece):     # "x. [1] Next sentence." -> [1] is x's
            sentences[-1][1].extend(int(n) for n in _DISPLAY_MARK.findall(lead.group()))
            piece = piece[lead.end():]
        numbers = [int(n) for n in dict.fromkeys(_DISPLAY_MARK.findall(piece))]
        if _ONLY_MARKS.match(piece) and sentences:
            if index == len(pieces) - 1:
                unmarked = [i for i, (_, own) in enumerate(sentences) if not own] or [len(sentences) - 1]
                for i in unmarked:
                    sentences[i][1].extend(numbers)
            else:
                sentences[-1][1].extend(numbers)
            continue
        sentences.append((piece, numbers))
    out: dict[int, list[str]] = {}
    for text, numbers in sentences:
        for number in dict.fromkeys(numbers):
            out.setdefault(number, []).append(text)
    return out


def _timeline(chunk, start: float, end: float) -> tuple[list[tuple[int, float]], bool]:
    """[(character offset, seconds)] of the chunk's parts, and whether the times are exact."""
    text = getattr(chunk, "text", "") or ""
    stored = chunk.metadata.get("segment_times")
    if isinstance(stored, list) and stored:
        points = []
        for item in stored:
            if (isinstance(item, (list, tuple)) and len(item) == 2 and isinstance(item[0], int)
                    and not isinstance(item[0], bool) and _number(item[1]) and 0 <= item[0] <= len(text)
                    and start <= item[1] <= end):
                points.append((item[0], float(item[1])))
        points.sort()
        if points:
            return points, True
    if not text or end <= start or end - start > MAX_ESTIMATE_SPAN_SECONDS:
        return [], False
    points, offset = [], 0
    while offset < len(text):
        points.append((offset, start + (end - start) * offset / len(text)))
        cut = text.find(" ", offset + ESTIMATE_PIECE_CHARS)
        offset = len(text) if cut < 0 else cut + 1
    return points, False


def _names(words: set[str], subject_word: str) -> bool:
    """Whether a subject word is said: exactly, as a plural, or (long words) with one letter off ("atomacity").
    Stricter than _matcher: its spelling skeletons let "consistent" stand for "constraint"."""
    base = subject_word.removesuffix("s")
    for word in words:
        if word == subject_word or word.removesuffix("s") == base:
            return True
        if len(base) >= 7 and abs(len(word) - len(base)) <= 1 and _near(word.removesuffix("s"), base):
            return True
    return False


def _subject_time(parts: list[tuple[float, str]], subject: frozenset[str]) -> float | None:
    """The first part of the chunk where the question's subject is said: the part naming the most subject words
    itself ("First of all, your super key" over "which is the key?"), then the most within SEEK_WINDOW_SECONDS from
    it, earliest on a tie. None when no part names a subject word."""
    best_time, best_score = None, (0, 0)
    for i, (t, piece) in enumerate(parts):
        own = {w.lower() for w in _TOPIC_WORD.findall(piece)}
        named = sum(1 for w in subject if _names(own, w))
        if not named:
            continue
        window = {w.lower() for w in _TOPIC_WORD.findall(" ".join(p for u, p in parts[i:] if u - t <= SEEK_WINDOW_SECONDS))}
        score = (named, sum(1 for w in subject if _names(window, w)))
        if score > best_score:
            best_time, best_score = t, score
    return best_time


def _seek_time(chunk, sentences: list[str], start: float, end: float | None,
               subject: frozenset[str] = frozenset()) -> float:
    """Where the cited sentence(s) are said inside the media chunk (see above); ``start`` when unsure.

    ``subject`` (the question's subject words): checked on copies of the user's lectures 2026-12-11, the line best
    matching the answer's wording was often 8-16 s away from where the teacher starts on the topic ("What is
    durability?" at 23:44, cited 23:55; "Now we will discuss the referential constraint" at 34:25, cited 34:40). When
    the chunk names the subject, the citation starts where it is first said; otherwise the answer-wording match below
    is used as before."""
    if subject:
        # Words of the material's own title ("ACID Properties && Transactions") are said all through it; they only
        # count when the question names nothing more specific ("consistency" in "consistency in a transaction").
        title = {w.lower() for w in _TOPIC_WORD.findall(str((getattr(chunk, "metadata", None) or {}).get("title") or ""))}
        subject = frozenset(w for w in subject if not _names(title, w)) or subject
    if subject and end is not None and end > start:
        points, exact = _timeline(chunk, start, end)
        if len(points) >= 2:
            text = chunk.text
            parts = [(t, text[off:(points[i + 1][0] if i + 1 < len(points) else len(text))])
                     for i, (off, t) in enumerate(points)]
            said = _subject_time(parts, subject)
            if said is not None:
                if not exact:
                    said -= ESTIMATE_LEAD_SECONDS
                return round(max(start, min(said, end)), 2)
    if not sentences or end is None or end <= start:
        return start
    words = _content_words(" ".join(sentences))
    if len(words) < MIN_SEEK_MATCHES:
        return start
    points, exact = _timeline(chunk, start, end)
    if len(points) < 2:
        return start
    text = chunk.text
    parts = [(t, text[off:(points[i + 1][0] if i + 1 < len(points) else len(text))])
             for i, (off, t) in enumerate(points)]
    best_time, best_score = start, 0
    for i, (t, _) in enumerate(parts):
        window = _content_words(" ".join(piece for u, piece in parts[i:] if u - t <= SEEK_WINDOW_SECONDS or u == t))
        supported = _matcher(window)
        matched = [w for w in words if supported(w)]
        if len(matched) < MIN_SEEK_MATCHES:
            continue
        # The same word counts double over a spelling-skeleton match (which exists for Hindi transliterations).
        score = sum(2 if w in window else 1 for w in matched)
        if score > best_score:                 # ties keep the earlier start: a natural lead-in
            best_time, best_score = t, score
    if not best_score:
        return start
    if not exact:
        best_time -= ESTIMATE_LEAD_SECONDS
    return round(max(start, min(best_time, end)), 2)


def _support(answer: str, cited: list) -> float | None:
    """Share of the answer's content words found in the cited chunks, directly or by consonant skeleton
    (None: no content words). An answer with fewer than MIN_WORDS_FOR_SUPPORT_CHECK content words scores 1.0
    or 0.0: most of its words must occur in the evidence (a one-line answer such as "Peterson's Algorithm"
    must itself occur in its evidence).

    DF-02b: only the answer's sentences of substance are scored. Decline sentences ("the documents only
    cover process scheduling, not deadlocks") and content-free openers/offers are left out: they echo the
    evidence's topic words without asserting anything the evidence supports, which let a decline pass the
    threshold. An answer made only of such sentences scores 0.0. A grounded partial answer is scored on its
    content sentences alone."""
    if not _content_words(answer):
        return None
    substance = " ".join(s for s in _sentences(answer) if not _FILLER.match(s) and not _is_decline_sentence(s))
    words = _content_words(substance)
    if not words:
        return 0.0
    evidence = set()
    for chunk in cited:
        evidence |= _content_words(getattr(chunk, "text", "") or "")
    supported = _matcher(evidence)
    share = sum(supported(w) for w in words) / len(words)
    if len(words) < MIN_WORDS_FOR_SUPPORT_CHECK:
        return 1.0 if share >= SHORT_ANSWER_SUPPORT else 0.0
    return share


_ECHO_STRIP = re.compile(r"[\W_]+", re.UNICODE)


def _echoes_question(answer: str, question: str) -> bool:
    """Task 7 (found live 2026-11-19): True when the answer only repeats the question ("कॉपी कंस्ट्रक्टर क्या
    है? [1]...[7]"). Compared after removing citation markers, punctuation, case and spacing; an answer that
    restates the question and then answers it is not an echo."""
    def norm(text: str) -> str:
        return _ECHO_STRIP.sub(" ", _CITE_MARK.sub(" ", text or "")).strip().casefold()
    a = norm(answer)
    return bool(a) and a == norm(question)


def _log_outcome(ctx, outcome: str, support, citations: int) -> None:
    """T4AB-07: one diagnostic line per answer, so a decline can be explained from the log. Numbers and fixed
    words only: never the question, the answer or any document text."""
    try:
        hits, context = list(getattr(ctx, "hits", None) or []), list(getattr(ctx, "context", None) or [])
        scores = sorted((round(float(getattr(h, "score", 0.0)), 3) for h in hits), reverse=True)[:5]
        followup = _turn_note(ctx) is not None
    except Exception:   # noqa: BLE001 - diagnostics never affect the answer
        return
    outcome_logger.info("query outcome=%s hits=%d evidence=%d top_scores=%s support=%s citations=%d followup=%s",
                outcome, len(hits), len(context), scores,
                "-" if support is None else f"{support:.2f}", citations, followup)


# Found live 2026-12-10: "web development", asked in a DBMS workspace, retrieved the lecture's opening sponsor
# message ("full stack development"), and the model wrote a relational-model answer that passed the support check,
# so a DBMS citation was shown for a question the materials never cover. A question's own subject words must
# therefore mostly occur in the evidence the model was given; otherwise the materials do not cover it and the
# reply is the insufficient-context one (then the labelled general answer, see _general_fallback).
# Words that describe the kind of answer wanted, not its subject.
_NOT_SUBJECT = frozenset("""concept concepts topic topics material materials lecture lectures video videos notes chapter
chapters course class question questions exam exams important define definition definitions describe description
discuss work works working purpose role roles type types kind kinds advantage advantages disadvantage disadvantages
benefit benefits feature features characteristic characteristics real life world application applications""".split())
_LATIN_ONLY = re.compile(r"^[\x00-\x7F]*$")


def _off_topic(query: str, evidence_chunks: list) -> bool:
    """True when more than half of the question's subject words never occur in the evidence (exactly, or nearly:
    the same lenient matcher as the support check, so "atomacity" in a transcript still matches "atomicity").
    Follow-ups, whole-material questions and questions with no subject words are never off-topic, nor are
    questions in another script (their words are compared with English evidence only by a rough skeleton)."""
    subject = _subject_words(query)
    if not evidence_chunks or not subject:
        return False
    evidence, joined = set(), set()
    for chunk in evidence_chunks:
        # The material's title counts: a lecture titled "... in DBMS" is about DBMS even if "DBMS" is never said.
        evidence |= _chunk_words(chunk, with_title=True)
        joined |= _joined_words(chunk)
    found = _finds_subject(evidence, joined)
    return sum(found(w) for w in subject) * 2 <= len(subject)


def _spoken_lead_ins(cited: list, pool: list) -> list:
    """The passage spoken just before each cited video moment, when it was retrieved. A transcript is cut into short
    passages, so one sentence can be split across two: found live 2026-12-16, "Looking at the advantages of the
    horizontal scaling" ends one passage (29:21) and "increased resilience, fault tolerance ..." starts the next
    (29:43). The model cited only 29:43, which never says "horizontal", and the correct answer was withheld as
    off-topic. Used only by that topic check: the citations themselves do not change."""
    wanted = set()
    for chunk in cited:
        md = getattr(chunk, "metadata", None) or {}
        index = md.get("index")
        if _is_media(chunk) and isinstance(index, int) and index > 0:
            wanted.add((chunk.document_id, md.get("generation"), index - 1))
    cited_ids = {getattr(chunk, "chunk_id", None) for chunk in cited}
    lead_ins = []
    for chunk in pool:
        md = getattr(chunk, "metadata", None) or {}
        key = (chunk.document_id, md.get("generation"), md.get("index"))
        if _is_media(chunk) and key in wanted and chunk.chunk_id not in cited_ids:
            lead_ins.append(chunk)
            wanted.discard(key)
    return lead_ins


def _subject_words(query: str) -> set[str]:
    """The words that name what the question is about; empty when that cannot be told from the question alone
    (follow-ups, whole-material questions, questions in another script, or no subject word at all)."""
    if not _LATIN_ONLY.match(query or "") or _is_followup(query) or _is_overview(query):
        return set()
    return {w for w in _topic_words(query) if w not in _STOPWORDS and w not in _NOT_SUBJECT}


def _chunk_words(chunk, with_title: bool) -> set[str]:
    text = getattr(chunk, "text", "") or ""
    if with_title:
        text += " " + str((getattr(chunk, "metadata", None) or {}).get("title") or "")
    return {w.lower() for w in _TOPIC_WORD.findall(text)}


def _joined_words(chunk) -> set[str]:
    """Each pair of neighbouring words of a passage written as one word. Found live 2026-12-16: the L63 lecture says
    "speed up" and "scale up" (and explains both at 18:19), but "what is speedup and scaleup ??" names "speedup" and
    "scaleup", so the answer was withheld as off-topic."""
    words = [w.lower() for w in _TOPIC_WORD.findall(getattr(chunk, "text", "") or "")]
    return {a + b for a, b in zip(words, words[1:])}


def _finds_subject(words: set[str], joined: set[str]):
    """The subject-word test: the lenient matcher over the passage's words, or an exact match of two neighbouring
    words written as one ("speed up" for "speedup"). Joined pairs are matched exactly only, so they never make a
    near-miss spelling match."""
    found = _matcher(words)
    return lambda word: found(word) or word in joined


def _unrelated_citations(query: str, cited: list) -> set[int]:
    """Citation numbers (1-based) whose passage contains none of the question's subject words. Its own text only:
    a lecture's title ("ACID Properties && Transactions") would make every minute of it look related. Never all
    of them: an answer whose citations all miss the subject is the off-topic check's case."""
    subject = _subject_words(query)
    if not subject or len(cited) < 2:
        return set()
    unrelated = {number for number, chunk in enumerate(cited, 1)
                 if not any(map(_finds_subject(_chunk_words(chunk, with_title=False), _joined_words(chunk)), subject))}
    return unrelated if len(unrelated) < len(cited) else set()


# A citation whose passage backs up less than this share of the answer's words adds nothing to it. Measured on copies of
# the user's lectures 2026-12-11: "what is FCFS scheduling" cited the FCFS video's 7-second goodbye at 17:44 ("fcfs in the
# next video ... bye-bye", 3%), which plays the end of the video; the weakest real citation of 10 OS/DBMS answers was 18%
# (Lecture 12 at 8:18 for ACID properties).
WEAK_CITATION_SUPPORT = 0.10


def _unsupporting_citations(answer: str, cited: list) -> set[int]:
    """Citation numbers (1-based) whose own passage supports almost none of the answer (see WEAK_CITATION_SUPPORT).
    Only when there are at least two citations and the answer is long enough to measure (a short answer scores
    only 0 or 1, see _support), and never all of them."""
    if len(cited) < 2 or len(_content_words(answer)) < MIN_WORDS_FOR_SUPPORT_CHECK:
        return set()
    weak = set()
    for number, chunk in enumerate(cited, 1):
        support = _support(answer, [chunk])
        if support is not None and support < WEAK_CITATION_SUPPORT:
            weak.add(number)
    return weak if len(weak) < len(cited) else set()


# A passage of another material is added as a citation only if it contains every subject word of the question and at
# least this share of the answer's content words. Measured 2026-12-11: the Lecture 12 passage where the teacher asks "what
# are the acid properties?" (Hindi speech translated by Whisper) shares 21% of the PDF-based answer's words; unrelated
# minutes of the same lecture share 0-18% and do not name the subject.
OTHER_MATERIAL_MIN_SUPPORT = 0.15


def _is_media(chunk) -> bool:
    return (getattr(chunk, "metadata", None) or {}).get("source_type") in ("video", "youtube")


def _overlaps(a, b) -> bool:
    """True when two video passages share any stretch of time (or their times are unknown)."""
    try:
        a_start, a_end = float(a.metadata["start_seconds"]), float(a.metadata["end_seconds"])
        b_start, b_end = float(b.metadata["start_seconds"]), float(b.metadata["end_seconds"])
    except (KeyError, TypeError, ValueError):
        return True
    return a_start < b_end and b_start < a_end


def _subject_terms(query: str, subject: set[str]) -> list[tuple[str, ...]]:
    """Multi-word terms of the question: runs of subject words written next to each other ("process scheduling",
    "ACID properties", "referential constraints"). Words split by another word ("degree and cardinality") are
    separate subjects, not one term. A term with a word typed in capitals ("FCFS scheduling", "LOOK scheduling") is
    left out: an acronym or algorithm name is distinctive by itself, and notes say "First Come First Serve (FCFS)"
    rather than "FCFS scheduling"."""
    terms, run, named = [], [], False
    for word in _TOPIC_WORD.findall(query or "") + [""]:
        if word.lower() in subject:
            run.append(word.lower())
            named = named or (len(word) >= 2 and word.isupper())
            continue
        if len(run) >= 2 and not named:
            terms.append(tuple(run))
        run, named = [], False
    return terms


def _says_term(text: str, term: tuple[str, ...]) -> bool:
    """Whether a passage says a multi-word term with its words next to each other (plurals and, for long words,
    one letter off allowed; hyphens count as spaces: "2-Tier Architecture")."""
    words = [w.lower() for w in _TOPIC_WORD.findall(text)]
    size = len(term)
    return any(all(_names({words[i + k]}, term[k]) for k in range(size)) for i in range(len(words) - size + 1))


def _cite_other_materials(query: str, answer: str, cited: list, hits: list) -> tuple[str, list]:
    """Live 2026-12-11: with all materials selected, "What are ACID properties?" got the Lecture 12 passage that
    introduces them as evidence, but llama3 cited only the PDF. A top passage of a material the answer does not
    cite yet is added as a citation when it is clearly about the same thing: it names every subject word of the
    question and backs up the answer's wording (see OTHER_MATERIAL_MIN_SUPPORT). One per material; its number is
    put at the end of the answer, so its video time is placed on the answer's own words.

    Same lecture (found by the user 2026-12-11): "what is referential constraints ??" was once answered citing only
    54:32 of Lecture 7, without 34:23 where the board reads "Referential Constraint". When the answer cites a single
    part of a video, the top-ranked other part of that video that passes the same test (and covers a different time
    range) is cited too. At most one; videos only.

    Multi-word terms (found by the user 2026-12-11): "what is process scheduling ?" in the OS workspace got the PDF's
    disk-scheduling page (p43) added, because "Disk scheduling is the process by which ..." contains both words.
    A passage added here must say each multi-word term of the question as a phrase (see _subject_terms)."""
    subject = _subject_words(query)
    if not subject:
        return answer, cited
    terms = _subject_terms(query, subject)

    def covers(hit) -> bool:
        if not all(map(_finds_subject(_chunk_words(hit, with_title=False), _joined_words(hit)), subject)):
            return False
        if not all(_says_term(getattr(hit, "text", "") or "", term) for term in terms):
            return False
        support = _support(answer, [hit])
        return support is not None and support >= OTHER_MATERIAL_MIN_SUPPORT

    documents, chunk_ids, added = {c.document_id for c in cited}, {c.chunk_id for c in cited}, []
    if len(cited) == 1 and _is_media(cited[0]):
        for hit in hits:
            if (hit.document_id == cited[0].document_id and hit.chunk_id not in chunk_ids and _is_media(hit)
                    and not _overlaps(hit, cited[0]) and covers(hit)):
                chunk_ids.add(hit.chunk_id)
                added.append(hit)
                break
    for hit in hits:
        if hit.document_id in documents or hit.chunk_id in chunk_ids or not covers(hit):
            continue
        documents.add(hit.document_id)
        added.append(hit)
    if not added:
        return answer, cited
    logger.info("%d further passage(s) cover the question; cited too", len(added))
    marks = " ".join(f"[{len(cited) + i}]" for i in range(1, len(added) + 1))
    return f"{answer.rstrip()} {marks}", cited + added


_SPACE_BEFORE_PUNCT = re.compile(r"[ \t]+(?=[.,;:!?])")


def _drop_citations(answer: str, cited: list, drop: set[int]) -> tuple[str, list]:
    """Remove the citations numbered in ``drop`` and renumber the rest in the answer text ([1] [3] -> [1] [2])."""
    keep = [number for number in range(1, len(cited) + 1) if number not in drop]
    renumber = {old: new for new, old in enumerate(keep, 1)}
    text = _DISPLAY_MARK.sub(lambda m: f"[{renumber[int(m[1])]}]" if int(m[1]) in renumber else "", answer)
    text = _SPACE_BEFORE_PUNCT.sub("", re.sub(r"[ \t]{2,}", " ", text)).strip()
    return text, [cited[number - 1] for number in keep]


# Sentences of an answer that are only lecture speech, not content (found 2026-12-11: "Then how will you identify
# it? Right? Very good. Now we will discuss the referential constraint. ... We will discuss about this later." copied
# from a translated transcript).
_FILLER_SENTENCE = re.compile(r"^(?:okay|ok|alright|all right|right|very good|good|understood|got it|is it clear)"
                              r"\W*$", re.IGNORECASE)
_ANNOUNCEMENT = re.compile(r"^(?:(?:so|now|and|next|then)\W+)*(?:(?:we|i)(?:'ll|\s+will|\s+shall|\s+are\s+going\s+to)"
                           r"|let'?s|let\s+us)\s+(?:discuss|talk|cover|study|learn)\b(?![^:]*(?:\bthat\b|:))[^:]*$",
                           re.IGNORECASE)
MAX_ANNOUNCEMENT_WORDS = 12     # "Now we will discuss the referential constraint." (a long sentence is content)
MAX_RHETORICAL_WORDS = 8        # "Then how will you identify it?" mid-answer (opening with the question is normal)
_SENTENCE_PARTS = re.compile(r"((?<=[.!?।])\s+)")


def _is_spoken_filler(sentence: str, first: bool) -> bool:
    words = sentence.split()
    return bool(_FILLER_SENTENCE.match(sentence)
                or (len(words) <= MAX_ANNOUNCEMENT_WORDS and _ANNOUNCEMENT.match(sentence))
                or (not first and sentence.endswith("?") and len(words) <= MAX_RHETORICAL_WORDS))


def _without_spoken_filler(answer: str) -> str:
    """The answer without sentences that are only lecture speech (see _is_spoken_filler). Their citation markers
    move to the sentence before (or the next one), line breaks and Markdown are kept, and an answer made only of
    such sentences is returned unchanged."""
    parts = _SENTENCE_PARTS.split(answer or "")
    kept, carry, changed, first = [], [], False, True    # kept: [sentence, separator after it]
    for text, sep in zip(parts[0::2], parts[1::2] + [""]):
        bare = _DISPLAY_MARK.sub("", text).strip()
        is_first, first = first and bool(bare), first and not bare
        if bare and _is_spoken_filler(bare, is_first):
            changed = True
            marks = [m for m in _DISPLAY_MARK.findall(text)]
            if kept:
                kept[-1][0] = kept[-1][0].rstrip() + "".join(f" [{m}]" for m in marks if f"[{m}]" not in kept[-1][0])
                if "\n" in sep:
                    kept[-1][1] = sep
            else:
                carry += marks
            continue
        if carry:
            text = text.rstrip() + "".join(f" [{m}]" for m in carry if f"[{m}]" not in text)
            carry = []
        kept.append([text, sep])
    if not changed or not any(_DISPLAY_MARK.sub("", text).strip() for text, _ in kept):
        return answer
    return "".join(text + sep for text, sep in kept).rstrip()


def _build_response(ctx, answer: str, cited: list, settings) -> tuple[dict, str, list]:
    attributions, support = [], None
    if answer != INSUFFICIENT_CONTEXT:
        answer = _without_spoken_filler(answer)
    outcome = "model_declined" if answer == INSUFFICIENT_CONTEXT else ("no_citation" if not cited else "")
    if cited and answer != INSUFFICIENT_CONTEXT and (_declines(answer) or _echoes_question(answer, ctx.query)):
        logger.info("answer declines on its evidence (or only repeats the question); citations withheld")
        cited, outcome = [], "declines_on_evidence"
    # Only the cited passages count (found live 2026-12-11): over all ~20 retrieved passages, "web" (page 7: "used
    # in the case of large web applications") and "development" (page 8) were each found somewhere, so "web
    # development" passed and a 3-tier-architecture answer citing page 7 was shown.
    # A cited video moment also counts the passage spoken just before it (a sentence can be split across the two).
    lead_ins = _spoken_lead_ins(cited, list(getattr(ctx, "context", None) or getattr(ctx, "hits", None) or []))
    if cited and answer != INSUFFICIENT_CONTEXT and _off_topic(ctx.query, cited + lead_ins):
        logger.info("the question's subject does not occur in the evidence; answer withheld")
        cited, outcome = [], "off_topic"
    if cited and answer != INSUFFICIENT_CONTEXT:
        # A single citation whose passage never mentions the question's subject (e.g. a minute of a lecture about
        # something else) is removed, and the remaining citations are renumbered; the answer itself stays.
        unrelated = _unrelated_citations(ctx.query, cited) | _unsupporting_citations(answer, cited)
        if len(unrelated) >= len(cited):
            unrelated = set()
        if unrelated:
            logger.info("%d citation(s) never mention the question's subject; removed", len(unrelated))
            answer, cited = _drop_citations(answer, cited, unrelated)
    if cited and answer != INSUFFICIENT_CONTEXT:
        support = _support(answer, cited)
        if support is not None and support < MIN_SUPPORT:
            logger.info("answer not supported by its cited chunks (%.2f); answer withheld", support)
            cited, outcome = [], "unsupported"
    if cited and answer != INSUFFICIENT_CONTEXT:
        answer, cited = _cite_other_materials(ctx.query, answer, cited, list(getattr(ctx, "hits", None) or []))
    if answer != INSUFFICIENT_CONTEXT and cited:
        try:
            citing = _citing_sentences(answer)
            subject = frozenset(_subject_words(ctx.query))
            for index, chunk in enumerate(cited, 1):
                if not ctx.scope.allows(chunk):
                    raise _Unverifiable("cited chunk outside the verified scope")
                attributions.append(_attribution(index, chunk, citing.get(index), subject))
        except (_Unverifiable, ValidationError, TypeError, ValueError) as exc:
            logger.warning("citation could not be verified (%s); answer withheld", type(exc).__name__)
            attributions, outcome = [], "unverifiable_citation"
    _log_outcome(ctx, outcome or ("answered" if attributions else "not_grounded"), support, len(attributions))
    if not attributions:
        # Only answers with verified citations are returned; everything else fails closed.
        answer, cited = INSUFFICIENT_CONTEXT, []
    metadata = RetrievalMetadata(chunks_retrieved=len(ctx.hits), grounded=bool(attributions),
                                 model=settings.ollama_model, search_mode=ctx.config.search_mode.value)
    model = CanonicalQueryResponse(answer=answer, session_id=ctx.history.session_id,
                                   source_attributions=attributions, retrieval_metadata=metadata)
    body = model.model_dump(mode="json")
    body["source_attributions"] = [{key: item[key] for key in WIRE_ATTRIBUTION_FIELDS}
                                   for item in body["source_attributions"]]
    return body, answer, cited


# ----------------------------------------------------------------- shared query preparation
def _ingest_store(state):
    """The ingest registry (P9a/P9b), or None when this deployment has never ingested.

    An injected/lifespan store wins. Otherwise a store is opened only if its registry folder
    already exists, so a query never creates ingest folders as a side effect.
    """
    store = getattr(state, "ingest_store", None)
    if store is not None:
        return store
    root = Path(state.settings.ingest_data_dir)
    if not (root / "registry").is_dir():
        return None
    store = IngestStore(root)
    state.ingest_store = store
    return store


def _active_generations(state, workspace: str) -> dict[str, int]:
    """Snapshot of the workspace's citable generations. Empty when nothing is registered:
    generation-tagged chunks are then never citable (fail closed); legacy chunks still are."""
    store = _ingest_store(state)
    return {} if store is None else store.active_generations(workspace)


# Two-letter acronyms that name a subject ("DB", "OS", "AI"); written in capitals in the question.
_ACRONYM = re.compile(r"\b[A-Z]{2}\b")


# Phrases that only point at the conversation ("Summarize the key point", "What are the main ideas?"). Removed as
# whole phrases, so a real subject such as "primary key" is unaffected.
_GENERIC_PHRASES = re.compile(r"\b(?:key|main|important|central|core|major)\s+(?:points?|ideas?|takeaways?|concepts?|"
                              r"parts?|things?|message|topics?)\b", re.IGNORECASE)


def _topic_words(query: str) -> list[str]:
    """Words that name what the question is about. "instance" is one ("What is an instance of a DB?"),
    and so is a two-letter acronym written in capitals ("DB", "OS"): without them such a question had no
    topic, was taken for a follow-up and searched together with the previous question."""
    query = _GENERIC_PHRASES.sub(" ", query or "")
    words = [w.lower() for w in _TOPIC_WORD.findall(query)]
    topic = [w for w in words if len(w) >= 3 and w not in _NOT_TOPIC and w not in _NOT_TOPIC_HI]
    acronyms = [a.lower() for a in _ACRONYM.findall(query or "")
                if a.lower() not in _NOT_TOPIC and a.lower() not in _SHORT_WORDS]
    return topic + acronyms


def _is_followup(query: str) -> bool:
    """True when ``query`` depends on the conversation for its subject (see _FOLLOWUP)."""
    topic = _topic_words(query)
    if not topic:
        return True
    return bool(_FOLLOWUP.search(query or "")) and len(topic) <= MAX_TOPIC_WORDS_IN_FOLLOWUP


def _conversation_topic(history) -> list[str]:
    """The questions that define what a follow-up is about, oldest first: the most recent independent
    question (the anchor) followed by the follow-ups asked after it (at most MAX_CHAINED_FOLLOWUPS).

    Turns store the user's raw question, so a chain of follow-ups ("What is deadlock?" -> "Give me an
    example" -> "Explain it in simpler words") is resolved by walking back to the anchor. When the anchor
    has already been folded into the rolling summary, it is read back from there.
    """
    chain, anchor = [], None
    for turn in reversed(history.turns):
        if _is_followup(turn.query):
            chain.append(turn.query)
        else:
            anchor = turn.query
            break
    if anchor is None:
        for summarized in reversed(_SUMMARY_QUERY.findall(history.summary or "")):
            if not _is_followup(summarized):
                anchor = summarized
                break
    chain = list(reversed(chain[:MAX_CHAINED_FOLLOWUPS]))
    return ([anchor] if anchor else []) + chain


# T4AB-02: a question about the material as a whole ("What is this video about?", "Summarize this
# document") names no subject to search for; retrieval then also uses how each source begins.
_SOURCE_WORD = r"(?:document|doc|pdf|file|video|lecture|material|notes|slides?|transcript|chapter|course|class|paper)s?"
_OVERVIEW = re.compile(
    r"\b(?:what(?:\s+(?:is|are)|'s|’s)\s+(?:this|that|the|these|my)\s+" + _SOURCE_WORD + r"\s+(?:all\s+)?(?:about|on|covering)"
    r"|what\s+(?:does|do)\s+(?:this|that|the|these|my)\s+" + _SOURCE_WORD + r"\s+(?:cover|discuss|teach|explain|talk\s+about|say)"
    r"|(?:summari[sz]e|give\s+(?:me\s+)?(?:a|an)\s+(?:summary|overview)\s+of|overview\s+of|summary\s+of)\s+(?:this|that|the|these|my)\s+"
    + _SOURCE_WORD +
    r"|(?:main|key|central)\s+(?:topics?|ideas?|points?|themes?)\s+(?:of|in)\s+(?:this|that|the|these|my)\s+" + _SOURCE_WORD +
    r"|(?:this|the)\s+" + _SOURCE_WORD + r"\s+is\s+about\s+what)\b", re.IGNORECASE)


def _is_overview(query: str) -> bool:
    return bool(_OVERVIEW.search(query or ""))


def _retrieval_query(query: str, history, max_length: int) -> str:
    """The text retrieval searches for: the question itself, or for a follow-up the conversation's topic
    plus the question, within ``max_length`` (the anchor is kept; older follow-ups are dropped first)."""
    if not history.available or not (history.turns or history.summary) or not _is_followup(query):
        return query
    topic = _conversation_topic(history)
    if not topic:
        return query
    while topic and len(" ".join(topic + [query])) > max_length:
        if len(topic) > 1:
            topic.pop(1)                                   # drop the oldest follow-up, keep the anchor
        else:
            room = max_length - len(query) - 1
            topic = [topic[0][:room]] if room > 0 else []
    combined = " ".join([t for t in topic if t.strip()] + [query])
    return combined if len(combined) <= max_length else query


def _generation_history(history):
    """The history the generator sees: stored answers carry display citation markers ("[1]") which the model
    tends to copy into its next answer, where they are not valid evidence labels and the whole answer is
    discarded. A copy without them is used for generation; the stored session is unchanged."""
    if not history.available or not (history.turns or history.summary):
        return history

    def clean(text: str) -> str:
        cleaned = re.sub(r"[ \t]+([.,;:!?।])", r"\1", _CITE_MARK.sub("", text or ""))
        return re.sub(r"[ \t]{2,}", " ", cleaned).strip() or text

    turns = [turn.model_copy(update={"answer": clean(turn.answer)}) for turn in history.turns]
    return history.model_copy(update={"turns": turns, "summary": clean(history.summary) if history.summary else ""})


async def _context(request: Request, principal: ServicePrincipal, body: CanonicalQueryRequest):
    state = request.app.state
    settings = state.settings
    workspace = principal.workspace_id
    cfg = body.retrieval_config
    try:
        RetrievalScope(workspace, None if cfg is None or cfg.document_ids is None else tuple(cfg.document_ids))
    except ChunkValidationError:
        raise ApiError(422, "invalid_request", reason="invalid scope") from None
    try:
        generations = await run_in_threadpool(_active_generations, state, workspace)
    except (StoreCorrupt, OSError):
        raise ApiError(503, "upstream_unavailable", reason="ingest registry") from None
    try:
        scope = RetrievalScope(workspace, None if cfg is None or cfg.document_ids is None else tuple(cfg.document_ids),
                               generations=generations)
    except ChunkValidationError:
        raise ApiError(503, "upstream_unavailable", reason="ingest registry") from None
    try:
        config = RetrievalConfig(
            top_k=cfg.top_k if cfg is not None and cfg.top_k is not None else settings.top_k_default,
            score_threshold=(cfg.score_threshold if cfg is not None and cfg.score_threshold is not None
                             else settings.score_threshold_default),
            window_size=settings.window_size_default,
            search_mode=(cfg.search_mode if cfg is not None and cfg.search_mode else "hybrid"))
    except ValidationError:
        raise ApiError(422, "invalid_request", reason="retrieval config out of range") from None
    query = body.query.strip()
    if not query or len(query) > settings.max_query_length:
        raise ApiError(422, "invalid_request", reason="query length")
    try:
        # Create-or-load ONLY the caller's own workspace-scoped session (never overwrites).
        history = await run_in_threadpool(state.conversations.create_tenant_session, workspace, body.session_id)
    except RedisError:
        raise ApiError(503, "upstream_unavailable", reason="session store") from None
    # DF-01: follow-ups search with the conversation's topic (the session is already workspace-scoped).
    retrieval_query = _retrieval_query(query, history, settings.max_query_length)
    try:
        hits, context = await state.retriever.retrieve_scoped(retrieval_query, config, scope,
                                                              overview=_is_overview(query))
    except httpx.HTTPError:
        raise ApiError(503, "upstream_unavailable", reason="embedding service") from None
    except ValueError:
        raise ApiError(422, "invalid_request", reason="retrieval rejected the request") from None
    return SimpleNamespace(query=query, history=history, generation_history=_generation_history(history), hits=hits,
                           context=context, scope=scope, config=config, workspace=workspace)


async def _save(request: Request, ctx, answer: str, cited: list) -> None:
    try:
        await run_in_threadpool(request.app.state.conversations.append_turn, ctx.history.session_id,
                                ctx.query, answer, [asdict(c) for c in cited], ctx.workspace)
    except Exception as exc:  # noqa: BLE001 - the answer is still returned; history is best effort
        logger.warning("turn could not be saved (%s)", type(exc).__name__)


# ----------------------------------------------------------------- follow-ups that repeat (T4AB-01)
# Found live (Task 21): "What is this document about?" -> "Can you say more about that?" -> "Summarize the key
# point." returned the first answer three times, character for character. The follow-up searches the same topic,
# so the model sees the same evidence plus its own earlier answer and (at temperature 0) copies it. Each follow-up
# therefore carries an instruction to do what it asks, and an answer that still repeats an earlier answer to a
# different question is generated once more with a firmer instruction.
FOLLOWUP_NOTE = ("This message follows up on the conversation above. Do what it asks now (for example more detail, "
                 "a summary, a simpler explanation or an example), using the evidence. Do not repeat an earlier "
                 "answer word for word.")
REPEAT_NOTE = ("A draft of this reply only repeated an earlier answer. Write a new reply that does what this message "
               "asks: add details the earlier answer left out, or change its form (summary, simpler words, example) "
               "as requested. Use only the evidence and cite it.")
REPEAT_SIMILARITY = 0.9
MIN_REPEAT_CHARS = 40


def _turn_note(ctx) -> str | None:
    history = ctx.history
    if history.available and (history.turns or history.summary) and _is_followup(ctx.query):
        return FOLLOWUP_NOTE
    return None


def _plain_text(text: str) -> str:
    return re.sub(r"\s+", " ", _CITE_MARK.sub(" ", text or "")).strip().casefold()


def _repeats_earlier_answer(answer: str, ctx) -> bool:
    """True when ``answer`` is (nearly) an earlier answer of this session that replied to a different question.
    Asking the same question again may get the same answer; a short answer ("Yes.") is never a repeat."""
    if not answer or answer == INSUFFICIENT_CONTEXT or not ctx.history.available:
        return False
    new = _plain_text(answer)
    if len(new) < MIN_REPEAT_CHARS:
        return False
    question = _plain_text(ctx.query)
    for turn in ctx.history.turns:
        if _plain_text(turn.query) == question or turn.answer == INSUFFICIENT_CONTEXT:
            continue
        old = _plain_text(turn.answer)
        if old and difflib.SequenceMatcher(None, new, old, autojunk=False).ratio() >= REPEAT_SIMILARITY:
            return True
    return False


def _with_note(note: str | None) -> dict:
    return {"note": note} if note else {}


async def _general_fallback(request: Request, ctx, payload: dict, answer: str) -> tuple[dict, str]:
    """Replace the insufficient-context reply with a labelled general-knowledge answer (setting
    ``general_answer_fallback``). Runs only after _build_response rejected or found no grounded answer, so a
    grounded answer is never changed. The response still has no citations and ``grounded: false``. If the model
    fails, the insufficient-context reply is kept, exactly as before."""
    settings = request.app.state.settings
    general = getattr(request.app.state.generator, "general_answer", None)
    if answer != INSUFFICIENT_CONTEXT or not getattr(settings, "general_answer_fallback", False) or general is None:
        return payload, answer
    try:
        text = await general(ctx.query, ctx.generation_history)
    except LLMUnavailable:
        logger.info("general answer unavailable; insufficient-context reply kept")
        return payload, answer
    except Exception:  # noqa: BLE001 - the fallback must never turn a reply into an error
        logger.warning("general answer failed; insufficient-context reply kept", exc_info=True)
        return payload, answer
    if not text:
        return payload, answer
    outcome_logger.info("query outcome=general_answer")
    return {**payload, "answer": text, "source_attributions": []}, text


# ----------------------------------------------------------------- query routes
@router.post("/api/v1/query")
async def query(request: Request, principal: ServicePrincipal = Depends(_principal)):
    body = await _query_body(request)
    ctx = await _context(request, principal, body)
    generator = request.app.state.generator
    try:
        answer, cited, _ = await generator.generate(ctx.query, ctx.generation_history, ctx.context,
                                                    **_with_note(_turn_note(ctx)))
        if _repeats_earlier_answer(answer, ctx):
            logger.info("answer repeated an earlier answer of this session; generated once more")
            answer, cited, _ = await generator.generate(ctx.query, ctx.generation_history, ctx.context,
                                                        note=REPEAT_NOTE)
    except LLMUnavailable:
        raise ApiError(503, "llm_unavailable", reason="generation failed") from None
    payload, answer, cited = _build_response(ctx, answer, cited, request.app.state.settings)
    payload, answer = await _general_fallback(request, ctx, payload, answer)
    await _save(request, ctx, answer, cited)
    return JSONResponse(payload)


def _line(obj: dict) -> str:
    return json.dumps(obj, ensure_ascii=False) + "\n"


_PIECE = re.compile(r"\S+\s*|\s+")


def _pieces(text: str, size: int = 32) -> list[str]:
    """Split text into word-aligned pieces of about ``size`` characters (lossless)."""
    out, current = [], ""
    for token in _PIECE.findall(text or ""):
        current += token
        if len(current) >= size:
            out.append(current)
            current = ""
    if current:
        out.append(current)
    return out


def _error_line(code: str) -> str:
    # Exactly Team 4C's TeamBStreamError shape: {type, detail}. Fixed, generic text only.
    return _line({"type": "error", "detail": SAFE_MESSAGES[code]})


# Opt-in draft events (agreed with Team 4C: POST /api/v1/query/stream?draft=1). Only the exact value "1"
# enables them; any other value ("true", "yes", "0", empty, ...) or no parameter keeps the original stream.
def _drafts_requested(request: Request) -> bool:
    return request.query_params.get("draft") == "1"


@router.post("/api/v1/query/stream")
async def query_stream(request: Request, principal: ServicePrincipal = Depends(_principal)):
    body = await _query_body(request)
    ctx = await _context(request, principal, body)        # errors here are normal HTTP errors
    generator = request.app.state.generator
    settings = request.app.state.settings
    drafts = _drafts_requested(request)

    async def events():
        # Audit fix (2026-10-29): the model's text is held back until its citations are verified
        # (_build_response), then the verified answer is streamed. Before, the raw model text reached the
        # browser even when the backend then withheld it (the user saw an unsupported answer that a page
        # refresh replaced with the insufficient-context answer). Same event shapes as before.
        #
        # Draft events (only with ?draft=1): the generator's provisional deltas — text decoded from the
        # model's JSON "answer" string with evidence labels provisionally renumbered, never raw JSON — are
        # forwarded as {"type":"draft","text"} so the client can show them in a clearly unverified area.
        # They are NOT the answer: nothing below reads them. The verified answer still comes only from the
        # generator's final ("done") output, through the same _build_response checks (decline, support,
        # scope, citation metadata) and _save as before, and only then are the verified deltas and done sent.
        # A rejected answer therefore still yields only the insufficient-context answer, whatever drafts
        # preceded it, and a failure still yields only the error event.
        generated_text = False
        try:
            async with aclosing(generator.generate_stream(ctx.query, ctx.generation_history, ctx.context,
                                                          **_with_note(_turn_note(ctx)))) as stream:
                async for event in stream:
                    if event[0] == "delta":
                        generated_text = True
                        if drafts and event[1]:                 # never an empty draft event
                            yield _line({"type": "draft", "text": event[1]})
                        continue
                    _, answer, cited, _info = event
                    if _repeats_earlier_answer(answer, ctx):
                        # The drafts already shown were provisional; the verified answer below replaces them.
                        logger.info("answer repeated an earlier answer of this session; generated once more")
                        answer, cited, _info = await generator.generate(ctx.query, ctx.generation_history,
                                                                        ctx.context, note=REPEAT_NOTE)
                    payload, answer, cited = _build_response(ctx, answer, cited, settings)
                    payload, answer = await _general_fallback(request, ctx, payload, answer)
                    await _save(request, ctx, answer, cited)
                    if generated_text:
                        for piece in _pieces(payload["answer"]):
                            yield _line({"type": "delta", "text": piece})
                    yield _line({**payload, "type": "done"})
                    return
            yield _error_line("internal")                      # stream ended without a final answer
        except LLMUnavailable:
            yield _error_line("llm_unavailable")
        except Exception:  # noqa: BLE001 - never leak internals into the stream
            logger.exception("streaming query failed")
            yield _error_line("internal")

    return StreamingResponse(events(), media_type="application/x-ndjson")


# ----------------------------------------------------------------- session routes
def tenant_history(request: Request, session_id: str) -> JSONResponse:
    """GET /api/v1/sessions/{id}/history when an Authorization header is present (see app.main)."""
    principal = _principal(request)                        # 401/403/503 - never falls back to legacy
    sid = _session_id(session_id)
    history = request.app.state.conversations.get_history(sid, principal.workspace_id)
    if not history.available:
        raise ApiError(503, "upstream_unavailable", reason="session store")
    if not history.exists:
        raise ApiError(404, "not_found", reason="unknown session for this workspace")
    body = SessionHistoryResponse(session_id=sid, turns=[SessionTurn(query=t.query, answer=t.answer)
                                                          for t in history.turns])
    return JSONResponse(body.model_dump(mode="json"))


def _pair_turns(messages, settings) -> list[Turn]:
    """Team 4C sends chronological {role, content} messages; keep complete user->assistant pairs."""
    turns, pending = [], None
    for message in messages:
        text = message.content.strip()
        if not text:
            continue
        if message.role == "user":
            pending = text
        elif pending is not None:
            turns.append(Turn(query=pending[:settings.max_query_length],
                              answer=text[:settings.max_answer_length]))
            pending = None
    return turns


@router.post("/api/v1/sessions/{session_id}/seed")
async def seed_session(session_id: str, request: Request, principal: ServicePrincipal = Depends(_principal)):
    sid = _session_id(session_id)
    body = await _session_body(request, SeedRequest)
    turns = _pair_turns(body.turns, request.app.state.settings)
    try:
        created, _ = await run_in_threadpool(request.app.state.conversations.seed_tenant_session,
                                             principal.workspace_id, sid, turns)
    except RedisError:
        raise ApiError(503, "upstream_unavailable", reason="session store") from None
    if not created:
        raise ApiError(409, "conflict", reason="session already exists; not overwritten")
    return JSONResponse(SeedResponse(session_id=sid, seeded=True, turn_count=len(turns)).model_dump(mode="json"))


@router.delete("/api/v1/sessions/{session_id}")
async def delete_session(session_id: str, request: Request, principal: ServicePrincipal = Depends(_principal)):
    sid = _session_id(session_id)
    try:
        deleted = await run_in_threadpool(request.app.state.conversations.delete_tenant_session,
                                          principal.workspace_id, sid)
    except RedisError:
        raise ApiError(503, "upstream_unavailable", reason="session store") from None
    return JSONResponse(DeleteSessionResponse(deleted=deleted).model_dump())
