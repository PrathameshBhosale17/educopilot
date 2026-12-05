"""Write a minimal multi-page text PDF (Helvetica) with correct xref offsets. Usage: make_pdf.py out.pdf "p1 line|p1 line" "p2 line|..." """
import sys
out, pages = sys.argv[1], sys.argv[2:]
objs = {1: b"<< /Type /Catalog /Pages 2 0 R >>", 3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"}
kids, n = [], 4
for p in pages:
    lines = p.split("|")
    body = "BT /F1 12 Tf 15 TL 60 760 Td " + " ".join(
        "(" + l.replace("\\", "\\\\").replace("(", "\(").replace(")", "\)") + ") Tj T*" for l in lines) + " ET"
    stream = body.encode("latin-1")
    objs[n] = b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"
    objs[n + 1] = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>" % n
    kids.append(n + 1); n += 2
objs[2] = b"<< /Type /Pages /Kids [" + b" ".join(b"%d 0 R" % k for k in kids) + b"] /Count %d >>" % len(kids)
data = bytearray(b"%PDF-1.4\n"); offs = {}
for i in sorted(objs):
    offs[i] = len(data); data += b"%d 0 obj\n" % i + objs[i] + b"\nendobj\n"
xref = len(data); data += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
for i in sorted(objs): data += b"%010d 00000 n \n" % offs[i]
data += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
open(out, "wb").write(bytes(data))
