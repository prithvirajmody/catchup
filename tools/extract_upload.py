#!/usr/bin/env python3
"""Make a file uploaded in the chat app readable by the tutors.

    .venv/bin/python tools/extract_upload.py <uploaded file>

Documents get their text written beside them as <file>.md, with "## Page N" / "## Slide N" markers like the course
text/ folder: Word (.docx, and .doc/.odt/.rtf through LibreOffice), PowerPoint (.pptx, and .ppt/.odp/.key), Excel
(.xlsx/.xls/.ods as CSV per sheet), PDF, notebooks and plain-text/code files. Images the tutors can't open (HEIC,
TIFF, BMP) are converted to a JPEG beside the original. Prints one JSON line: {"text", "image", "parts", "error"}.
"""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sync import extract, extract_pdf, extract_pptx  # noqa: E402  (same extractors as the Canvas sync)

import os  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winproc import hide_child_consoles  # noqa: E402
hide_child_consoles()

TEXT_EXT = {".txt", ".md", ".csv", ".tsv", ".json", ".tex", ".py", ".m", ".c", ".cc", ".cpp", ".h", ".hpp", ".java",
            ".js", ".ts", ".html", ".css", ".r", ".sql", ".yaml", ".yml", ".v", ".sv", ".vhd", ".asm", ".sh"}
WORD_VIA_OFFICE = {".doc", ".odt", ".rtf", ".wpd", ".pages"}
SLIDES_VIA_OFFICE = {".ppt", ".odp", ".key"}
SHEETS = {".xlsx", ".xlsm", ".xls", ".ods"}
IMAGES_TO_JPEG = {".heic", ".heif", ".tif", ".tiff", ".bmp"}
SOFFICE = shutil.which("soffice") or shutil.which("libreoffice")


def soffice(path, target, outdir):
    if not SOFFICE:
        raise RuntimeError("LibreOffice isn't installed")
    with tempfile.TemporaryDirectory() as profile:   # own profile: works while his LibreOffice is open
        subprocess.run([SOFFICE, f"-env:UserInstallation=file://{profile}", "--headless", "--convert-to", target,
                        "--outdir", str(outdir), str(path)], capture_output=True, timeout=110)


def docx_parts(path):
    """Paragraphs and tables in document order (rubrics are usually tables), headings as Markdown."""
    import docx
    d = docx.Document(str(path))
    lines = []
    for block in d.iter_inner_content():
        if hasattr(block, "rows"):
            rows = ["| " + " | ".join(c.text.strip().replace("\n", " ").replace("|", "\\|") for c in row.cells) + " |"
                    for row in block.rows]
            if rows:
                rows.insert(1, "|" + "---|" * rows[0].count(" | ") + "---|")
                lines.append("\n".join(rows))
            continue
        text, style = block.text.strip(), (block.style.name if block.style is not None else "") or ""
        if not text:
            continue
        if style.startswith("Heading") and style[-1:].isdigit():
            text = "#" * min(6, int(style[-1]) + 2) + " " + text
        elif style == "Title":
            text = "### " + text
        lines.append(text)
    return ["\n\n".join(lines)], "Section"


def sheets(path, outdir):
    soffice(path, 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1', outdir)
    parts = []
    for csv in sorted(outdir.glob("*.csv")):
        name = csv.stem.split("-", 1)[1] if csv.stem.startswith(path.stem + "-") else csv.stem
        parts.append(f"Sheet: {name}\n\n" + csv.read_text(errors="replace")[:200_000])
    return parts, "Sheet"


def to_text(path):
    ext = path.suffix.lower()
    if ext == ".docx":
        return docx_parts(path)
    if ext in TEXT_EXT:
        return [path.read_text(errors="replace")[:400_000]], "Section"
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        if ext in WORD_VIA_OFFICE:
            soffice(path, "docx", tmp)
            out = next(tmp.glob("*.docx"), None)
            if not out:
                raise RuntimeError(f"LibreOffice couldn't open this {ext} file")
            return docx_parts(out)
        if ext in SLIDES_VIA_OFFICE:
            soffice(path, "pptx", tmp)
            out = next(tmp.glob("*.pptx"), None)
            if not out:
                raise RuntimeError(f"LibreOffice couldn't open this {ext} file")
            return extract_pptx(out)
        if ext in SHEETS:
            return sheets(path, tmp)
    if ext == ".pdf":
        return extract_pdf(path)
    return extract(path)   # .pptx, .ipynb, or a "no extractor" note


def to_jpeg(path):
    out = path.with_name(path.name + ".jpg")
    try:
        from PIL import Image
        with Image.open(path) as im:
            im.convert("RGB").save(out, "JPEG", quality=90)
        return out
    except Exception:  # ok: Pillow can't read it; the caller falls back to other converters
        pass
    if shutil.which("ffmpeg"):
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(path), "-frames:v", "1", str(out)],
                       capture_output=True, timeout=60)
        if out.exists() and out.stat().st_size:
            return out
    return None


def main():
    path = Path(sys.argv[1]).resolve()
    result = {"text": None, "image": None, "parts": 0, "error": None}
    try:
        if path.suffix.lower() in IMAGES_TO_JPEG:
            img = to_jpeg(path)
            result["image"] = str(img) if img else None
            if not img:
                result["error"] = f"couldn't convert {path.suffix} to JPEG"
        else:
            parts, label = to_text(path)
            body = [f"# {path.name}", "", "Text extracted for the tutor. Open the original for layout, math and figures.", ""]
            for i, part in enumerate(parts, 1):
                body += [f"## {label} {i}", "", part.rstrip(), ""]
            text = "\n".join(body)
            if any(p.strip() and not p.startswith("[no text extractor") for p in parts):
                out = path.with_name(path.name + ".md")
                out.write_text(text)
                result.update(text=str(out), parts=len(parts))
            else:
                result["error"] = (parts[0] if parts else "no text found").strip("[]")
    except Exception as e:  # the upload itself is kept; the tutor gets the path and this note
        result["error"] = f"{type(e).__name__}: {e}"
    print(json.dumps(result))


if __name__ == "__main__":
    main()
