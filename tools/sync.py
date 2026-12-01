#!/usr/bin/env python3
"""Download lecture documents listed in courses/manifest.json and extract their text.

    .venv/bin/python tools/sync.py                 # all courses in the manifest
    .venv/bin/python tools/sync.py --course 12345  # one course

Downloading happens in the logged-in browser (tools/canvas_download.py), because university
file links bounce to SSO without the browser session. This script plans downloads
(local_path_for / pending) and extracts text from whatever is already on disk.
Incremental: text is re-extracted only when the file's Canvas updated_at changed.
"""
import argparse, html, json, re, shutil, subprocess, sys
from pathlib import Path

import os  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winproc import hide_child_consoles  # noqa: E402
hide_child_consoles()

ROOT = Path(__file__).resolve().parent.parent
COURSES = ROOT / "courses"
DOC_EXT = {".pdf", ".pptx", ".ppt", ".docx", ".doc", ".txt", ".md", ".key", ".odp", ".ipynb"}
MAX_BYTES = 150 * 1024 * 1024
LOW_TEXT = 60  # chars per page below this → probably scanned/handwritten


def base_slug(course):
    code = course.get("course_code") or course["name"]
    parts = re.findall(r"[A-Za-z]+|\d+[A-Za-z]*", code)
    s = "-".join(parts[:2]).lower() if len(parts) >= 2 else re.sub(r"\W+", "-", code).strip("-").lower()
    return f"{s}-{course['id']}" if not s else s


def slug_for(course):
    """The course's folder name. Two courses whose codes start alike ("CHEM 2A" and "CHEM 2A LAB") would share a
    folder; the one that isn't already there gets its Canvas id added."""
    s = base_slug(course)
    try:
        owner = json.loads((COURSES / s / "course.json").read_text()).get("id")
    except (OSError, ValueError):  # ok: no course there yet (or a damaged file a sync will rewrite)
        owner = None
    return s if owner in (None, course["id"]) else f"{s}-{course['id']}"


def write_json(path, data):
    """Atomic: a crash or full disk mid-write leaves the old file, never half of one."""
    tmp = Path(path).with_name(f".{Path(path).name}.tmp")
    tmp.write_text(json.dumps(data, indent=1))
    tmp.replace(path)


def safe(name):
    s = re.sub(r"[^\w.\- ]+", "_", name).strip().replace(" ", "_")[:120]
    while len(s.encode("utf-8")) > 120:  # 120 bytes leaves room for the id prefix and extension on any file system
        s = s[:-1]
    return s


def course_files(course):
    return course["files"] if isinstance(course["files"], list) else course["files"].get("module_files", [])


def local_path_for(course, f):
    name = f.get("display_name") or f.get("filename") or str(f["id"])
    ext = Path(f.get("filename") or name).suffix.lower()
    return COURSES / slug_for(course) / "files" / f'{f["id"]}_{safe(Path(name).stem)}{ext}'


def wanted(f):
    name = f.get("display_name") or f.get("filename") or ""
    return (Path(f.get("filename") or name).suffix.lower() in DOC_EXT
            and (f.get("size") or 0) <= MAX_BYTES and f.get("url") and not f.get("locked_for_user"))


def pending(manifest, course_ids=None):
    """Files whose local copy is missing or older than Canvas's updated_at."""
    out = []
    for c in manifest["courses"]:
        if course_ids and c["id"] not in course_ids:
            continue
        dl_path = COURSES / slug_for(c) / "downloads.json"
        dl = json.loads(dl_path.read_text()) if dl_path.exists() else {}
        for f in course_files(c):
            lp = local_path_for(c, f)
            if wanted(f) and not (lp.exists() and dl.get(str(f["id"])) == f.get("updated_at")):
                out.append({"course_id": c["id"], "id": f["id"], "url": f["url"], "path": str(lp),
                            "updated_at": f.get("updated_at"), "dl_state": str(dl_path)})
    return out


def module_index(course):
    """content_id -> (module position, module name, item position)"""
    idx = {}
    mods = course["modules"] if isinstance(course["modules"], list) else []
    for m in mods:
        for it in m.get("items") or []:
            if it.get("type") == "File":
                idx[it["content_id"]] = (m.get("position", 0), m.get("name", ""), it.get("position", 0))
    return idx


def extract_pdf(path):
    if not shutil.which("pdftotext"):  # no poppler (e.g. a fresh Mac): pypdfium2 from requirements.txt
        import pypdfium2 as pdfium
        doc = pdfium.PdfDocument(str(path))
        try:
            return [doc[i].get_textpage().get_text_bounded().replace("\r\n", "\n").rstrip() for i in range(len(doc))], "Page"
        finally:
            doc.close()
    out = subprocess.run(["pdftotext", "-layout", str(path), "-"], capture_output=True, text=True)
    pages = out.stdout.split("\f")
    if pages and not pages[-1].strip():
        pages = pages[:-1]
    return [p.rstrip() for p in pages], "Page"


def extract_pptx(path):
    from pptx import Presentation
    pres, slides = Presentation(str(path)), []
    for s in pres.slides:
        chunks = []
        for shp in s.shapes:
            if shp.has_text_frame:
                t = "\n".join(p.text for p in shp.text_frame.paragraphs).strip()
                if t:
                    chunks.append(t)
        if s.has_notes_slide and s.notes_slide.notes_text_frame.text.strip():
            chunks.append("[speaker notes] " + s.notes_slide.notes_text_frame.text.strip())
        slides.append("\n\n".join(chunks))
    return slides, "Slide"


def extract_docx(path):
    import docx
    d = docx.Document(str(path))
    return ["\n".join(p.text for p in d.paragraphs)], "Section"


