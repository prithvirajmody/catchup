#!/usr/bin/env python3
"""Render one PDF page to PNG with pypdfium2 (used when poppler's pdftoppm isn't installed).

    .venv/bin/python tools/pdfpage.py FILE.pdf PAGE [DPI] [OUT.png]     # PAGE counts from 1; OUT defaults beside FILE
"""
import sys
from pathlib import Path

import pypdfium2 as pdfium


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
    print(render(a[0], int(a[1]), int(a[2]) if len(a) > 2 else 110, a[3] if len(a) > 3 else None))
