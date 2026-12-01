#!/usr/bin/env python3
"""What each course lets him bring to its exams, read from what Canvas says.

    .venv/bin/python tools/exam_aids.py                       # every course, from the last Canvas sync
    .venv/bin/python tools/exam_aids.py --course <course>     # one course, e.g. phys-201
    .venv/bin/python tools/exam_aids.py --course <course> --live [--login]
        # also read Canvas now (announcements, exam assignments, syllabus) through the signed-in automation Chrome.
        # Without --login it never opens the sign-in window; exit 3 means Canvas is signed out.

Writes courses/<c>/exam_aids.json. The Catch-up app reads it for the formula-sheet panel and the tutor's note.

Sources, most trusted first: Canvas announcements and exam assignments (live only, newest first), Canvas pages and the
syllabus (synced into text/page_*.md), then synced files (intro slides, past exam cover pages). A sentence counts only
if it is about an exam (exam, midterm, final, quiz) and names an aid, so a lecture slide about "closed-book vs
open-book" models doesn't.

The three outcomes:
  provided  the exam comes with a formula sheet or booklet (the instructor's file is shown, if Canvas Files has it)
  own       he may bring his own sheet (count, sides, paper size and "handwritten" are read from the same sentence)
  none      closed book with no sheet
Anything else is "unknown": Canvas doesn't say.

Stdlib only, except --live, which uses tools/canvas.py (websocket-client, in .venv).
"""
import argparse, html, json, re, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COURSES = ROOT / "courses"
VERSION = 1

# ---------- text clean-up ----------

def html_text(s):
    s = re.sub(r"(?i)<br\s*/?>|</(p|li|div|h\d|tr|ul|ol|table)>", "\n", s or "")
    s = re.sub(r"(?i)<li[^>]*>", "\n• ", s)
    return html.unescape(re.sub(r"<[^>]+>", " ", s))


def clean(s):
    """Undo the usual PDF-extraction damage, then flatten whitespace."""
    s = re.sub(r"(?<=[a-z])[!\"](?=[a-z])", "tt", s)        # the "tt" ligature: hand-wri!en → hand-written
    s = re.sub(r"(?<=\d)\s*[→×✕]\s*(?=\d)", "x", s)          # 8.5 → 11, 8.5 × 11
    s = s.replace("­", "").replace("‐", "-").replace("‑", "-")
    return " ".join(s.split())


def sentences(text):
    text = re.sub(r"(?m)^## (Page|Slide) \d+\s*$", "\n", text)
    text = re.sub(r"[•↭▪●◦]", "\n", text)
    out = []
    for para in re.split(r"\n\s*\n", text):
        para = clean(para)
        out += [p.strip() for p in re.split(r"(?<=[.!?])\s+(?=[A-Z0-9“\"(])", para) if p.strip()]
    return out


# ---------- one sentence → a rule ----------

EXAM = re.compile(r"\b(exams?|midterms?|finals?|quiz(?:zes)?|tests?)\b", re.I)
OWN_KIND = re.compile(r"\b(cheat|crib|notes?)[\s-]*(sheets?|cards?|pages?)\b|\bsheets?\s+of\s+(?:[\w-]+\s+){0,3}notes\b|"
                      r"\bpages?\s+of\s+(?:[\w-]+\s+){0,2}notes\b|\bindex\s+cards?\b|\bnotecards?\b", re.I)
FORMULA_KIND = re.compile(r"\b(formula|equation|reference|constants?)[\s-]*(sheets?|booklets?|tables?|cards?|pages?)\b", re.I)
PROVIDED = re.compile(r"\b(provided|given|attached|supplied|handed\s+out|distributed|included|includes?|"
                      r"will\s+(?:be\s+)?(?:receive|get)|we\s+will\s+(?:give|provide))\b", re.I)
PERMIT = re.compile(r"\b(?:may|can|are\s+allowed\s+to|are\s+permitted\s+to)\s+(?:also\s+)?(?:bring|use|have|consult)\b|"
                    r"(?<!not\s)\b(?:allowed|permitted)\b|\bbring\b|\byour\s+own\b", re.I)
NEGATED = re.compile(r"\bno\s+(?:[\w-]+\s+){0,2}(notes|sheets?|cards?|aids|materials|books?)\b|"
                     r"\b(not|n't)\s+(?:be\s+)?(allowed|permitted)\b|\bwithout\s+(notes|aids)\b|\bprohibited\b", re.I)
CLOSED = re.compile(r"\bclosed[\s/-]*(books?|notes?)\b", re.I)
OPEN = re.compile(r"\bopen[\s/-]*(books?|notes?)\b", re.I)
NUMBERS = {"one": 1, "1": 1, "two": 2, "2": 2, "three": 3, "3": 3}


