"""Task 8 — offline A/B of Team 4AB's generation prompt (NO project code is modified).

Rebuilds LLMGenerator's exact request (system + history turns + "Evidence JSON ... Question"), sends it to the same
local Ollama model with the same options (temperature 0, num_ctx 8192, num_predict = settings default, JSON schema),
and judges every output with the generator's own `_finalize` rule (withheld = what production would show as
"not enough context"). Compares the current SYSTEM prompt with a minimally amended one.
Usage: python prompt_ab.py <task4_chunk_check.json> <out.json>
"""
import difflib, json, re, sys, time
from types import SimpleNamespace
import httpx

sys.path.insert(0, r"D:\Accion-Project\integration")
from app.core.config import Settings
from app.services.llm_generator import SYSTEM, LLMGenerator, INSUFFICIENT_CONTEXT
from app.api.ingest_v1 import extract_pdf_pages

CHUNKS_T4, OUT = sys.argv[1], sys.argv[2]
settings = Settings(_env_file=None, ollama_context_tokens=8192)
gen = LLMGenerator(chat=None, settings=settings)
ADDITION = (" Write the answer in your own words, in complete sentences, in the language of the question; evidence may be"
            " an automatic speech transcript, so do not copy it verbatim. When the question asks for more about an earlier"
            " answer, add supported details from the evidence that the earlier answer did not include, and never repeat an"
            " earlier answer. Every statement taken from evidence must carry its label, such as [C1].")
PROMPTS = {"current": SYSTEM, "proposed": SYSTEM + ADDITION}


def chunk(text, md):
    return SimpleNamespace(text=text, metadata=md)


def request(system, history, evidence, question):
    msgs = [{"role": "system", "content": system}]
    for q, a in history:
        msgs += [{"role": "user", "content": q}, {"role": "assistant", "content": a}]
    ev = [json.dumps({"citation": f"C{i}", "metadata": c.metadata, "text": c.text}, ensure_ascii=False) for i, c in enumerate(evidence, 1)]
    msgs.append({"role": "user", "content": "Evidence JSON:\n[" + ",".join(ev) + "]\nQuestion:\n" + question})
    fmt = {"type": "object", "properties": {"answer": {"type": "string"}, "citations": {"type": "array", "items": {
        "type": "string", "enum": [f"C{i}" for i in range(1, len(evidence) + 1)]}}}, "required": ["answer", "citations"],
        "additionalProperties": False}
    t0 = time.time()
    r = httpx.post("http://127.0.0.1:11434/api/chat", json={"model": "llama3:latest", "messages": msgs, "format": fmt, "stream": False,
                   "options": {"num_predict": settings.ollama_max_tokens, "num_ctx": 8192, "temperature": 0}}, timeout=300)
    raw = r.json()["message"]["content"]
    answer, cited = gen._finalize(raw, evidence)
    return raw, answer, cited, round(time.time() - t0, 1)


def longest_copied(answer, evidence):
    a = re.sub(r"\[\d+\]", "", answer).strip()
    best = 0
    for c in evidence:
        m = difflib.SequenceMatcher(None, a, c.text).find_longest_match(0, len(a), 0, len(c.text))
        best = max(best, m.size)
    return round(best / max(1, len(a)), 2)


# Experiment 1 — follow-up repetition (sample-course-notes.pdf, as in core-rag.spec.ts)
pages = extract_pdf_pages(open(r"D:\Accion-Project\integration\team4c\tests\fixtures\sample-course-notes.pdf", "rb").read())
pdf_ev = [chunk(t, {"source_type": "pdf", "title": "sample-course-notes.pdf", "page_number": p}) for p, t in pages]
first_q = "What is this document about?"
# Experiment 2/3 — Hindi lecture captions (the exact chunks verified in Task 4)
t4 = json.load(open(CHUNKS_T4, encoding="utf-8"))["cited"]
yt_ev = [chunk(c["text"], {"source_type": "youtube", "title": "YouTube video bSrm9RXwBaI", "start_seconds": c["start"], "end_seconds": c["end"]})
         for c in sorted(t4, key=lambda c: c["start"])]

results = {"addition": ADDITION, "model": "llama3:latest", "options": {"temperature": 0, "num_ctx": 8192, "num_predict": settings.ollama_max_tokens}, "experiments": {}}
for name, system in PROMPTS.items():
    r1 = {}
    raw1, a1, c1, s1 = request(system, [], pdf_ev, first_q)
    hist_answer = re.sub(r"\s*\[\d+\]", "", a1).strip()
    raw2, a2, c2, s2 = request(system, [(first_q, hist_answer)], pdf_ev, "Can you say more about that?")
    r1 = {"first": a1, "followup": a2, "followup_identical_to_first": a2 == a1,
          "similarity": round(difflib.SequenceMatcher(None, a1, a2).ratio(), 2), "followup_withheld": a2 == INSUFFICIENT_CONTEXT,
          "followup_citations": len(c2), "seconds": [s1, s2]}
    raw3, a3, c3, s3 = request(system, [], yt_ev, "कॉपी कंस्ट्रक्टर क्या है?")
    r2 = {"answer": a3, "withheld": a3 == INSUFFICIENT_CONTEXT, "citations": len(c3), "longest_verbatim_share": longest_copied(a3, yt_ev),
          "raw_has_labels": bool(re.search(r"\[C\d+\]", raw3)), "seconds": s3}
    raw4, a4, c4, s4 = request(system, [], yt_ev, "What does the lecture say about the copy constructor?")
    r3 = {"answer": a4, "withheld": a4 == INSUFFICIENT_CONTEXT, "citations": len(c4), "raw": raw4[:400], "seconds": s4}
    results["experiments"][name] = {"1_followup": r1, "2_hindi_question": r2, "3_english_question_on_hindi_captions": r3}
    print(name, json.dumps(results["experiments"][name], ensure_ascii=False)[:900], flush=True)
json.dump(results, open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
