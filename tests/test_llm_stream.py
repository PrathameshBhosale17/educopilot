"""P8: incremental answer extraction, provisional citations, generator streaming, Ollama stream lifecycle."""
import asyncio
import json

import httpx
import pytest

from app.core.config import Settings
from app.models.schemas import RetrievalResult
from app.services.conversation import ConversationHistory
from app.services.llm_generator import (INSUFFICIENT_CONTEXT, AnswerStreamExtractor, LLMGenerator,
                                        ProvisionalCitations)
from app.services.ollama import LLMUnavailable, OllamaChat
from tests._p8_support import FakeChat, answer_json

TRICKY = 'Line1\nTab\t"quoted" \\ back/slash é 😀 end [C1]'


def extract(raw, size):
    extractor = AnswerStreamExtractor()
    return "".join(extractor.feed(raw[i:i + size]) for i in range(0, len(raw), size))


@pytest.mark.parametrize("ensure_ascii", [True, False])
def test_extractor_decodes_answer_at_every_split(ensure_ascii):
    raw = json.dumps({"answer": TRICKY, "citations": ["C1"]}, ensure_ascii=ensure_ascii)
    for size in range(1, 12):
        assert extract(raw, size) == TRICKY
    for cut in range(len(raw)):                              # every two-piece split
        e = AnswerStreamExtractor()
        assert e.feed(raw[:cut]) + e.feed(raw[cut:]) == TRICKY


@pytest.mark.parametrize("raw, expected", [
    ('{"citations": ["C1", "C2"], "answer": "Hi [C1]"}', "Hi [C1]"),
    ('{"meta": {"a": "}", "b": [1, {"c": "]\\"x"}]}, "n": 12.5, "t": true, "answer": "ok"}', "ok"),
    ('  {"answer":"a","answer":"second ignored"}', "a"),
    ('Sure! Here is the answer: "x"', ""),                  # not JSON: nothing is emitted
    ('{"answer": "partial', "partial"),                     # incomplete stream
    ('{"answer": "a\\qb"}', "a"),                           # invalid escape stops output
    ('{"answer": "a\\ud83d"}', "a\ufffd"),                  # lone high surrogate
    ('{"answer": "a\\udc00b"}', "a\ufffdb"),                # lone low surrogate
    ('["answer", "x"]', ""),
    ('{"answer": 5}', ""),
])
def test_extractor_edge_cases(raw, expected):
    for size in (1, 3, len(raw) or 1):
        assert extract(raw, size) == expected
    assert '"answer"' not in extract(raw, 1)


def test_provisional_citations_renumber_split_labels():
    numbering = ProvisionalCitations({"C1", "C2"})
    out = "".join(numbering.feed(p) for p in ["See [C", "2] and [C1", "] then [x] and [C2]", " [C3] [unclosed"])
    out += numbering.flush()
    assert out == "See [1] and [2] then [x] and [1] [C3] [unclosed"


def chunks():
    return [RetrievalResult("d:0", "d", "Atlas stores documents", 0.9, {"title": "d.pdf"}),
            RetrievalResult("d:1", "d", "Bananas are yellow", 0.8, {"title": "d.pdf"})]


def generator(chat):
    return LLMGenerator(chat, Settings(_env_file=None))


