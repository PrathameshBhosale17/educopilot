"""Synthetic test PDFs for the EduCopilot load test (no external dependencies).

Every virtual user k gets a document with the SAME structure but UNIQUE facts (project code,
engineer name, opening year). Because every user asks the same question about "their" document,
an answer or citation that contains another user's facts proves a cross-workspace leak.

Usage:  python loadtest/make_pdfs.py <out_dir> <count> [tag]
The tag makes a new set of byte-unique files (the app de-duplicates identical uploads).
"""
import json
import sys
from pathlib import Path

NAMES = ["Amara Okafor", "Bilal Qureshi", "Chen Wei", "Dalia Haddad", "Erik Lindqvist", "Fatima Zahra",
         "Gopal Iyer", "Hana Sato", "Ivan Petrov", "Julia Rossi", "Kofi Mensah", "Lena Novak",
         "Mateo Garcia", "Nadia Rahman", "Oscar Nilsen", "Priya Desai", "Quentin Moreau", "Rosa Alvarez",
         "Samir Khan", "Tara Byrne", "Umar Farouk", "Vera Kowalski", "Wen Li", "Ximena Ruiz",
         "Yusuf Demir", "Zoe Fischer", "Arjun Mehta", "Bea Santos", "Caleb Turner", "Dina Aziz",
         "Elif Yilmaz", "Felix Braun", "Grace Mwangi", "Hugo Lefevre", "Isha Kapoor", "Jonas Berg",
         "Kira Ivanova", "Luca Bianchi", "Maya Cohen", "Nico Ferreira", "Olga Smirnova", "Pablo Ortiz",
         "Rhea Pillai", "Sven Olsen", "Tomas Novak", "Uma Reddy", "Viktor Hale", "Wanjiru Kamau",
         "Yara Nassar", "Zane Cooper"]
WORDS = ["AMBER", "BIRCH", "CEDAR", "DELTA", "EMBER", "FROST", "GLADE", "HAVEN", "IVORY", "JUNIPER",
         "KESTREL", "LOTUS", "MAPLE", "NOVA", "ONYX", "PRISM", "QUARTZ", "RAVEN", "SAGE", "TIDAL"]


def facts(k: int, tag: str) -> dict:
    return {
        "user": k,
        "code": f"VX-{k:03d}-{WORDS[k % len(WORDS)]}{tag}",
        "engineer": NAMES[(k - 1) % len(NAMES)],
        "year": 1950 + k,
        "turbines": 3 + (k % 9),
    }


def text_lines(f: dict) -> list[list[str]]:
    page1 = [
        f"Course notes: The Veltrani River Hydro Station (workspace {f['user']:03d})",
        "",
        "Section 1. Overview",
        "The Veltrani River Hydro Station is a fictional run-of-river power plant used in",
        "this course to study renewable energy systems. These notes describe its history,",
        "its design and how it is operated today.",
        "",
        "Section 2. History",
        f"The station opened in the year {f['year']}. The lead engineer of the station was",
        f"{f['engineer']}, who designed the intake channel and the control room.",
        f"The official project code of the Veltrani River project is {f['code']}.",
        "Engineers use this project code on every maintenance record and inspection report.",
    ]
    page2 = [
        "Section 3. Design",
        f"The station uses {f['turbines']} Kaplan turbines placed in a single powerhouse.",
        "Water is diverted through an intake channel, passes the turbines and returns to the",
        "river downstream, so the station does not need a large reservoir.",
        "",
        "Section 4. Operation",
        "Operators adjust the turbine blades as the river flow changes during the year.",
        "During the dry season some turbines are stopped to protect the fish ladder.",
        "Monthly inspections check the trash racks, the bearings and the generator cooling.",
    ]
    return [page1, page2]


def _escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def build_pdf(pages: list[list[str]]) -> bytes:
    """A minimal, valid PDF 1.4 with Helvetica text, one content stream per page."""
    objects: list[bytes] = []
    n_pages = len(pages)
    font_id = 3 + 2 * n_pages
    kids = " ".join(f"{3 + 2 * i} 0 R" for i in range(n_pages))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {n_pages} >>".encode())
    for i, lines in enumerate(pages):
        page_id, content_id = 3 + 2 * i, 4 + 2 * i
        objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_id} 0 R "
                       f"/Resources << /Font << /F1 {font_id} 0 R >> >> >>".encode())
        body = "BT /F1 11 Tf 15 TL 60 740 Td " + " ".join(f"({_escape(line)}) Tj T*" for line in lines) + " ET"
        stream = body.encode("latin-1")
        objects.append(b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream")
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{off:010d} 00000 n \n".encode() for off in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def main() -> None:
    out_dir, count = Path(sys.argv[1]), int(sys.argv[2])
    tag = sys.argv[3] if len(sys.argv) > 3 else ""
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = {}
    for k in range(1, count + 1):
        f = facts(k, tag)
        name = f"veltrani-notes-u{k:03d}{('-' + tag.lower()) if tag else ''}.pdf"
        (out_dir / name).write_bytes(build_pdf(text_lines(f)))
        manifest[str(k)] = {"file": name, **f}
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"wrote {count} PDFs to {out_dir}")


if __name__ == "__main__":
    main()