def scope_of(s):
    final, mid, quiz = (bool(re.search(p, s, re.I)) for p in (r"\bfinals?\b", r"\bmidterms?\b|\bMT\s?\d\b", r"\bquiz"))
    if final + mid + quiz != 1:
        return "all"
    return "final" if final else "midterm" if mid else "quiz"


def own_details(s):
    d = {"count": 1, "sides": None, "size": None, "handwritten": bool(re.search(r"hand[\s-]*written", s, re.I))}
    m = re.search(r"\b(one|two|three|[123])\s+(?:[\w.-]+\s+){0,5}?(?:sheets?|pages?|cards?|notecards?)\b", s, re.I)
    if m:  # an explicit number; "a sheet", "a single card" or nothing at all means one
        d["count"] = NUMBERS[m.group(1).lower()]
    if re.search(r"double[\s-]*sided|two[\s-]*sided|both\s+sides|front\s+and\s+back", s, re.I):
        d["sides"] = 2
    elif re.search(r"single[\s-]*sided|one[\s-]*sided|one\s+side\b", s, re.I):
        d["sides"] = 1
    if re.search(r"8\.5\s*x\s*11|letter[\s-]*(size|sized|paper)", s, re.I):
        d["size"] = "8.5×11"
    elif re.search(r"\bA4\b", s):
        d["size"] = "A4"
    else:
        m = re.search(r"\b([3-5])\s*(?:\"|in(?:ch)?)?\s*x\s*([5-8])\b", s)
        if m:
            d["size"] = f"{m.group(1)}×{m.group(2)} card"
        elif re.search(r"index\s+card|notecard", s, re.I):
            d["size"] = "index card"
    return d


def classify(s):
    """One sentence → {"kind": provided|own|open|none, ...} or None."""
    if not EXAM.search(s):
        return None
    own, formula = OWN_KIND.search(s), FORMULA_KIND.search(s)
    permit, neg = PERMIT.search(s), NEGATED.search(s)
    if own and permit:
        return {"kind": "own", **own_details(s)}
    if formula and PROVIDED.search(s):
        return {"kind": "provided"}
    if formula and permit and not neg:
        return {"kind": "own", **own_details(s)}
    if OPEN.search(s) and not neg:
        return {"kind": "open"}
    if CLOSED.search(s) or ((own or formula) and neg):
        return {"kind": "none"}
    return None


# ---------- sources ----------

def _header(text):
    title = next((l[2:].strip() for l in text.splitlines() if l.startswith("# ")), "")
    meta = dict(re.findall(r"(?m)^- ([\w ]+): (.*)$", text[:1200]))
    return title, meta


def snapshot_sources(cdir):
    """Synced Canvas pages first, then files. Each: {kind, title, ref, date, text}."""
    pages, files = [], []
    for path in sorted((cdir / "text").glob("*.md")):
        text = path.read_text(errors="replace")
        title, meta = _header(text)
        rel = path.relative_to(cdir).as_posix()
        if path.name.startswith("page_"):
            is_syl = path.name == "page___syllabus__.md"
            pages.append({"kind": "syllabus" if is_syl else "page", "title": "Syllabus" if is_syl else title,
                          "ref": rel, "date": meta.get("updated", ""), "text": text})
        else:
            files.append({"kind": "file", "title": title or path.stem, "ref": meta.get("source", rel),
                          "date": meta.get("updated", ""), "text": text})
    return pages + files


def label(src):
    return {"announcement": f"Canvas announcement “{src['title']}”", "assignment": f"Canvas assignment “{src['title']}”",
            "syllabus": "Canvas syllabus", "page": f"Canvas page “{src['title']}”",
            "file": f"Canvas file “{src['title']}”"}[src["kind"]]


def find_rules(srcs):
    rules, seen = [], set()
    for rank, src in enumerate(srcs):
        for s in sentences(src["text"]):
            r = classify(s)
            key = (r or {}).get("kind"), s.lower()
            if not r or key in seen:
                continue
            seen.add(key)
            quote = s if len(s) <= 320 else s[:317] + "…"
            rules.append({**r, "scope": scope_of(s), "quote": quote, "source": label(src), "ref": src["ref"],
                          "source_kind": src["kind"], "date": src.get("date") or "", "rank": rank})
    return rules


SHEET_NAME = re.compile(r"(formula|equation|reference|constants?)\s*(sheet|booklet|card|table)", re.I)


def exam_tag(name):
    """'9D_Formula_sheet_Midterm_2' → 'midterm 2'; 'Final' → 'final'."""
    n = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name).replace("_", " ").lower()
    m = re.search(r"\b(?:midterm|mt)\s*-?\s*(\d|iii|ii|i|one|two|three)\b", n)
    if m:
        return "midterm " + str({"i": 1, "ii": 2, "iii": 3, "one": 1, "two": 2, "three": 3}.get(m.group(1), m.group(1)))
    if re.search(r"\bmidterm\b", n):
        return "midterm"
    if re.search(r"\bfinal\b", n):
        return "final"
    return ""


