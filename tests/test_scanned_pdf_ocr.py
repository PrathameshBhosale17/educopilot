"""ING-02: a scanned PDF (pages are pictures, no text layer) used to fail with "no text". Its pages are now read
with the local RapidOCR engine. Synthetic: the PDF is drawn here, nothing is downloaded."""
import io

import pytest
from PIL import Image, ImageDraw, ImageFont

from app.api import ingest_v1
from app.api.ingest_v1 import _JobFailed, extract_pdf_pages
from app.processors.slide_ocr import RAPIDOCR_AVAILABLE


def scanned_pdf(*page_lines: str) -> bytes:
    pages = []
    for line in page_lines:
        picture = Image.new("RGB", (1240, 400), "white")
        draw = ImageDraw.Draw(picture)
        try:
            font = ImageFont.truetype("arial.ttf", 56)
        except OSError:
            font = ImageFont.load_default(size=56)
        draw.text((60, 150), line, fill="black", font=font)
        pages.append(picture)
    out = io.BytesIO()
    pages[0].save(out, format="PDF", save_all=True, append_images=pages[1:])
    return out.getvalue()


@pytest.mark.skipif(not RAPIDOCR_AVAILABLE, reason="RapidOCR not installed")
def test_scanned_pages_are_read_with_ocr():
    pages = extract_pdf_pages(scanned_pdf("Deadlock needs circular wait", "Paging removes fragmentation"))
    assert [number for number, _ in pages] == [1, 2]
    assert "deadlock" in pages[0][1].lower() and "paging" in pages[1][1].lower()


def test_ocr_is_capped(monkeypatch):
    calls = []
    monkeypatch.setattr(ingest_v1, "MAX_OCR_PAGES", 1)
    monkeypatch.setattr(ingest_v1, "ocr_page_images", lambda page: calls.append(page) or "")
    with pytest.raises(_JobFailed):                         # nothing readable: still a clear "no text"
        extract_pdf_pages(scanned_pdf("one", "two", "three"))
    assert len(calls) == 1


def test_blank_picture_still_reports_no_text():
    out = io.BytesIO()
    Image.new("RGB", (800, 600), "white").save(out, format="PDF")
    with pytest.raises(_JobFailed) as failed:
        extract_pdf_pages(out.getvalue())
    assert failed.value.args[0] == "no_text"


def test_word_spaces_are_restored_from_character_positions():
    # what RapidOCR returns for "The Kestrel was" with the space after "The" dropped: [box, text, score,
    # character boxes, characters, character scores]
    def box(left, right):
        return [[left, 0], [right, 0], [right, 40], [left, 0 + 40]]
    chars = list("TheKestrel was")
    lefts = [0, 20, 40, 75, 95, 115, 135, 155, 175, 195, 215, 235, 255, 275]
    item = [None, "TheKestrel was", 0.99, [box(x, x + 18) for x in lefts], chars, [0.99] * len(chars)]
    assert ingest_v1._spaced_line(item) == "The Kestrel was"
    assert ingest_v1._spaced_line([None, "plain text", 0.9]) == "plain text"     # no positions: unchanged


@pytest.mark.skipif(not RAPIDOCR_AVAILABLE, reason="RapidOCR not installed")
def test_answers_from_a_scan_pass_the_answer_check():
    from types import SimpleNamespace
    from app.api.canonical_query import MIN_SUPPORT, _support
    text = extract_pdf_pages(scanned_pdf("The station was founded in 1994", "It records rainfall every hour"))
    chunk = SimpleNamespace(text=" ".join(t for _, t in text), metadata={"source_type": "pdf", "page_number": 1})
    assert _support("The station was founded in 1994 and records rainfall every hour [1].", [chunk]) >= MIN_SUPPORT
