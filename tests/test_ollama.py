"""Chat generation/startup regressions. Req 3.1, 3.5, 4.2–4.6; P13–14."""
import json
from unittest.mock import MagicMock
from uuid import uuid4

import httpx
import pytest

from app.core.config import Settings
from app.services.conversation import ConversationHistory, Turn
from app.services.ollama import OllamaChat, LLMUnavailable


def service(handler, **settings):
    return OllamaChat(Settings(_env_file=None, **settings), httpx.AsyncClient(
        base_url='http://ollama/', transport=httpx.MockTransport(handler)))


@pytest.mark.asyncio
async def test_existing_server_and_model_reused(monkeypatch):
    process = MagicMock()
    monkeypatch.setattr('app.services.ollama.subprocess.Popen', process)
    chat = service(lambda r: httpx.Response(200, json={'models':[{'name':'gemma3:1b'}]}))
    await chat.prepare()
    assert chat.status == 'ready'
    process.assert_not_called()
    await chat.close()


@pytest.mark.asyncio
async def test_missing_model_downloaded_once():
    calls = []
    def handler(request):
        calls.append(request.url.path)
        if request.url.path == '/api/tags':
            return httpx.Response(200, json={'models':[]})
        assert json.loads(request.content) == {'model':'gemma3:1b','stream':False}
        return httpx.Response(200, json={'status':'success'})
    chat = service(handler)
    await chat.prepare()
    assert chat.status == 'ready'
    assert calls == ['/api/tags','/api/pull']
    await chat.close()


@pytest.mark.asyncio
async def test_missing_server_starts_hidden_child_and_cleans_up(monkeypatch):
    process = MagicMock()
    process.poll.return_value = None
    spawn = MagicMock(return_value=process)
    monkeypatch.setattr('app.services.ollama.shutil.which', lambda name: 'ollama.exe')
    monkeypatch.setattr('app.services.ollama.subprocess.Popen', spawn)
    count = 0
    def handler(request):
        nonlocal count
        count += 1
        if count == 1:
            raise httpx.ConnectError('offline')
        return httpx.Response(200, json={'models':[{'name':'gemma3:1b'}]})
    chat = service(handler)
    await chat.prepare()
    assert chat.status == 'ready'
    assert spawn.call_args.args[0] == ['ollama.exe','serve']
    assert spawn.call_args.kwargs['env']['OLLAMA_HOST'] == 'localhost:11434'
    await chat.close()
    process.terminate.assert_called_once()


@pytest.mark.asyncio
async def test_remote_url_does_not_launch_or_pull(monkeypatch):
    spawn = MagicMock()
    monkeypatch.setattr('app.services.ollama.subprocess.Popen', spawn)
    def fail(request):
        raise httpx.ConnectError('secret-host')
    chat = service(fail, ollama_url='https://remote.example')
    await chat.prepare()
    assert chat.status == 'unavailable'
    assert 'secret-host' not in chat.detail
    spawn.assert_not_called()
    await chat.close()


@pytest.mark.asyncio
async def test_history_sent_as_messages_and_answer_returned():
    def handler(request):
        data = json.loads(request.content)
        assert data['model'] == 'gemma3:1b'
        assert data['stream'] is False
        assert data['messages'][-3:] == [
            {'role':'user','content':'My name is Ada.'},
            {'role':'assistant','content':'Hello Ada.'},
            {'role':'user','content':'What is my name?'}]
        return httpx.Response(200, json={'message':{'content':'Your name is Ada.'}})
    chat = service(handler)
    chat.status = 'ready'
    history = ConversationHistory(session_id=uuid4(), turns=[Turn(query='My name is Ada.', answer='Hello Ada.')])
    assert await chat.generate('What is my name?', history) == 'Your name is Ada.'
    await chat.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('failure', ['timeout', 'server', 'empty'])
async def test_generation_errors_safe(failure):
    def handler(request):
        if failure == 'timeout':
            raise httpx.ReadTimeout('secret-url')
        if failure == 'server':
            return httpx.Response(500, text='secret-url')
        return httpx.Response(200, json={'message':{'content':''}})
    chat = service(handler)
    chat.status = 'ready'
    with pytest.raises(LLMUnavailable) as error:
        await chat.generate('Hi', ConversationHistory(session_id=uuid4()))
    assert 'secret-url' not in str(error.value)
    await chat.close()