async def collect(gen):
    return [event async for event in gen]


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [1, 2, 5, 1000])
async def test_stream_done_equals_non_streaming(size):
    raw = answer_json("Atlas [C2] and bananas [C1].", ["C2", "C1"])
    history = ConversationHistory(session_id="7f0b6f2e-2a76-4c8e-9a49-2d9a1f6f1c11")
    plain = await generator(FakeChat(raw)).generate("q", history, chunks())
    events = await collect(generator(FakeChat(raw, pieces=[raw[i:i + size] for i in range(0, len(raw), size)]))
                           .generate_stream("q", history, chunks()))
    assert [e[0] for e in events].count("done") == 1 and events[-1][0] == "done"
    assert events[-1][1:] == plain
    assert "".join(e[1] for e in events if e[0] == "delta") == "Atlas [1] and bananas [2]."


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", ["I cannot answer in JSON", '{"answer": "unfinished [C1', answer_json("x [C7]", ["C7"])])
async def test_stream_bad_output_ends_with_insufficient_context(raw):
    history = ConversationHistory(session_id="7f0b6f2e-2a76-4c8e-9a49-2d9a1f6f1c11")
    events = await collect(generator(FakeChat(raw, pieces=list(raw))).generate_stream("q", history, chunks()))
    assert events[-1][0] == "done" and events[-1][1] == INSUFFICIENT_CONTEXT and events[-1][2] == []
    assert "{" not in "".join(e[1] for e in events if e[0] == "delta")


@pytest.mark.asyncio
async def test_stream_without_chunks_never_calls_the_model():
    chat = FakeChat("x")
    history = ConversationHistory(session_id="7f0b6f2e-2a76-4c8e-9a49-2d9a1f6f1c11")
    assert await collect(generator(chat).generate_stream("q", history, [])) == [
        ("done", INSUFFICIENT_CONTEXT, [], {"omitted_chunks": 0, "omitted_turns": 0})]
    assert chat.calls == 0


@pytest.mark.asyncio
async def test_stream_failure_and_early_close_release_the_model_stream():
    raw = answer_json("Atlas [C1].", ["C1"])
    history = ConversationHistory(session_id="7f0b6f2e-2a76-4c8e-9a49-2d9a1f6f1c11")
    chat = FakeChat(raw, pieces=[raw[:8], raw[8:16], raw[16:]], fail_at=2)
    with pytest.raises(LLMUnavailable):
        await collect(generator(chat).generate_stream("q", history, chunks()))
    assert chat.closed == 1
    chat = FakeChat(raw, pieces=list(raw))
    stream = generator(chat).generate_stream("q", history, chunks())
    while (await stream.__anext__())[0] != "delta":
        pass
    await stream.aclose()                                     # client disconnected
    assert chat.closed == 1


# ----------------------------------------------------------------- OllamaChat.stream_messages
def ollama(handler, **settings):
    chat = OllamaChat(Settings(_env_file=None, ollama_enabled=False, **settings),
                      client=httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="http://ollama.test/"))
    chat.status = "ready"
    return chat


def lines(*pieces, done=True):
    out = [json.dumps({"message": {"content": p}, "done": False}) for p in pieces]
    if done:
        out.append(json.dumps({"message": {"content": ""}, "done": True}))
    return ("\n".join(out) + "\n").encode()


@pytest.mark.asyncio
async def test_ollama_stream_yields_pieces_and_releases_lock():
    seen = {}

    def handler(request):
        seen.update(json.loads(request.content))
        return httpx.Response(200, content=lines('{"ans', 'wer": "hi"}'))

    chat = ollama(handler)
    assert [p async for p in chat.stream_messages([{"role": "user", "content": "q"}], timeout=5)] == ['{"ans', 'wer": "hi"}']
    assert seen["stream"] is True and seen["options"]["temperature"] == 0 and not chat.lock.locked()
    stream = chat.stream_messages([{"role": "user", "content": "q"}], timeout=5)
    await stream.__anext__()
    await stream.aclose()
    assert not chat.lock.locked()


@pytest.mark.asyncio
@pytest.mark.parametrize("response", [
    httpx.Response(200, content=b'{"error": "model C:\\\\secret missing"}\n'),
    httpx.Response(500, content=b"boom"),
    httpx.Response(200, content=b"not json\n"),
])
async def test_ollama_stream_errors_are_generic_and_release_lock(response):
    chat = ollama(lambda request: response)
    with pytest.raises(LLMUnavailable) as info:
        [p async for p in chat.stream_messages([], timeout=5)]
    assert "secret" not in str(info.value) and not chat.lock.locked()


class SlowStream(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield lines("a", done=False)
        await asyncio.sleep(5)
        yield lines("b")


@pytest.mark.asyncio
async def test_ollama_stream_deadline_covers_the_whole_stream():
    chat = ollama(lambda request: httpx.Response(200, stream=SlowStream()))
    got = []
    with pytest.raises(LLMUnavailable):
        async for piece in chat.stream_messages([], timeout=0.3):
            got.append(piece)
    assert got == ["a"] and not chat.lock.locked()


@pytest.mark.asyncio
async def test_ollama_stream_refuses_when_not_ready():
    chat = ollama(lambda request: httpx.Response(200, content=lines("x")))
    chat.status = "unavailable"
    with pytest.raises(LLMUnavailable):
        [p async for p in chat.stream_messages([], timeout=5)]
