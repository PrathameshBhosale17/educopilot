"""Free local Okapi BM25 keyword ranking. Req 2.1; properties 4-7."""
import re
from dataclasses import replace

from rank_bm25 import BM25Okapi


def tokenize(text):
    return re.findall(r"\w+", text.casefold())


class BM25Index:
    def __init__(self, chunks):
        self.chunks = chunks
        self.tokens = [tokenize(c.text + ' ' + str(c.metadata.get('okf_frontmatter', {}))) for c in chunks]
        self.index = BM25Okapi(self.tokens) if any(self.tokens) else None

    def search(self, query, top_k):
        tokens = tokenize(query)
        if not self.index or not tokens:
            return []
        scores = self.index.get_scores(tokens)
        # Okapi IDF can be zero/negative in tiny corpora. Require lexical
        # overlap, then use rank normalization rather than clipping raw IDF.
        matches = [i for i, words in enumerate(self.tokens) if set(tokens).intersection(words)]
        matches.sort(key=lambda i: (-float(scores[i]), self.chunks[i].chunk_id))
        return [replace(self.chunks[i], score=1 / (rank + 1))
                for rank, i in enumerate(matches[:top_k])]
