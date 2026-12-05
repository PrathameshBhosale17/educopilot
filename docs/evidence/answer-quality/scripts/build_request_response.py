"""Build sanitized request/response traces from the preserved trace JSONL files (no service calls).

For each selected case it reconstructs, in the real wire shapes:
  1. browser -> Next.js  POST /api/chat           (body shape only; no cookies/headers)
  2. Next.js -> backend  POST /api/v1/query/stream (body; Authorization header shown as <service JWT>)
  3. backend pipeline    retrieval -> evidence -> raw model JSON -> validation (from the trace)
  4. backend -> Next.js  final NDJSON "done" event (answer, citation times, retrieval_metadata)

Sanitization: session_id and the service JWT are placeholders; no user ids, emails, cookies or
connection strings exist in the inputs. Citation times come from `after_finalize.cited_times`
(the trace script's `final.citations` recorded a non-wire key and is null; see README).

Usage:  python build_request_response.py <traces_dir>   -> writes <traces_dir>/request_response_traces.json
"""
import json
import os
import sys

TRACES = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "traces")
WORKSPACE_ID = "6ae341d218df46d51df19597"
CONVERSATION_ID = "6affd4a74dc8f8d860b8bd01"
CASES = {  # label -> source file
    "LIVE-2": "live.jsonl", "LIVE-3": "live.jsonl", "LIVE-1": "live.jsonl",
    "A": "scope.jsonl", "B": "scope.jsonl", "C": "scope.jsonl", "D": "scope.jsonl",
    "LIVE-4": "scope.jsonl", "LIVE-4N": "scope.jsonl",
}


def load(name):
    with open(os.path.join(TRACES, name), encoding="utf-8") as f:
        return {r["label"].split()[0]: r for r in (json.loads(line) for line in f if line.startswith('{"label"'))}


def main():
    files = {name: load(name) for name in set(CASES.values())}
    out = {"note": "Sanitized reconstruction from preserved traces; placeholders in <angle brackets>.", "cases": []}
    for label, src in CASES.items():
        r = files[src][label]
        cfg = r.get("retrieval_config_sent", {"document_ids": ["6ae341db18df46d51df19599"]})  # live/controlled runs: video selected
        p = r["prepared"] or {}
        final = r["final"]
        out["cases"].append({
            "label": r["label"],
            "source_file": src,
            "1_browser_to_nextjs": {"method": "POST", "path": "/api/chat",
                                    "body": {"workspaceId": WORKSPACE_ID, "conversationId": CONVERSATION_ID,
                                             "messages": "<AI SDK UIMessage list; last user text = query>",
                                             "videoTimestamp": None}},
            "2_nextjs_to_backend": {"method": "POST", "path": "/api/v1/query/stream",
                                    "headers": {"Authorization": "Bearer <service JWT: aud=team4b-query, workspace_id=" + WORKSPACE_ID + ">"},
                                    "body": {"query": r["query"], "session_id": "<ragSessionId>", "retrieval_config": cfg}},
            "3_backend_pipeline": {
                "history_turns": r["history_turns"],
                "is_followup": r["is_followup"], "retrieval_query": r["retrieval_query"],
                "bm25_hits": len(r["bm25_top"]),
                "semantic_top5": [{"chunk_id": x["id"], "t": x["t"], "cosine": x["cos"]} for x in r["semantic_top"][:5]],
                "selected_top_k": [{"chunk_id": x["id"], "t": x["t"], "rrf_normalised": x["rrf_norm"]} for x in r["selected"]],
                "context_chunks": r["context_count"],
                "evidence_included": p.get("included"), "evidence_omitted": p.get("omitted"),
                "evidence_times": p.get("included_times"), "evidence_bytes": p.get("evidence_bytes"),
                "model_raw_json": r["model_raw"],
                "after_citation_mapping": r["after_finalize"],
                "validation": r.get("checks"),
            },
            "4_backend_done_event": {"type": "done", "answer": final["answer"],
                                     "source_attribution_times": r["after_finalize"]["cited_times"] if final["grounded"] else [],
                                     "retrieval_metadata": {"grounded": final["grounded"],
                                                            "chunks_retrieved": final["chunks_retrieved"],
                                                            "model": "llama3:latest", "search_mode": "hybrid"}},
        })
    dest = os.path.join(TRACES, "request_response_traces.json")
    with open(dest, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print("wrote", dest, "cases:", len(out["cases"]))


if __name__ == "__main__":
    main()
