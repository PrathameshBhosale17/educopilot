"""Restore each edited file's ORIGINAL line-ending style (judged from the pre-edit copy); content otherwise untouched.
For new files (no pre-edit copy) use the style of a sibling reference file. Prints what it did."""
import sys
pairs = [l.split("|") for l in sys.argv[1].split(";") if l]
for ref, target in pairs:
    r = open(ref, "rb").read(); t = open(target, "rb").read()
    ref_style = "CRLF" if r.count(b"\r\n") * 2 > r.count(b"\n") else "LF"
    now_style = "CRLF" if t.count(b"\r\n") * 2 > t.count(b"\n") else "LF"
    mixed = 0 < t.count(b"\r\n") < t.count(b"\n")
    lf = t.replace(b"\r\n", b"\n")
    fixed = lf if ref_style == "LF" else lf.replace(b"\n", b"\r\n")
    if fixed != t:
        open(target, "wb").write(fixed)
    print(f"{target.split('integration')[-1]:70} ref={ref_style:4} was={now_style:4}{' (mixed)' if mixed else ''} -> {'rewritten' if fixed != t else 'unchanged'}")