def find_sheets(cdir):
    out = []
    for path in sorted((cdir / "files").glob("*")):
        m = re.match(r"(\d+)_(.+)\.(pdf|png|jpe?g)$", path.name, re.I)
        if not m:
            continue
        fid, stem = m.group(1), m.group(2)
        spaced = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", stem).replace("_", " ")
        if not SHEET_NAME.search(spaced):
            continue
        text_md = cdir / "text" / f"{path.stem}.md"
        meta = _header(text_md.read_text(errors="replace"))[1] if text_md.exists() else {}
        pages = int(meta["pages"]) if meta.get("pages", "").isdigit() else (0 if path.suffix.lower() == ".pdf" else 1)
        out.append({"id": fid, "name": " ".join(spaced.split()), "file": f"files/{path.name}", "pages": pages,
                    "image": path.suffix.lower() != ".pdf", "updated": meta.get("updated", ""),
                    "folder": meta.get("canvas folder", ""), "exam": exam_tag(stem),
                    "old": bool(re.search(r"\bold\b", spaced, re.I))})
    return out


def detect(cdir, live=None):
    """All exam-aid rules and sheet files for one course. `live` is a list of extra sources read from Canvas now."""
    live = live or []
    srcs = sorted(live, key=lambda s: s.get("date") or "", reverse=True) + snapshot_sources(cdir)
    manifest_at = ""
    mf = cdir.parent / "manifest.json"
    if mf.exists():
        try:
            with mf.open() as fh:
                head = fh.read(200)
            m = re.search(r'"fetched_at":\s*"([^"]+)"', head)
            manifest_at = m.group(1) if m else ""
        except OSError:  # ok: no manifest date just means no date shown
            pass
    return {"version": VERSION, "checked_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "synced_at": manifest_at,
            "rules": find_rules(srcs), "sheets": find_sheets(cdir)}


# ---------- the policy for one exam ----------

def exam_kind(name):
    n = (name or "").lower()
    return "final" if re.search(r"\bfinal\b", n) else "quiz" if "quiz" in n else "midterm" if n else ""


def pick_sheet(sheets, exam_name):
    if not sheets:
        return None
    want = exam_tag(exam_name or "")
    match = [s for s in sheets if want and s["exam"] == want]
    if match:
        return max(match, key=lambda s: s["updated"])
    current = [s for s in sheets if not s["old"]] or sheets
    return max(current, key=lambda s: s["updated"])


def policy(found, exam_name=""):
    """Collapse the rules into what applies to this exam. Rules for this kind of exam beat rules for all exams."""
    kind = exam_kind(exam_name)
    rules = [r for r in found.get("rules", []) if r["scope"] in ("all", kind) or not kind]
    rules.sort(key=lambda r: (r["scope"] != kind, r["rank"]))  # exam-specific first, then by source trust
    by = lambda k: [r for r in rules if r["kind"] == k]
    provided, own, opened, closed = by("provided"), by("own"), by("open"), by("none")
    sheets = found.get("sheets", [])
    if not provided and sheets and not own:  # a formula sheet in Canvas Files, but no sentence about it
        provided = [{"kind": "provided", "scope": "all", "quote": "", "source": "Canvas Files", "ref": sheets[0]["file"],
                     "inferred": True}]
    mode = ("both" if provided and (own or opened) else "provided" if provided else "own" if own or opened
            else "none" if closed else "unknown")
    allowance = None
    if own:
        o = own[0]
        allowance = {k: o[k] for k in ("count", "sides", "size", "handwritten")}
    elif opened:
        allowance = {"count": None, "sides": None, "size": None, "handwritten": False, "open": True}
    evidence = (provided + own + opened)[:3] if mode != "none" else closed[:2]
    return {"mode": mode, "own": allowance, "sheet": pick_sheet(sheets, exam_name) if provided else None,
            "evidence": [{k: r.get(k, "") for k in ("kind", "quote", "source", "ref", "scope", "date")} | {"inferred": bool(r.get("inferred"))}
                         for r in evidence]}


def describe_own(o):
    """{'count':1,'sides':2,'size':'8.5×11','handwritten':True} → 'one double-sided 8.5×11 handwritten sheet'."""
    if not o:
        return ""
    if o.get("open"):
        return "open notes"
    count = {1: "one", 2: "two", 3: "three"}.get(o.get("count") or 1, str(o.get("count")))
    sides = {2: "double-sided ", 1: "single-sided "}.get(o.get("sides"), "")
    size = o.get("size") or ""
    noun = "card" if "card" in size else "sheet"
    size = size.replace(" card", "")
    plural = "s" if (o.get("count") or 1) > 1 else ""
    hand = "handwritten " if o.get("handwritten") else ""
    return " ".join(f"{count} {sides}{size} {hand}{noun}{plural}".split())


