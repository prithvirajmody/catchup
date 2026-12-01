#!/usr/bin/env python3
"""Render one PDF page to PNG with pypdfium2 (used when poppler's pdftoppm isn't installed).

    .venv/bin/python tools/pdfpage.py FILE.pdf PAGE [DPI] [OUT.png]     # PAGE counts from 1; OUT defaults beside FILE
"""
import sys
from pathlib import Path

import pypdfium2 as pdfium

ROOT = Path(__file__).resolve().parent.parent


def inside_courses(path, also=()):
    """The tutor runs this script with arguments it chooses: keep it to the student's course files."""
    p = Path(path).resolve()
    roots = [(ROOT / "courses").resolve(), *[Path(x).resolve() for x in also]]
    return any(p == r or r in p.parents for r in roots)


def render(src, page, dpi=110, out=None):
    out = Path(out or Path(src).with_name(f"{Path(src).stem}_p{page}.png"))
    doc = pdfium.PdfDocument(str(src))
    try:
        if not 1 <= page <= len(doc):
            sys.exit(f"{src} has {len(doc)} pages")
        doc[page - 1].render(scale=dpi / 72).to_pil().save(out)
    finally:
        doc.close()
    return out


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) < 2:
        sys.exit(__doc__)
    out = a[3] if len(a) > 3 else None
    if not inside_courses(a[0]) or (out and not inside_courses(out, also=[ROOT / "app" / "cache"])):
        sys.exit("pdfpage.py reads PDFs in courses/ and writes images in courses/ or the app's cache only")
    print(render(a[0], int(a[1]), int(a[2]) if len(a) > 2 else 110, out))
