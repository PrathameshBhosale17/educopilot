"""Task 9 — isolated evaluation backend (scratchpad). Runs the REAL integrated app (app.main:app) in-process.
--patched applies the candidate follow-up rewrite by wrapping LLMGenerator.generate/generate_stream so that the
generator receives generation_query(query, history) — exactly the call-site change the candidate patch would make
in canonical_query. Without --patched it is the unmodified code. No project file is modified.
Usage: python ai_eval_server.py <port> [--patched]   (settings come from the process environment)
"""
import sys

sys.path.insert(0, r"D:\Accion-Project\integration")
sys.path.insert(0, r"<SCRATCH>\t9\ai")
import uvicorn

if "--patched" in sys.argv:
    import app.services.llm_generator as g
    from followup_rewrite import generation_query

    _orig_generate, _orig_stream = g.LLMGenerator.generate, g.LLMGenerator.generate_stream

    async def generate(self, query, history, chunks):
        return await _orig_generate(self, generation_query(query, history), history, chunks)

    async def generate_stream(self, query, history, chunks):
        async for event in _orig_stream(self, generation_query(query, history), history, chunks):
            yield event

    g.LLMGenerator.generate, g.LLMGenerator.generate_stream = generate, generate_stream
    print("PATCHED: follow-up rewrite active", flush=True)

if "--trace" in sys.argv:
    # Diagnostics for the isolated instance only: log the model's raw structured output and what each check decided.
    import json as _json
    import logging

    import app.services.llm_generator as g2
    logging.basicConfig(level=logging.INFO, format="%(name)s %(levelname)s %(message)s")
    _orig_finalize = g2.LLMGenerator._finalize

    def _finalize(self, answer, included):
        out = _orig_finalize(self, answer, included)
        print("TRACE " + _json.dumps({"raw": str(answer)[:600], "evidence_items": len(included),
                                      "finalize_withheld": out[0] == g2.INSUFFICIENT_CONTEXT, "cited": len(out[1])}, ensure_ascii=False), flush=True)
        return out

    g2.LLMGenerator._finalize = _finalize

from app.main import app  # noqa: E402

uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="info" if "--trace" in sys.argv else "warning")
