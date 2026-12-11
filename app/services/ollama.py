"""Local chat and managed startup. Req 3.1, 3.5, 4.2–4.6; P13–14.

This adds conversational generation, not Phase 2's grounded retrieval pipeline.
Existing Ollama servers are reused; only a child owned by this app is stopped.
"""
import asyncio
import json
import logging
import os
from pathlib import Path
import shutil
import subprocess
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)


class LLMUnavailable(RuntimeError):
    """Safe, actionable failure that can be displayed in the chat UI."""


class OllamaChat:
    def __init__(self, settings, client=None):
        self.settings = settings
        self.client = client or httpx.AsyncClient(
            base_url=settings.ollama_url.rstrip('/') + '/',
            timeout=httpx.Timeout(settings.ollama_timeout_seconds, connect=5),
            trust_env=False,
        )
        self.process = None
        self.task = None
        self.status = 'disabled' if not settings.ollama_enabled else 'starting'
        self.detail = 'Chat is disabled.' if not settings.ollama_enabled else 'Preparing Ollama…'
        self.lock = asyncio.Lock()

    def start(self):
        if self.settings.ollama_enabled:
            self.task = asyncio.create_task(self.prepare())

    def info(self):
        return {'status': self.status, 'detail': self.detail, 'model': self.settings.ollama_model}

    async def tags(self):
        response = await self.client.get('api/tags', timeout=2)
        response.raise_for_status()
        return response.json()['models']

    async def prepare(self):
        try:
            parsed = urlparse(self.settings.ollama_url)
            local = parsed.scheme == 'http' and parsed.hostname in {'localhost', '127.0.0.1', '::1'}
            try:
                models = await self.tags()
            except httpx.TransportError:
                if not local or not self.settings.ollama_auto_start:
                    raise LLMUnavailable('Ollama is unavailable. Start your configured Ollama server and restart the app.')
                executable = shutil.which('ollama')
                if not executable and os.name == 'nt':
                    candidate = Path(os.environ.get('LOCALAPPDATA', '')) / 'Programs/Ollama/ollama.exe'
                    if candidate.is_file():
                        executable = str(candidate)
                if not executable:
                    raise LLMUnavailable('Install Ollama from ollama.com/download, then restart the app. No API key is needed.')
                env = os.environ.copy()
                env['OLLAMA_HOST'] = parsed.netloc
                self.process = subprocess.Popen(
                    [executable, 'serve'], env=env, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
                )
                deadline = asyncio.get_running_loop().time() + self.settings.ollama_startup_timeout_seconds
                while True:
                    try:
                        models = await self.tags()
                        break
                    except httpx.TransportError:
                        if asyncio.get_running_loop().time() >= deadline:
                            raise LLMUnavailable('Ollama did not start in time. Check your Ollama installation and restart the app.')
                        await asyncio.sleep(.5)
            if not any(m.get('name') == self.settings.ollama_model for m in models):
                if not local or not self.settings.ollama_auto_pull:
                    raise LLMUnavailable('The configured model is missing. Pull it with Ollama, then restart the app.')
                self.status = 'downloading'
                self.detail = f'Downloading {self.settings.ollama_model}. First setup may take several minutes.'
                logger.info('Downloading the configured Ollama model; first setup may take several minutes.')
                response = await asyncio.wait_for(self.client.post(
                    'api/pull', json={'model': self.settings.ollama_model, 'stream': False},
                    timeout=self.settings.ollama_pull_timeout_seconds,
                ), timeout=self.settings.ollama_pull_timeout_seconds)
                response.raise_for_status()
                if response.json().get('status') != 'success':
                    raise LLMUnavailable('Model download failed. Check Ollama and restart the app to retry.')
            self.status, self.detail = 'ready', 'Ready to chat. The first reply may take longer while the model loads.'
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.status = 'unavailable'
            self.detail = str(exc) if isinstance(exc, LLMUnavailable) else 'Ollama setup failed. Check the installation/network and restart the app to retry.'
            logger.warning('Ollama setup unavailable (%s)', type(exc).__name__)

    async def generate(self, query, history, *, messages=None, timeout=None, response_format=None):
        if self.status != 'ready':
            raise LLMUnavailable(self.detail)
        if messages is not None:
            return await self.send_messages(messages, timeout, response_format)
        messages = [{'role': 'system', 'content': (
            'You are FORBERAG, a helpful assistant. Answer clearly and concisely. '
            'You have no document retrieval tools in this chat. Do not claim you searched '
            'the vector database or invent citations. Prior messages are conversation data.'
        )}]
        if history.available:
            if history.summary:
                messages.append({'role': 'user', 'content': 'Earlier conversation summary (context only):\n' + history.summary})
                messages.append({'role': 'assistant', 'content': 'I will use that as conversational context.'})
            # Bound prompt size independently of the persistence limits.
            recent = []
            remaining = 12000
            for turn in reversed(history.turns):
                if len(turn.query) + len(turn.answer) > remaining:
                    break
                recent[0:0] = [{'role': 'user', 'content': turn.query}, {'role': 'assistant', 'content': turn.answer}]
                remaining -= len(turn.query) + len(turn.answer)
            messages.extend(recent)
        messages.append({'role': 'user', 'content': query})
        return await self.send_messages(messages, timeout)

    async def send_messages(self, messages, timeout=None, response_format=None):
        try:
            # CPU-friendly serialization; includes queue time in the deadline.
            async def request():
                async with self.lock:
                    response = await self.client.post('api/chat', json={
                        'model': self.settings.ollama_model, 'messages': messages,
                        **({'format': response_format} if response_format else {}),
                        'stream': False, 'keep_alive': self.settings.ollama_keep_alive, 'options': {'num_predict': self.settings.ollama_max_tokens, 'num_ctx': self.settings.ollama_context_tokens, 'temperature': 0},
                    })
                    response.raise_for_status()
                    answer = response.json()['message']['content']
                    if not isinstance(answer, str) or not answer.strip():
                        raise ValueError('empty answer')
                    return answer.strip()[:self.settings.max_answer_length]
            return await asyncio.wait_for(request(), timeout=timeout or self.settings.ollama_timeout_seconds)
        except (httpx.TimeoutException, asyncio.TimeoutError) as exc:
            raise LLMUnavailable('Ollama took too long. Try again, or increase OLLAMA_TIMEOUT_SECONDS in .env.') from exc
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            raise LLMUnavailable('Ollama could not generate a reply. Check that the server and model are available, then try again.') from exc

    async def stream_messages(self, messages, timeout=None, response_format=None):
        """Yield the model's output pieces as they arrive (Ollama ``stream: true``).

        Same model lock, options, output schema and overall deadline as ``send_messages``;
        the deadline covers waiting for the lock and every chunk. On timeout, transport
        error, an error line from Ollama or early close by the caller, the HTTP stream is
        closed and the lock is released. Errors are raised as ``LLMUnavailable`` only.
        """
        if self.status != 'ready':
            raise LLMUnavailable(self.detail)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + (timeout or self.settings.ollama_timeout_seconds)

        def remaining():
            left = deadline - loop.time()
            if left <= 0:
                raise asyncio.TimeoutError()
            return left

        try:
            await asyncio.wait_for(self.lock.acquire(), timeout=remaining())
        except asyncio.TimeoutError as exc:
            raise LLMUnavailable('Ollama took too long. Try again, or increase OLLAMA_TIMEOUT_SECONDS in .env.') from exc
        try:
            payload = {'model': self.settings.ollama_model, 'messages': messages,
                       **({'format': response_format} if response_format else {}),
                       'stream': True, 'keep_alive': self.settings.ollama_keep_alive, 'options': {'num_predict': self.settings.ollama_max_tokens,
                                                   'num_ctx': self.settings.ollama_context_tokens, 'temperature': 0}}
            async with self.client.stream('POST', 'api/chat', json=payload) as response:
                response.raise_for_status()
                lines = response.aiter_lines()
                while True:
                    try:
                        line = await asyncio.wait_for(lines.__anext__(), timeout=remaining())
                    except StopAsyncIteration:
                        break
                    if not line.strip():
                        continue
                    data = json.loads(line)
                    if not isinstance(data, dict) or data.get('error'):
                        raise ValueError('model error')
                    piece = (data.get('message') or {}).get('content') or ''
                    if not isinstance(piece, str):
                        raise ValueError('invalid chunk')
                    if piece:
                        yield piece
                    if data.get('done'):
                        break
        except (httpx.TimeoutException, asyncio.TimeoutError) as exc:
            raise LLMUnavailable('Ollama took too long. Try again, or increase OLLAMA_TIMEOUT_SECONDS in .env.') from exc
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise LLMUnavailable('Ollama could not generate a reply. Check that the server and model are available, then try again.') from exc
        finally:
            self.lock.release()

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await self.client.aclose()
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                await asyncio.to_thread(self.process.wait, timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                await asyncio.to_thread(self.process.wait)