def extract(path):
    ext = path.suffix.lower()
    try:
        if ext == ".pdf":
            return extract_pdf(path)
        if ext == ".pptx":
            return extract_pptx(path)
        if ext == ".docx":
            return extract_docx(path)
        if ext in {".txt", ".md"}:
            return [path.read_text(errors="replace")], "Section"
        if ext == ".ipynb":
            nb = json.loads(path.read_text())
            return ["".join(c.get("source", "")) for c in nb.get("cells", [])], "Cell"
    except Exception as e:  # keep going; the tutor can open the original
        return [f"[extraction failed: {e}]"], "Section"
    return [f"[no text extractor for {ext}; open the original]"], "Section"


def strip_html(body):
    body = re.sub(r"(?is)<(script|style).*?</\1>", "", body or "")
    body = re.sub(r"(?i)<br\s*/?>|</p>|</li>|</h\d>|</tr>", "\n", body)
    body = re.sub(r"<[^>]+>", "", body)
    return re.sub(r"\n{3,}", "\n\n", html.unescape(body)).strip()


def sync_course(course):
    cdir = COURSES / slug_for(course)
    (cdir / "files").mkdir(parents=True, exist_ok=True)
    (cdir / "text").mkdir(exist_ok=True)
    dl_path = cdir / "downloads.json"
    try:
        downloaded = json.loads(dl_path.read_text()) if dl_path.exists() else {}
    except (OSError, ValueError):  # ok: unknown download state means every file is re-checked
        downloaded = {}
    state_path = cdir / "files.json"
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    files = course_files(course)
    midx = module_index(course)
    folders = {f["id"]: f.get("full_name", "") for f in course["folders"]} if isinstance(course["folders"], list) else {}
    new, skipped, failed = [], 0, []

    for f in files:
        name = f.get("display_name") or f.get("filename") or str(f["id"])
        ext = Path(f.get("filename") or name).suffix.lower()
        if ext not in DOC_EXT:
            continue
        if (f.get("size") or 0) > MAX_BYTES:
            failed.append((name, "too large"))
            continue
        key = str(f["id"])
        local = cdir / "files" / f'{f["id"]}_{safe(Path(name).stem)}{ext}'
        prev = state.get(key)
        if prev and prev.get("updated_at") == f.get("updated_at") and local.exists():
            skipped += 1
            continue
        if f.get("locked_for_user") or not f.get("url"):
            failed.append((name, "locked or no download url"))
            continue
        if not local.exists():
            failed.append((name, "not downloaded yet (run tools/canvas_download.py in the browser)"))
            continue
        if downloaded.get(key) != f.get("updated_at"):  # the copy on disk is an older version: keep waiting for the new one
            failed.append((name, "a newer version is on Canvas but hasn't downloaded yet"))
            continue
        pages, unit = extract(local)
        n_chars = sum(len(p.strip()) for p in pages)
        low = len(pages) > 0 and n_chars / max(len(pages), 1) < LOW_TEXT
        mod = midx.get(f["id"])
        header = [f"# {name}", "",
                  f"- source: files/{local.name}",
                  f"- canvas folder: {folders.get(f.get('folder_id'), '?')}",
                  f"- module: {mod[1] if mod else '(not in a module)'}",
                  f"- updated: {f.get('updated_at')}",
                  f"- {unit.lower()}s: {len(pages)}"]
        if low:
            header.append("- WARNING: little extractable text (scanned or handwritten). Open the PDF pages directly.")
        body = "\n\n".join(f"## {unit} {i}\n\n{p}" for i, p in enumerate(pages, 1))
        (cdir / "text" / f"{local.stem}.md").write_text("\n".join(header) + "\n\n" + body + "\n")
        state[key] = {"name": name, "local": local.name, "updated_at": f.get("updated_at"),
                      "folder": folders.get(f.get("folder_id")), "module": mod[1] if mod else None,
                      "module_pos": mod[0] if mod else None, "item_pos": mod[2] if mod else None,
                      "units": len(pages), "low_text": low}
        new.append(name)

    # Wiki pages that live in modules
    for url, pg in (course.get("page_bodies") or {}).items():
        text = strip_html(pg.get("body"))
        if len(text) < 200:
            continue
        p = cdir / "text" / f"page_{safe(url)}.md"
        p.write_text(f"# {pg['title']}\n\n- source: Canvas page {url}\n- updated: {pg.get('updated_at')}\n\n{text}\n")
        state[f"page:{url}"] = {"name": pg["title"], "local": None, "updated_at": pg.get("updated_at"), "page": True}

    write_json(state_path, state)
    write_json(cdir / "course.json", {
        "id": course["id"], "name": course["name"], "course_code": course["course_code"],
        "term": course.get("term"), "slug": cdir.name,
        "modules": [{"position": m.get("position"), "name": m.get("name"),
                     "items": [{"type": i.get("type"), "title": i.get("title"), "content_id": i.get("content_id"),
                                "page_url": i.get("page_url"), "external_url": i.get("external_url")}
                               for i in (m.get("items") or [])]}
                    for m in (course["modules"] if isinstance(course["modules"], list) else [])],
    })
    return cdir.name, new, skipped, failed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--course", type=int, action="append")
    args = ap.parse_args()
    manifest = json.loads((COURSES / "manifest.json").read_text())
    for c in manifest["courses"]:
        if args.course and c["id"] not in args.course:
            continue
        slug, new, skipped, failed = sync_course(c)
        print(f"{slug}: {len(new)} new/updated, {skipped} unchanged, {len(failed)} failed")
        for n, why in failed:
            print(f"   ! {n}: {why}")


if __name__ == "__main__":
    sys.exit(main())
