"""Wrap the rasterised pages of every scanned=true document into an image-only PDF (no text layer).

Adds mild greyscale + slight rotation so the page looks like a phone/flatbed scan. Deterministic.
Usage (repository root): .venv\\Scripts\\python.exe tests/ai_quality/fixtures/raster_to_pdf.py
"""
import json
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent


def main() -> None:
    sources = json.loads((HERE / "sources.json").read_text(encoding="utf-8"))
    for doc in sources["documents"]:
        if not doc["scanned"]:
            continue
        pages = []
        for i in range(1, len(doc["pages"]) + 1):
            img = Image.open(HERE / "pdf" / "_raster" / f"{doc['id']}-p{i}.png").convert("L")
            img = img.rotate(0.6, expand=False, fillcolor=255, resample=Image.BICUBIC)
            pages.append(img.convert("RGB"))
        target = HERE / "pdf" / doc["file"]
        pages[0].save(target, "PDF", resolution=200.0, save_all=True, append_images=pages[1:])
        print("scanned pdf", target.name)


if __name__ == "__main__":
    main()
