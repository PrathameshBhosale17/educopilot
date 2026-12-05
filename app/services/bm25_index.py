"""Free local Okapi BM25 keyword ranking. Req 2.1; properties 4-7.

Two additions for lectures in Indian languages (Team 4C fix, 2026-12-04):

* Indic words are kept whole (``tokenize``): Python's ``\\w`` does not match vowel signs or viramas, so
  "एब्स्ट्रैक्शन" used to fall apart into single consonants (benchmark finding MD-2).
* Cross-script phonetic keys: Hindi lecture captions write English technical terms in Devanagari
  ("एब्स्ट्रैक्शन" = abstraction, "इंस्टेंस" = instance, "स्कीमा" = schema). An English question shares
  no token with them, so keyword search could not find the part of the lecture that answers it. Each
  Devanagari word of a chunk and each Latin word of the query is reduced to the same consonant skeleton
  (``b-s-t-r-k-s-n`` for both spellings of "abstraction"); matching skeletons count as a keyword match.
  The reverse direction (a Devanagari question against Latin text) uses a separate key prefix, so two
  words in the SAME script never match through a key: English documents rank exactly as before.

Question words ("what", "is", "explain", ...) are ignored in the query: in a transcript with few Latin
words they are rare, so BM25 weighted them above the actual topic word.
"""
import re
from dataclasses import replace

from rank_bm25 import BM25Okapi

# Letters, digits and the Indic blocks (Devanagari .. Sinhala) including their combining vowel signs and
# viramas; the Devanagari danda/double danda (U+0964/U+0965) are punctuation and split words.
_WORD = re.compile(r"(?:\w|[ऀ-ॣ०-෿])+")
_DEVANAGARI_WORD = re.compile(r"[ऀ-ॣ०-ॿ]+")
_LATIN_WORD = re.compile(r"[A-Za-z]+")

# Question/instruction words that never name what is being asked about (query side only).
QUERY_STOPWORDS = frozenset("""
a an the is are was were be been am do does did of in on at to for from by with about into and or not no
what which who whom whose when where why how whats what's tell me us you your please give show explain
define describe definition meaning mean means say says said can could would should will shall may might
there here this that these those it its they them their between difference
क्या है हैं कैसे क्यों कौन किस का की के को में से पर और बताइए बताओ समझाइए समझाओ
""".split())

MIN_KEY_LENGTH = 3
_LATIN_TO_DEVANAGARI = "~"      # key of a Latin query word, matched against Devanagari chunk words
_DEVANAGARI_TO_LATIN = "^"      # key of a Devanagari query word, matched against Latin chunk words

# Devanagari consonants -> a coarse Latin consonant class; vowels, matras, virama and nukta are dropped.
_DEVANAGARI_KEY = {
    **dict.fromkeys("कखक़ख़", "k"), **dict.fromkeys("गघग़", "g"), **dict.fromkeys("चछ", "c"),
    **dict.fromkeys("जझज़", "j"), **dict.fromkeys("टठतथ", "t"), **dict.fromkeys("डढदधड़ढ़", "d"),
    **dict.fromkeys("ङञणनंँ", "n"), "प": "p", **dict.fromkeys("फफ़", "f"), **dict.fromkeys("बभ", "b"),
    "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", **dict.fromkeys("शषस", "s"),
}
# English spelling -> the same classes (applied in order, before vowels are dropped).
_LATIN_RULES = (("tion", "shn"), ("sion", "shn"), ("sch", "sk"), ("ph", "f"), ("ck", "k"), ("qu", "kv"),
                ("x", "ks"), ("ch", "c"), ("sh", "s"), ("th", "t"), ("wh", "v"), ("w", "v"), ("z", "j"),
                ("gh", "g"))
_REPEAT = re.compile(r"(.)\1+")


def tokenize(text):
    return _WORD.findall(text.casefold())


def devanagari_key(word: str) -> str:
    """Consonant skeleton of a Devanagari word ("एब्स्ट्रैक्शन" -> "bstrksn")."""
    return _REPEAT.sub(r"\1", "".join(_DEVANAGARI_KEY.get(ch, "") for ch in word))


def latin_key(word: str) -> str:
    """Consonant skeleton of an English word, in the same classes ("abstraction" -> "bstrksn")."""
    w = word.lower()
    for old, new in _LATIN_RULES:
        w = w.replace(old, new)
    w = re.sub(r"c(?=[eiy])", "s", w)
    w = re.sub(r"g(?=[ei])", "j", w)
    w = re.sub(r"[aeiouyh]", "", w.replace("c", "k"))
    return _REPEAT.sub(r"\1", w)


def _keys(words, key, prefix):
    return [prefix + k for k in (key(w) for w in words) if len(k) >= MIN_KEY_LENGTH]


def chunk_tokens(text: str) -> list[str]:
    """Index tokens of a chunk: its words plus cross-script keys of its Devanagari and Latin words."""
    return (tokenize(text)
            + _keys(_DEVANAGARI_WORD.findall(text), devanagari_key, _LATIN_TO_DEVANAGARI)
            + _keys(_LATIN_WORD.findall(text), latin_key, _DEVANAGARI_TO_LATIN))


_SUFFIX = re.compile(r"(?<=[a-z]{4})(?:ions|ion|(?<![su])s)$")


def stem(word: str) -> str:
    """A light English stem for query words: "abstraction" -> "abstract", "tables" -> "table"."""
    return _SUFFIX.sub("", word)


def query_tokens(query: str) -> list[str]:
    """Search tokens of a query: its topic words (question words dropped unless nothing else is left),
    their light stems ("abstraction" also finds "abstract"), and cross-script keys of both."""
    words = tokenize(query)
    topic = [w for w in words if w not in QUERY_STOPWORDS] or words
    stems = [s for s in (stem(w) for w in topic if _LATIN_WORD.fullmatch(w)) if s not in topic]
    topic = topic + list(dict.fromkeys(stems))
    latin = [w for w in topic if _LATIN_WORD.fullmatch(w)]
    devanagari = [w for w in topic if _DEVANAGARI_WORD.fullmatch(w)]
    return (topic + _keys(latin, latin_key, _LATIN_TO_DEVANAGARI)
            + _keys(devanagari, devanagari_key, _DEVANAGARI_TO_LATIN))


class BM25Index:
    def __init__(self, chunks):
        self.chunks = chunks
        self.tokens = [chunk_tokens(c.text + ' ' + str(c.metadata.get('okf_frontmatter', {}))) for c in chunks]
        self.index = BM25Okapi(self.tokens) if any(self.tokens) else None

    def search(self, query, top_k):
        tokens = query_tokens(query)
        if not self.index or not tokens:
            return []
        scores = self.index.get_scores(tokens)
        # Okapi IDF can be zero/negative in tiny corpora. Require lexical
        # overlap, then use rank normalization rather than clipping raw IDF.
        wanted = set(tokens)
        matches = [i for i, words in enumerate(self.tokens) if wanted.intersection(words)]
        matches.sort(key=lambda i: (-float(scores[i]), self.chunks[i].chunk_id))
        return [replace(self.chunks[i], score=1 / (rank + 1))
                for rank, i in enumerate(matches[:top_k])]
