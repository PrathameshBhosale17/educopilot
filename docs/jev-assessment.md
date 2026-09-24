# Jev assessment for Atlas

Reviewed 2026-09-24 against [TypeSafe's introduction](https://docs.typesafe.ai/introduction), [model reference](https://docs.typesafe.ai/models), [RAG passage classification cookbook](https://docs.typesafe.ai/cookbooks/classifying_rag_passages), and [citation checking cookbook](https://docs.typesafe.ai/cookbooks/citation_check).

Jev returns typed decisions and scores. Ollama should continue writing the answer. The strongest insertion point here is **after hybrid retrieval and before prompt assembly**: judge which retrieved passages provide relevant evidence and which contain conflicting facts or model-directed instructions. This is a proposed improvement, not a measured result for Atlas.

| Integration point | Potential value | Validation needed |
|---|---|---|
| Between `HybridRetriever` and `LLMGenerator` | Rerank/filter evidence; reduce irrelevant context consuming the window | Recall and answer accuracy against a labeled local corpus |
| After generation | Check whether cited passages support each answer claim | False accepts and false rejects; comparison with human judgments |
| Before retrieval | Route intent or choose a collection from an application-owned allow-list | Routing errors, latency and whether routing beats the simple hybrid default |

Start with an offline reranking experiment, followed by claim-support evaluation. Citation ID validation already exists, but it cannot establish that a sentence is entailed by its source. Keep deterministic collection authorization and request limits in application code; a model score must never override them.

Jev is a hosted API, not the free local OKF format. The official model page currently lists **$0.042 per million input tokens**, with no output-token charge. Integration would require a TypeSafe API key and transmit selected query/document content to that service. No Jev dependency, key, network call or paid integration was added by this change. The free Ollama/BM25/Qdrant path remains fully usable.

An optional implementation should default off, use a pinned model, set a short timeout, retain the existing retrieval order if the service fails, and measure quality/cost before enabling. No founder attribution is needed to evaluate the technical fit; the verified product is TypeSafe's Jev.