# ---------- live Canvas ----------

def live_sources(course_id, login=False, wait=100):
    """Announcements, exam assignments and the syllabus as Canvas has them now. None if signed out."""
    sys.path.insert(0, str(ROOT / "tools"))
    import canvas  # noqa: E402  (needs websocket-client from .venv)
    if not canvas.chrome_up() and not login:
        return None
    tab, _user = canvas.ensure_login(wait if login else 0, show=login)
    if not tab:
        return None

    def fetch(path):
        res = json.loads(canvas.evaluate(tab["id"], canvas._GET.replace("__URL__", json.dumps(canvas.api_url(path))),
                                         timeout=120))
        if "error" in res:
            raise canvas.CanvasError(f"Canvas answered {res['error']} for {res.get('url')}")
        return res["data"]

    base = f"/api/v1/courses/{course_id}"
    out = []
    for a in fetch(f"{base}/discussion_topics?only_announcements=true&per_page=50") or []:
        out.append({"kind": "announcement", "title": a.get("title") or "Announcement", "ref": a.get("html_url") or "",
                    "date": a.get("posted_at") or "", "text": html_text(a.get("message"))})
    for a in fetch(f"{base}/assignments?per_page=100") or []:
        if EXAM.search(a.get("name") or ""):
            out.append({"kind": "assignment", "title": a.get("name"), "ref": a.get("html_url") or "",
                        "date": a.get("updated_at") or "", "text": (a.get("name") or "") + ".\n\n" + html_text(a.get("description"))})
    syl = fetch(f"{base}?include[]=syllabus_body") or {}
    if syl.get("syllabus_body"):
        out.append({"kind": "syllabus", "title": "Syllabus", "ref": "syllabus", "date": "",
                    "text": html_text(syl["syllabus_body"])})
    return out


# ---------- files ----------

def load(cdir):
    p = cdir / "exam_aids.json"
    try:
        return json.loads(p.read_text()) if p.exists() else None
    except (OSError, ValueError):
        return None


def stale(cdir):
    """True when exam_aids.json is missing, from an older detector, or older than any synced text or file."""
    p = cdir / "exam_aids.json"
    found = load(cdir)
    if not found or found.get("version") != VERSION:
        return True
    t = p.stat().st_mtime
    watch = [cdir / "text", cdir / "files", cdir.parent / "manifest.json"]
    watch += list((cdir / "text").glob("*.md"))
    return any(w.exists() and w.stat().st_mtime > t for w in watch)


def refresh(cdir, live=None):
    """Re-read the synced snapshot, keeping the last live Canvas read unless a new one is given."""
    old = load(cdir) or {}
    if live is None:
        live_items, live_at = old.get("live_items", []), old.get("live_at", "")
    else:
        live_items, live_at = live, time.strftime("%Y-%m-%dT%H:%M:%S")
    found = detect(cdir, live_items) | {"live_at": live_at, "live_items": live_items}
    (cdir / "exam_aids.json").write_text(json.dumps(found, indent=1, ensure_ascii=False) + "\n")
    return found


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--course", help="course folder name under courses/ (default: all)")
    ap.add_argument("--live", action="store_true", help="also read Canvas now (needs the signed-in automation Chrome)")
    ap.add_argument("--login", action="store_true", help="with --live: open the Canvas sign-in window if signed out")
    a = ap.parse_args(argv)
    slugs = [a.course] if a.course else sorted(d.name for d in COURSES.iterdir() if (d / "course.json").exists())
    status = 0
    for slug in slugs:
        cdir = COURSES / slug
        if not (cdir / "course.json").exists():
            print(f"{slug}: no such course", file=sys.stderr)
            return 1
        live = None
        if a.live:
            try:
                live = live_sources(json.loads((cdir / "course.json").read_text())["id"], login=a.login)
            except Exception as e:  # report and fall back to the snapshot
                print(f"{slug}: couldn't read Canvas now ({type(e).__name__}: {e}); used the last sync", file=sys.stderr)
            if live is None:
                status = status or 3
        found = refresh(cdir, live)
        p = policy(found)
        sheet = p["sheet"]["name"] if p["sheet"] else ""
        print(f"{slug}: {p['mode']}" + (f" · {describe_own(p['own'])}" if p["own"] else "")
              + (f" · sheet: {sheet}" if sheet else "") + ("" if live is None else f" · read Canvas live ({len(live)} items)"))
    if status == 3:
        print("SIGNED OUT: Canvas isn't signed in, so this used the last sync. Run with --live --login to sign in.")
    return status


if __name__ == "__main__":
    sys.exit(main())
