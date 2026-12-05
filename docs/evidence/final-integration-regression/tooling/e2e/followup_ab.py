"""Task 8 — follow-up repetition: does an explicit follow-up question (an integration-layer lever: DF-01 already
detects vague follow-ups) stop llama3 repeating its previous answer? Same request format/options/_finalize as
prompt_ab.py. Nothing in the project is modified. Usage: python followup_ab.py <out.json>"""
import difflib, json, re, sys, time
from types import SimpleNamespace
import httpx
sys.path.insert(0, r"D:\Accion-Project\integration")
from app.core.config import Settings
from app.services.llm_generator import SYSTEM, LLMGenerator
from app.api.ingest_v1 import extract_pdf_pages
from app.api.canonical_query import _is_followup
settings = Settings(_env_file=None, ollama_context_tokens=8192); gen = LLMGenerator(chat=None, settings=settings)
ADD = (" When the question asks for more about an earlier answer, add supported details from the evidence that the earlier"
       " answer did not include, and never repeat an earlier answer.")
pages = extract_pdf_pages(open(r"D:\Accion-Project\integration\team4c\tests\fixtures\sample-course-notes.pdf", "rb").read())
ev = [SimpleNamespace(text=t, metadata={"source_type": "pdf", "title": "sample-course-notes.pdf", "page_number": p}) for p, t in pages]
def call(system, history, q):
    msgs = [{"role": "system", "content": system}]
    for hq, ha in history: msgs += [{"role": "user", "content": hq}, {"role": "assistant", "content": ha}]
    items = [json.dumps({"citation": f"C{i}", "metadata": c.metadata, "text": c.text}, ensure_ascii=False) for i, c in enumerate(ev, 1)]
    msgs.append({"role": "user", "content": "Evidence JSON:\n[" + ",".join(items) + "]\nQuestion:\n" + q})
    fmt = {"type": "object", "properties": {"answer": {"type": "string"}, "citations": {"type": "array", "items": {"type": "string",
           "enum": [f"C{i}" for i in range(1, len(ev) + 1)]}}}, "required": ["answer", "citations"], "additionalProperties": False}
    r = httpx.post("http://127.0.0.1:11434/api/chat", json={"model": "llama3:latest", "messages": msgs, "format": fmt, "stream": False,
                   "options": {"num_predict": settings.ollama_max_tokens, "num_ctx": 8192, "temperature": 0}}, timeout=300)
    return gen._finalize(r.json()["message"]["content"], ev)
Q1, F = "What is this document about?", "Can you say more about that?"
explicit = (F + f'\n(Follow-up to the previous question "{Q1}". Give additional details from the evidence that the previous'
            " answer did not mention.)")
out = {"is_followup_detected_by_DF01": _is_followup(F), "variants": {}}
for label, system, q in [("current prompt, original follow-up", SYSTEM, F), ("current prompt, explicit follow-up", SYSTEM, explicit),
                         ("proposed prompt, explicit follow-up", SYSTEM + ADD, explicit)]:
    a1, _ = call(system, [], Q1)
    a2, c2 = call(system, [(Q1, re.sub(r"\s*\[\d+\]", "", a1).strip())], q)
    out["variants"][label] = {"first": a1, "followup": a2, "similarity": round(difflib.SequenceMatcher(None, a1, a2).ratio(), 2),
                              "mentions_new_detail": bool(re.search(r"batch|multiprogramming|real-time|distributed|wait for each other", a2, re.I)),
                              "followup_citations": len(c2)}
    print(label, json.dumps(out["variants"][label])[:600], flush=True)
json.dump(out, open(sys.argv[1], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
