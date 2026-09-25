"""Lossless structure-aware chunks and bounded embedding context. Req 2.1, 3.1.

No model calls: prefer sections/blocks, then sentences/words, and finally
Unicode character boundaries for oversized atomic content. Source spans do
not overlap; retrieval supplies neighbors without duplicating exported text.
"""
from dataclasses import dataclass
import re

VERSION = 'structure-v1'
HEADING = re.compile(r'^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
LIST = re.compile(r'^\s*(?:[-+*]|\d+[.)])\s+')


def profile(settings):
    return f'{VERSION}:{settings.chunk_max_chars}:{settings.max_chunk_text_length}:{settings.embedding_context_tokens}'


def clip_bytes(text, limit):
    return text.encode('utf-8')[:limit].decode('utf-8', errors='ignore')


@dataclass(frozen=True)
class ContextChunk:
    text: str
    start: int
    end: int
    headings: tuple[str, ...]
    embedding_text: str
    split_block: bool = False

    def metadata(self):
        return {'chunking_version': VERSION, 'start_char': self.start, 'end_char': self.end,
                'heading_path': list(self.headings), 'split_block': self.split_block}


def _blocks(text):
    """Yield lossless blocks and heading changes; ignore headings inside fences."""
    lines = text.splitlines(keepends=True)
    i, offset = 0, 0
    while i < len(lines):
        start, line = offset, lines[i]
        heading = HEADING.match(line.rstrip('\r\n'))
        fence = FENCE.match(line)
        kind = 'heading' if heading else ('blank' if not line.strip() else
                'list' if LIST.match(line) else 'table' if '|' in line else 'paragraph')
        i += 1
        offset += len(line)
        if fence:
            marker = fence[1]
            while i < len(lines):
                current = lines[i]
                i += 1
                offset += len(current)
                if re.fullmatch(r' {0,3}' + re.escape(marker[0]) + '{' + str(len(marker)) + r',}\s*', current):
                    break
        elif not heading:
            while i < len(lines):
                current = lines[i]
                if HEADING.match(current.rstrip('\r\n')) or FENCE.match(current):
                    break
                current_kind = ('blank' if not current.strip() else 'list' if LIST.match(current)
                                else 'table' if '|' in current else 'paragraph')
                # Indented continuations belong to their list item.
                if current_kind != kind and not (kind == 'list' and current.startswith(('  ', '\t')) and current.strip()):
                    break
                offset += len(current)
                i += 1
        yield start, offset, heading


def contextual_chunks(text, settings, *, title='', concept_type='', keep_small=False):
    # Empty/whitespace-only values are not chunks.  This is a hard contract:
    # callers must never send a blank string to an embedding model or Qdrant.
    if not isinstance(text, str) or not text.strip():
        return []
    # One UTF-8 byte per token is intentionally conservative, not an exact
    # tokenizer count. Ollama still enforces its actual limit with truncate=False.
    budget = settings.embedding_context_tokens - 16
    max_chars = min(settings.chunk_max_chars, settings.max_chunk_text_length)

    def prefix(headings):
        parts = [str(v).replace('\n', ' ') for v in (title, concept_type, ' > '.join(headings)) if v]
        return clip_bytes(' | '.join(parts), min(160, budget // 3)) + '\n\n' if parts else ''

    def fits(value, headings):
        return len(value) <= max_chars and len((prefix(headings) + value).encode()) <= budget

    def result(start, end, headings, split=False):
        source = text[start:end]
        return ContextChunk(source, start, end, headings, prefix(headings) + (source or ' '), split)

    if keep_small and fits(text, ()):
        return [result(0, len(text), ())]
    output, stack = [], []
    pending_start = pending_end = 0
    pending_headings = ()

    def flush():
        nonlocal pending_start
        if pending_end > pending_start:
            output.append(result(pending_start, pending_end, pending_headings))
        pending_start = pending_end

    for start, end, heading in _blocks(text):
        if heading:
            flush()
            level = len(heading[1])
            stack = [(depth, name) for depth, name in stack if depth < level]
            stack.append((level, clip_bytes(heading[2], 80)))
        headings = tuple(name for _, name in stack)
        block = text[start:end]
        if pending_end > pending_start and (headings != pending_headings or not fits(text[pending_start:end], headings)):
            flush()
        if fits(block, headings):
            if pending_start == pending_end:
                pending_start, pending_headings = start, headings
            pending_end = end
            continue
        flush()
        cursor = start
        while cursor < end:
            available = budget - len(prefix(headings).encode())
            segment = clip_bytes(text[cursor:min(end, cursor + max_chars)], available)
            stop = cursor + len(segment)
            if stop < end:
                # Prefer the last complete sentence, then line, then word.
                boundaries = list(re.finditer(r'(?<=[.!?])\s+', segment))
                if not boundaries:
                    boundaries = list(re.finditer(r'\n+', segment))
                if not boundaries:
                    boundaries = list(re.finditer(r'\s+', segment))
                if boundaries:
                    stop = cursor + boundaries[-1].end()
            if stop <= cursor:
                raise ValueError('Embedding context budget cannot fit a source character.')
            output.append(result(cursor, stop, headings, True))
            cursor = stop
        pending_start = pending_end = end
    flush()
    return [chunk for chunk in output if chunk.text.strip() and chunk.embedding_text.strip()]
