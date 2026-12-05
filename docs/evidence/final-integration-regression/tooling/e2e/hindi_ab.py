"""Task 8 — Hindi caption copying: current prompt vs two prompt additions, same request format/options/_finalize as
prompt_ab.py, on the four caption chunks verified in Task 4. Nothing in the project is modified.
Usage: python hindi_ab.py <task4_chunk_check.json> <out.json>"""
import difflib, json, re, sys
from types import SimpleNamespace
import httpx
sys.path.insert(0, r"D:\Accion-Project\integration")
from app.core.config import Settings
from app.services.llm_generator import SYSTEM, LLMGenerator
settings = Settings(_env_file=None, ollama_context_tokens=8192); gen = LLMGenerator(chat=None, settings=settings)
t4 = json.load(open(sys.argv[1], encoding="utf-8"))["cited"]
ev = [SimpleNamespace(text=c["text"], metadata={"source_type": "youtube", "title": "YouTube video bSrm9RXwBaI",
      "start_seconds": c["start"], "end_seconds": c["end"]}) for c in sorted(t4, key=lambda c: c["start"])]
VARIANTS = {"current": SYSTEM,
            "paraphrase": SYSTEM + " Write the answer in your own words, in complete sentences; evidence may be an automatic speech transcript, so do not copy it verbatim.",
            "paraphrase+same-language": SYSTEM + " Reply in the same language and script as the question (for a Hindi question, Hindi in Devanagari)."
            " Write the answer in your own words, in complete sentences; evidence may be an automatic speech transcript, so do not copy it verbatim."}
def call(system, q):
    items = [json.dumps({"citation": f"C{i}", "metadata": c.metadata, "text": c.text}, ensure_ascii=False) for i, c in enumerate(ev, 1)]
    msgs = [{"role": "system", "content": system}, {"role": "user", "content": "Evidence JSON:\n[" + ",".join(items) + "]\nQuestion:\n" + q}]
    fmt = {"type": "object", "properties": {"answer": {"type": "string"}, "citations": {"type": "array", "items": {"type": "string",
           "enum": [f"C{i}" for i in range(1, len(ev) + 1)]}}}, "required": ["answer", "citations"], "additionalProperties": False}
    r = httpx.post("http://127.0.0.1:11434/api/chat", json={"model": "llama3:latest", "messages": msgs, "format": fmt, "stream": False,
                   "options": {"num_predict": settings.ollama_max_tokens, "num_ctx": 8192, "temperature": 0}}, timeout=300)
    return gen._finalize(r.json()["message"]["content"], ev)
def copied(a):
    a = re.sub(r"\[\d+\]", "", a).strip()
    return round(max(difflib.SequenceMatcher(None, a, c.text).find_longest_match(0, len(a), 0, len(c.text)).size for c in ev) / max(1, len(a)), 2)
out = {}
for q in ["कॉपी कंस्ट्रक्टर क्या है?", "कॉपी कंस्ट्रक्टर का उपयोग क्यों किया जाता है?"]:
    for name, system in VARIANTS.items():
        a, c = call(system, q)
        out[f"{q} | {name}"] = {"answer": a, "citations": len(c), "devanagari": bool(re.search(r"[\u0900-\u097F]", a)), "longest_verbatim_share": copied(a)}
        print(q[:14], name, json.dumps(out[f"{q} | {name}"], ensure_ascii=False)[:260], flush=True)
json.dump(out, open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
