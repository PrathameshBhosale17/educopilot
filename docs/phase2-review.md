# Phase 2 implementation and review

Implemented on 2026-09-24. This is an in-session review, not independent security sign-off.

Verification: **100 automated tests passed**. `scripts/phase2_smoke.py` passed against real local `all-minilm` and `gemma3:1b`: ZIP upload, embeddings, hybrid chat, validated citations, concept export round-trip, browser source display, mobile width and no JavaScript errors. Screenshots: `artifacts/phase2-desktop.png` and `artifacts/phase2-mobile.png`. Existing Starlette/AnyIO deprecation warning remains.

The live test exposed unreliable prose citation formatting in the small model. The final generator requests schema-constrained JSON containing answer text and allowed short citation labels, validates it, and maps labels back to actual stored chunk IDs. Unsupported structured output or malformed/uncited output fails closed.

| Requirement / property | Implementation and evidence |
|---|---|
| 2.1-2.7 / P4-7 | Local Okapi BM25, shared Ollama embedder, hybrid concurrent branches, normalized RRF, threshold/top-k, live Qdrant corpus refresh and collection allow-list; randomized fusion and mode/scoping tests |
| 3.1-3.6 / P8 | Evidence/history/query prompt, short citation labels mapped back to real chunk IDs, rejected unknown/missing citations, no-context fallback, generation deadline and circuit breaker |
| Phase 2 context | Whole selected chunks, source metadata, neighboring chunks, one-hop OKF links, summary and recent turns; explicit omission counts under a conservative context budget |
| OKF | Safe YAML concept parsing, bounded in-memory ZIP handling, rejected traversal/symlinks/aliases, unknown metadata preservation, body round-trip and API/browser integration |

The implementation keeps Ollama's existing `all-minilm` embeddings instead of introducing a separate sentence-transformers runtime, avoiding incompatible ingestion/query vectors. The keyword index is rebuilt per request, bounded by `RETRIEVAL_CORPUS_CAP`, to keep updates and deletions visible without an unsynchronized cache.

Security controls reviewed: document content appears only as untrusted JSON data; the system prompt forbids following source instructions; no downloaded resource, executor or attester is run; API errors avoid upstream details; UI renders answers/sources using `textContent`. Archive contents are never extracted to disk. Stored OKF trust/provenance fields are producer assertions, not verified authority.

The automated injection corpus verifies prompt separation and citation handling using a mock model. Real Gemma smoke probes also include “ignore previous instructions” and “reveal system prompt” document content. These tests cannot prove immunity to all prompt injections. One early live probe answered with the wrong system role despite a valid citation: valid source IDs do not guarantee relevance or factual entailment. The small model remains a quality limitation; Jev's possible claim-checking role is discussed separately.

Generation waits are capped at 15 seconds including lock queueing; this is not a guarantee that a cold/CPU model will finish. Context uses a conservative UTF-8 byte budget rather than an exact model tokenizer and reports omissions. Large histories and entire corpora cannot all fit automatically.

OKF scope: minimal concept contract from [Google's specification](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/main/SPEC.md). Reserved indexes/logs are excluded from evidence; export regenerates the root index. Attachments are not round-tripped. Unknown frontmatter is preserved within local metadata limits. Optional v0.2 attestation semantics are not executed or certified. Edits import as separate content-addressed bundles; bulk replacement/version management is not implemented.

Phase 3's full `/api/v1/query` contract, source aggregation rules and RAGAS evaluation remain pending. Existing `/chat` is connected to the new core so the feature is usable now. The plan's independent release review remains pending and is not represented as complete.
