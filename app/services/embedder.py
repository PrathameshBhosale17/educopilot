"""Reuse ingestion's local embedding model and dimensions. Req 2.1."""
from app.api.ingestion import embed
import httpx
from app.services.ollama import LLMUnavailable


class Embedder:
    def __init__(self, settings):
        self.settings = settings

    async def encode(self, query):
        try:
            return (await embed([query], self.settings))[0]
        except (httpx.HTTPError, KeyError, TypeError, ValueError) as exc:
            raise LLMUnavailable('Query embedding failed. Check Ollama, EMBEDDING_MODEL and VECTOR_SIZE.') from exc
