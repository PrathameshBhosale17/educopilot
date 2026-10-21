# LAYA in FORBERAG

Source: [NandhaKishorM/laya](https://github.com/NandhaKishorM/laya), pinned to `laya==0.4.7` in `requirements-laya.txt`. The project provides a local Python `Router`, a batched `predict_batch` API, and typed `noul` decisions. Its README says the first inference downloads weights, so local installation and a model cache are required.

## Decision placement

```text
question → BM25 + Qdrant → rank fusion + threshold → candidate shortlist
         → LAYA relevance decisions → selected passages → neighbor/OKF expansion
         → bounded Ollama prompt → citation ID validation → answer
```

The decision layer runs only for chat, after collection scoping and score thresholding. The shortlist is bounded to `min(top_k * 3, top_k_max)`. LAYA sees a bounded question and passage excerpt, and returns one yes/no relevance probability per candidate. Passages are ordered by this score, with baseline order breaking ties. The code does not interpret these scores as proof of citation support or as calibrated probabilities for this corpus. It does not let LAYA choose collections, bypass filters, or change the generator's citation allow-list.

The model is optional because PyTorch and checkpoint weights are large. An unavailable package, inference error, busy worker, or timeout uses baseline retrieval. One inference worker prevents unbounded parallel model calls; a timed-out call may continue in that worker and be reused once finished. Startup does not block on a checkpoint download.

## Measuring impact

The UI displays the baseline and selected chunk IDs, decision time, and candidate scores for each chat request. It lets a reviewer mark candidate passages relevant to that question and calculates **precision@k** for each selection. This is a local, per-question assessment. A passage is relevant only if it contains facts that help answer the question; a high LAYA score alone does not make it relevant. The labels are not persisted, and an unjudged checkbox is treated as irrelevant once a reviewer starts judging.

For a real go/no-go decision, collect a representative labeled question set covering normal questions, follow-ups, multilingual questions, near-duplicate passages, conflicting documents, empty context, and instructions embedded in documents. Compare precision@k and recall@k at the same `k`, citation correctness, answer correctness, insufficient-context behavior, and end-to-end latency. Count both wins and regressions. Keep the baseline path available until this evaluation shows a net benefit for the actual corpus. The current tests exercise ranking, fallback, timeout, and insertion order with controlled LAYA responses; they do not establish a real-model quality gain.

## Operational limits

- LAYA is a typed decision model, not a text generator. Ollama remains responsible for answers.
- The relevance prompt uses only the first 1,500 characters of each passage and first 1,000 characters of the retrieval query. A fact past that excerpt may be missed.
- LAYA can replace baseline passages, including the top passage. If its judgment is wrong, retrieval quality can regress. Use the panel's relevance labels across representative questions to decide whether to keep it enabled.
- Citation validation checks that cited IDs were supplied; it does not prove that each answer claim is supported. Human review or a separately validated claim checker is still needed.
- A first checkpoint download or CPU inference can exceed the 20-second default timeout. Raise `LAYA_TIMEOUT_SECONDS` (up to 60) based on measured hardware latency.

On this Windows workspace, the live two-passage smoke check returned `0.2342` for the directly relevant passage and `0.0017` for an unrelated passage. With `top_k=1` and the unrelated passage first in baseline retrieval, LAYA selected the relevant passage. The checkpoint emitted a warning that one temperature value was clamped and its affected confidence is uncalibrated. These two examples confirm the response shape and one sensible ordering; they are not a quality benchmark.
