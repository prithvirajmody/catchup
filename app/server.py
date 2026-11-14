#!/usr/bin/env python3
"""Catch-up chat app: a local web UI over Claude Code and Codex running headless in ~/catchup.

    python3 app/server.py            # http://127.0.0.1:8795

The tutor's instructions live in ~/catchup/AGENTS.md (CLAUDE.md imports it). This server
only relays messages, streams replies, renders lecture PDF pages, and stores chat history.
Binds to localhost only.
"""
import json, mimetypes, os, re, shutil, signal, subprocess, sys, threading, time, uuid
from datetime import date, timedelta
from itertools import zip_longest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
COURSES = ROOT / "courses"
SESSIONS = APP / "sessions"
CACHE = APP / "cache"
PORT = int(os.environ.get("CATCHUP_PORT", "8795"))
VENDOR = {  # url prefix -> directory (read-only)
    "katex": APP / "node_modules/katex/dist",
    "marked": APP / "node_modules/marked",
    "mermaid": APP / "node_modules/mermaid/dist",
    "dompurify": APP / "node_modules/dompurify/dist",
    "mathjs": APP / "node_modules/mathjs/lib/browser",
    "fonts": APP / "node_modules/@fontsource",
}
SESSIONS.mkdir(exist_ok=True)
CACHE.mkdir(exist_ok=True)

SURFACE_NOTE = (
    "Surface: the Catch-up chat app. It renders Markdown, KaTeX math, plot/mermaid/svg blocks and "
    "images. Follow the 'Chat app formatting' section of AGENTS.md, not the terminal rule. "
    "Today is {today}. Course folder: courses/{course}/."
)


def surface_note(sess):
    note = SURFACE_NOTE.format(today=time.strftime("%A %Y-%m-%d"), course=sess["course"])
    return note + (" " + sess["calendar_note"] if sess.get("calendar_note") else "")


CLAUDE_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write",
                "Bash(.venv/bin/python:*)", "Bash(pdftoppm:*)", "Bash(ls:*)"]

_running = {}  # session id -> Popen
_lock = threading.Lock()


# ---------- storage ----------

def load_session(sid):
    p = SESSIONS / f"{sid}.json"
    return json.loads(p.read_text()) if p.exists() else None


def save_session(s):
    s["updated"] = time.time()
    tmp = SESSIONS / f".{s['id']}.tmp"
    tmp.write_text(json.dumps(s, indent=1))
    tmp.replace(SESSIONS / f"{s['id']}.json")


def list_sessions():
    out = []
    for p in SESSIONS.glob("*.json"):
        try:
            s = json.loads(p.read_text())
        except Exception:
            continue
        out.append({k: s.get(k) for k in ("id", "title", "course", "engine", "model", "updated", "created", "next_question")}
                   | {"turns": sum(1 for m in s.get("messages", []) if m["role"] == "user")})
    return sorted(out, key=lambda s: s["updated"] or 0, reverse=True)


STATUS_RE = re.compile(r"\|\s*(mastered \(placed\)|mastered|in progress|shaky|queued|no notes yet)\s*\|\s*$", re.I)


def course_summary(slug):
    cdir = COURSES / slug
    meta = json.loads((cdir / "course.json").read_text()) if (cdir / "course.json").exists() else {}
    rm = cdir / "roadmap.md"
    counts = {"mastered": 0, "shaky": 0, "in progress": 0, "queued": 0, "no notes yet": 0}
    title, next_class, next_exam = meta.get("course_code", slug), "", ""
    if rm.exists():
        for line in rm.read_text().splitlines():
            m = STATUS_RE.search(line)
            if m:
                k = m.group(1).lower()
                counts["mastered" if k.startswith("mastered") else k] += 1
            elif line.startswith("# ") and title == meta.get("course_code", slug):
                title = line[2:].split("·")[0].strip() if "·" in line else line[2:].strip()
            elif line.lower().startswith("- next class:"):
                next_class = line.split(":", 1)[1].strip()
            elif line.lower().startswith("- next exam:"):
                next_exam = line.split(":", 1)[1].strip()
    return {"slug": slug, "title": title, "name": meta.get("name", slug), "has_roadmap": rm.exists(),
            "counts": counts, "next_class": next_class, "next_exam": next_exam}


def courses():
    return [course_summary(d.name) for d in sorted(COURSES.iterdir()) if d.is_dir() and (d / "course.json").exists()]


def _cells(line):
    """Split a Markdown table row on unescaped pipes, preserving \\| inside math."""
    return [c.strip().replace(r"\|", "|") for c in re.split(r"(?<!\\)\|", line.strip())[1:-1]]


def study_plan(slug, today=None):
    """Read the existing queue without changing its order or mastery decisions."""
    path = COURSES / slug / "roadmap.md"
    markdown = path.read_text() if path.exists() else ""
    lectures, current, fast_path, section = [], None, "", ""
    in_fast_path = False
    for line in markdown.splitlines():
        if re.match(r"#{1,2} ", line):
            section = line.lstrip("#").strip()
        if line.startswith("## "):
            in_fast_path = "fast path" in line.lower()
        elif in_fast_path and line.strip() and not line.startswith("#"):
            fast_path += ("\n" if fast_path else "") + line.strip()
        if line.startswith("### "):
            parts = [p.strip() for p in line[4:].split("·")]
            lec = parts[0] if re.fullmatch(r"L\d+", parts[0]) else ""
            current = {"title": line[4:].strip(), "source": "", "concepts": [], "section": section, "lec": lec,
                       "when": parts[1] if lec and len(parts) > 2 else "",
                       "name": parts[-1] if lec and len(parts) > 1 else line[4:].strip()}
            lectures.append(current)
        elif current and line.startswith("Source:"):
            current["source"] = line[7:].strip()
        elif current and line.startswith("|") and STATUS_RE.search(line):
            cells = _cells(line)
            if len(cells) == 5:
                current["concepts"].append(dict(zip(("id", "title", "pages", "prerequisites", "status"), cells)))
    exam = exam_plan(markdown, lectures, today)
    for lec in lectures:
        lec["in_scope"] = bool(lec.pop("key_in_scope", False))
    return {"course": slug, "lectures": lectures, "fast_path": fast_path, "markdown": markdown, "exam": exam}


# ---------- exam prep (ported from a course's progress-graphic script) ----------

_MONTHS = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}
_WEEKDAY = r"\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?"
_NUM_DATE = re.compile(_WEEKDAY + r",?\s+(\d{1,2})/(\d{1,2})\b", re.I)
_WORD_DATE = re.compile(_WEEKDAY + r",?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b", re.I)


def _infer_year(month, day, today=None):
    """Roadmaps write 'Fri Nov 20' or 'Thu 11/12' with no year: take the year closest to today."""
    today = today or date.today()
    best = None
    for y in (today.year - 1, today.year, today.year + 1):
        try:
            d = date(y, month, day)
        except ValueError:
            continue
        if best is None or abs((d - today).days) < abs((best - today).days):
            best = d
    return best


def find_date(text, today=None):
    """Earliest 'Thu 11/12' or 'Fri Nov 20' style date in the text, as a date, else None."""
    hits = []
    m = _NUM_DATE.search(text)
    if m:
        hits.append((m.start(), int(m.group(1)), int(m.group(2))))
    m = _WORD_DATE.search(text)
    if m:
        hits.append((m.start(), _MONTHS[m.group(1)[:3].lower()], int(m.group(2))))
    for _, month, day in sorted(hits):
        d = _infer_year(month, day, today)
        if d:
            return d
    return None


def _strip_parens(s):
    prev = None
    while prev != s:
        prev, s = s, re.sub(r"\([^()]*\)", " ", s)
    return s


def lecture_scope(text):
    """'covering **L10–12 and L14–20** (… L21 was dropped …)' -> L10..L12, L14..L20.
    Parenthetical asides are dropped first, since they mention lectures that are NOT in scope."""
    out = []
    for a, b in re.findall(r"\bL(\d+)(?:\s*[–—-]\s*L?(\d+))?", _strip_parens(text.replace("**", ""))):
        lo, hi = int(a), int(b) if b else int(a)
        out += [f"L{n}" for n in range(lo, hi + 1)] if 0 <= hi - lo <= 60 else [f"L{lo}"]
    return list(dict.fromkeys(out))


def _scope_text(scope):
    nums = sorted(int(s[1:]) for s in scope)
    runs = []
    for n in nums:
        if runs and n == runs[-1][1] + 1:
            runs[-1][1] = n
        else:
            runs.append([n, n])
    return ", ".join(f"L{a}" if a == b else f"L{a}–{b}" for a, b in runs)


def _expand_ids(cell, order, pos):
    """'14.4 → 10.1–10.4 → 11.1–11.4' or '15.1–15.4, 16.1' -> ids; ranges follow roadmap order."""
    ids = []
    for a, b in re.findall(r"(\d+\.\d+)(?:\s*[–—-]\s*(\d+\.\d+))?", cell):
        if b and a in pos and b in pos and pos[a] <= pos[b]:
            ids += order[pos[a]:pos[b] + 1]
        else:
            ids += [x for x in (a, b) if x in pos]
    return list(dict.fromkeys(ids))


def exam_plan(markdown, lectures, today=None):
    """Next exam, its lecture scope and the day-by-day plan table, if the roadmap has them."""
    bullet = next((l.split(":", 1)[1].strip() for l in markdown.splitlines()
                   if l.lower().startswith("- next exam:")), "")
    when = find_date(_strip_parens(bullet.replace("**", "")), today) if bullet else None
    if not when:
        return None
    clean = bullet.replace("**", "")
    name = re.split(r",|" + _WEEKDAY, clean, maxsplit=1, flags=re.I)[0].strip() or "Next exam"
    scope = lecture_scope(bullet)
    # Scope: the lectures named in the bullet; if it names none, everything ahead of a "Later"/"After" section.
    for lec in lectures:
        if scope:
            lec["key_in_scope"] = lec["lec"] in scope
        else:
            lec["key_in_scope"] = not re.match(r"(later|after)\b", lec["section"], re.I)
    order = [c["id"] for lec in lectures if lec["key_in_scope"] for c in lec["concepts"]]
    pos = {cid: i for i, cid in enumerate(order)}

    plan, header, section = None, None, ""
    for line in markdown.splitlines():
        if line.startswith("#"):
            section = line.lstrip("#").strip()
            if plan:
                break
            header = None
            continue
        if not line.startswith("|"):
            if plan and line.strip():
                header = None
            continue
        cells = _cells(line)
        if not cells:
            continue
        if header is None:
            if cells[0].lower() == "day" and not plan:
                low = [c.lower() for c in cells]
                col = lambda word, fallback: next((i for i, c in enumerate(low) if word in c), fallback)
                header = {"day": 0, "block": col("block", 1), "concepts": col("concept", 2), "practice": col("practice", 3)}
                plan = {"title": section, "days": []}
            continue
        if re.fullmatch(r"[\s:|-]*", line):
            continue
        d = find_date(cells[0], today or when)
        if not d:
            continue
        get = lambda k: cells[header[k]] if header[k] < len(cells) else ""
        plan["days"].append({"date": d.isoformat(), "label": cells[0], "block": get("block"),
                             "ids": _expand_ids(get("concepts"), order, pos), "note": get("concepts"),
                             "practice": get("practice")})
    if plan and not plan["days"]:
        plan = None
    return {"name": name, "date": when.isoformat(), "detail": clean, "scope": scope,
            "scope_text": _scope_text(scope) if scope else "", "plan": plan}


# ---------- study calendar: one plan across every course ----------
#
# Inputs: ~/catchup/calendar.json (availability, pacing, tasks with hour estimates) plus every course's
# roadmap (exam dates/scope, concept statuses, deadline bullets). Output: day-by-day study blocks from
# today through the last upcoming exam, rebalanced from live roadmap statuses on every read. Today's
# concept blocks are frozen on first read (app/cache/calendar_today.json) so they don't move mid-day.

CALENDAR_CFG = ROOT / "calendar.json"
CALENDAR_MD = ROOT / "CALENDAR.md"
CAL_FREEZE = CACHE / "calendar_today.json"
WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
CAL_DEFAULTS = {"minutes_per_concept": 20, "recheck_minutes": 10, "block_minutes": 90, "review_hours": 2,
                "warmup_hours": 1, "horizon_days": 21, "weekly_hours": {d: 4 for d in WEEKDAYS},
                "days": {}, "tasks": [], "start_times": {}, "bedtime": "23:30", "started": None,
                "habits": {"treat": "", "checklist": ["Phone in another room, not just face down", "Water within reach",
                                                      "Notes for this block open"]}}
HHMM = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


def _raw_calendar_cfg():
    if not CALENDAR_CFG.exists():
        return {}
    try:
        raw = json.loads(CALENDAR_CFG.read_text())
    except json.JSONDecodeError as e:
        raise ValueError(f"calendar.json is not valid JSON (line {e.lineno}): {e.msg}")
    if not isinstance(raw, dict):
        raise ValueError("calendar.json must hold a JSON object.")
    return raw


def load_calendar_cfg():
    raw = _raw_calendar_cfg()
    cfg = CAL_DEFAULTS | raw
    cfg["weekly_hours"] = CAL_DEFAULTS["weekly_hours"] | (raw.get("weekly_hours") or {})
    cfg["days"] = raw.get("days") or {}
    cfg["tasks"] = raw.get("tasks") or []
    cfg["start_times"] = {k: v for k, v in (raw.get("start_times") or {}).items() if isinstance(v, str) and HHMM.fullmatch(v)}
    cfg["habits"] = CAL_DEFAULTS["habits"] | (raw.get("habits") or {})
    if not (isinstance(cfg.get("bedtime"), str) and HHMM.fullmatch(cfg["bedtime"])):
        cfg["bedtime"] = CAL_DEFAULTS["bedtime"]
    return cfg


def save_calendar_cfg(raw):
    tmp = CALENDAR_CFG.with_name(".calendar.json.tmp")
    tmp.write_text(json.dumps(raw, indent=2, ensure_ascii=False) + "\n")
    tmp.replace(CALENDAR_CFG)


def availability(day, cfg):
    """Net study hours on a date: a per-date override in calendar.json, else the weekly default.
    This is the one seam for another availability source later (e.g. a personal calendar)."""
    v = cfg["days"].get(day.isoformat())
    if v is None:
        v = cfg["weekly_hours"].get(WEEKDAYS[day.weekday()], 0)
    try:
        return max(0.0, min(24.0, float(v)))
    except (TypeError, ValueError):
        return 0.0


def _date_hits(text, today):
    hits = [(m.start(), m.end(), int(m.group(1)), int(m.group(2))) for m in _NUM_DATE.finditer(text)]
    hits += [(m.start(), m.end(), _MONTHS[m.group(1)[:3].lower()], int(m.group(2))) for m in _WORD_DATE.finditer(text)]
    out = []
    for start, end, month, day in sorted(hits):
        d = _infer_year(month, day, today)
        if d:
            out.append((start, end, d))
    return out


_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_TIME = re.compile(r"^[\s,]*(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:[–-]\s*\d{1,2}(?::\d{2})?\s*)?(?:am|pm))", re.I)


def calendar_events(slug, title, markdown, today=None):
    """Dated exams, deadlines and classes from a roadmap's header bullets (everything above the first ##)."""
    today = today or date.today()
    events, parent = [], ""
    for line in markdown.splitlines():
        if line.startswith("## "):
            break
        m = re.match(r"^(\s*)[-*] (.*)", line)
        if not m:
            continue
        indent, text = len(m.group(1)), _LINK.sub(r"\1", m.group(2)).replace("**", "")
        key, sep, rest = text.partition(":")
        key = key.strip().lower() if sep and len(key) <= 30 and indent == 0 else ""
        if indent == 0:
            parent = key
        if key == "next exam" or key == "final":
            kind = "exam"
        elif key == "next class" and indent == 0:
            kind = "class"
        elif "deadline" in key or "homework" in key or (indent and "deadline" in parent) or re.search(r"\bdue\b", text, re.I):
            kind = "deadline"
        else:
            continue
        body, first = (rest if key else text), True
        for seg in re.split(r"(?<=[.;])\s+(?=[A-Z])", _strip_parens(body)):
            seg = re.sub(r"^\s*(?:then|after that|also)\b[:,]?\s*", "", seg, flags=re.I)
            hits = _date_hits(seg, today)
            if not hits:
                continue
            # Only an exam bullet's first dated sentence is the exam ("Wed Nov 18 is the review lecture" is a class).
            seg_kind, first = ("class" if kind == "exam" and not first else kind), False
            start, end, when = hits[0]
            name = re.sub(r"\b(?:due|by|on|is|was)\s*$", "", seg[:start].strip(" ,;:—–-"), flags=re.I).strip(" ,;:—–-")
            if key == "final" and seg_kind == "exam":
                name = "Final exam"
            elif len(name) < 3:
                name = seg[end:].strip(" ,;:—–-.").split(". ")[0]
                name = re.sub(r"^(?:is|are|will be)\s+(?:the\s+)?", "", name, flags=re.I)
            if kind == "deadline" and key and "deadline" not in key and "homework" not in key and len(name) < 3:
                name = key.capitalize()
            tm = _TIME.match(seg[end:])
            events.append({"date": when.isoformat(), "course": slug, "course_title": title, "kind": seg_kind,
                           "title": _short(name or kind.capitalize(), 70), "time": tm.group(1).strip() if tm else ""})
    seen, out = set(), []
    for e in events:
        k = (e["date"], e["kind"], e["title"].lower())
        if k not in seen:
            seen.add(k)
            out.append(e)
    return out


def _id_ranges(ids, order):
    """['9.1','9.2','9.3','10.1'] -> '9.1–9.3, 10.1': runs follow roadmap order within one lecture."""
    pos = {cid: i for i, cid in enumerate(order)}
    runs = []
    for cid in ids:
        prev = runs[-1][1] if runs else None
        if prev and cid in pos and prev in pos and pos[cid] == pos[prev] + 1 and cid.split(".")[0] == prev.split(".")[0]:
            runs[-1][1] = cid
        else:
            runs.append([cid, cid])
    return ", ".join(a if a == b else f"{a}–{b}" for a, b in runs)


def _slash(d):
    return f"{WEEKDAYS[d.weekday()].capitalize()} {d.month}/{d.day}"


def _load_freeze(today, hours):
    try:
        f = json.loads(CAL_FREEZE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None
    return f if f.get("date") == today.isoformat() and f.get("hours") == hours else None


def study_calendar(today=None, cfg=None, freeze=True):
    today = today or date.today()
    cfg = cfg or load_calendar_cfg()
    mins = lambda c: cfg["recheck_minutes"] if c["status"] == "shaky" else cfg["minutes_per_concept"]
    infos = courses()
    exams, events, warnings, statuses = [], [], [], {}
    for info in infos:
        slug = info["slug"]
        plan = study_plan(slug, today)
        statuses[slug] = {c["id"]: c["status"].lower() for l in plan["lectures"] for c in l["concepts"]}
        events += calendar_events(slug, info["title"], plan["markdown"], today)
        ex = plan["exam"]
        if not ex:
            continue
        when = date.fromisoformat(ex["date"])
        if when < today or (when - today).days > cfg["horizon_days"]:
            continue
        scope = [dict(c, lec=l["lec"], lecture=_strip_parens(l["name"]).strip()) for l in plan["lectures"] if l["in_scope"] for c in l["concepts"]]
        live = [c for c in scope if c["status"].lower() != "no notes yet"]
        todo = [c for c in live if not c["status"].lower().startswith("mastered")]
        rank = {"shaky": 0, "in progress": 1}
        todo.sort(key=lambda c: rank.get(c["status"].lower(), 2))  # stable: roadmap order within each group
        exams.append({"course": slug, "course_title": info["title"], "name": ex["name"], "date": ex["date"], "when": when,
                      "scope_text": ex["scope_text"], "order": [c["id"] for c in scope],
                      "concepts": {c["id"]: c for c in scope}, "todo": todo, "total": len(live),
                      "no_notes": len(scope) - len(live)})
    exams.sort(key=lambda e: e["when"])
    by_course = {e["course"]: e for e in exams}

    last = max(e["when"] for e in exams) if exams else today + timedelta(days=6)
    days = [today + timedelta(days=i) for i in range((last - today).days + 1)]
    hours = {d: availability(d, cfg) for d in days}
    free = {d: round(hours[d] * 60) for d in days}
    fixed = {d: [] for d in days}  # warmups, tasks, reviews

    def take(d, minutes):
        got = max(0, min(free[d], minutes))
        free[d] -= got
        return got

    for e in exams:  # exam-day warm-up, then the review/mock on the last free day before it
        got = take(e["when"], round(cfg["warmup_hours"] * 60)) if e["when"] in free else 0
        if got:
            fixed[e["when"]].append({"kind": "warmup", "course": e["course"], "minutes": got,
                                     "title": f"Warm-up before {e['name']}",
                                     "detail": "Shaky concepts and the formula sheet, quick checks only"})
        need = round(cfg["review_hours"] * 60)
        before = [d for d in days if d < e["when"]]
        spot = next((d for d in reversed(before) if free[d] >= need), None) or next((d for d in reversed(before) if free[d]), None)
        if spot:
            got = take(spot, need)
            fixed[spot].append({"kind": "review", "course": e["course"], "minutes": got, "title": f"Review for {e['name']}",
                                "detail": "Mixed mock in exam format, then everything still shaky"})
            if got < need:
                warnings.append(f"{e['course_title']} {e['name']}: only {got} of {need} review minutes fit before the exam.")
        elif need:
            warnings.append(f"{e['course_title']} {e['name']}: no study time left before the exam for a review block.")

    tasks = []
    for i, t in enumerate(cfg["tasks"]):
        try:
            due, need = date.fromisoformat(t["due"]), round(float(t.get("hours", 0)) * 60)
        except (KeyError, TypeError, ValueError):
            warnings.append(f"calendar.json task #{i + 1} needs a \"due\" date (YYYY-MM-DD) and \"hours\".")
            continue
        task = {"index": i, "course": t.get("course", ""), "title": t.get("title", "Task"), "due": due.isoformat(),
                "hours": t.get("hours", 0), "done": bool(t.get("done")), "reserved": 0}
        tasks.append(task)
        if task["done"] or due < today or due > last or need <= 0:
            continue
        for d in reversed([d for d in days if d <= due]):
            got = take(d, need)
            if got:
                fixed[d].append({"kind": "task", "course": task["course"], "minutes": got, "title": task["title"],
                                 "detail": f"Due {_slash(due)}" + (" (today)" if d == due else ""), "due_today": d == due})
                need -= got
                task["reserved"] += got
            if need <= 0:
                break
        if need > 0:
            warnings.append(f"{task['title']}: {need / 60:.1f} h of the {task['hours']} h estimate don't fit before it's due.")

    queues = {e["course"]: list(e["todo"]) for e in exams}
    assigned = {d: {e["course"]: [] for e in exams} for d in days}
    frozen = _load_freeze(today, hours[today]) if freeze else None
    if frozen:
        for slug, items in frozen.get("assigned", {}).items():
            e = by_course.get(slug)
            if not e:
                continue
            for cid, m in items:
                if cid in e["concepts"]:
                    assigned[today][slug].append(cid)
                    free[today] = max(0, free[today] - m)
            queues[slug] = [c for c in queues[slug] if c["id"] not in assigned[today][slug]]
    for d in days:
        if d == today and frozen:
            continue
        active = [e for e in exams if d < e["when"] and queues[e["course"]]]
        if not active or free[d] <= 0:
            continue
        # Urgency: minutes still needed ÷ free minutes left before that exam. The day is split in that ratio.
        weight = {}
        for e in active:
            need = sum(mins(c) for c in queues[e["course"]])
            room = sum(free[x] for x in days if d <= x < e["when"])
            weight[e["course"]] = need / max(room, 1)
        total_w = sum(weight.values()) or 1
        share = {k: free[d] * w / total_w for k, w in weight.items()}
        got = {k: 0 for k in weight}
        while True:
            cands = [e for e in active if queues[e["course"]] and mins(queues[e["course"]][0]) <= free[d]]
            if not cands:
                break
            e = min(cands, key=lambda e: (got[e["course"]] / share[e["course"]] if share[e["course"]] else float("inf"), e["when"]))
            c = queues[e["course"]].pop(0)
            free[d] -= mins(c)
            got[e["course"]] += mins(c)
            assigned[d][e["course"]].append(c["id"])
    if freeze and not frozen:
        CAL_FREEZE.write_text(json.dumps({"date": today.isoformat(), "hours": hours[today], "assigned": {
            slug: [[cid, mins(by_course[slug]["concepts"][cid])] for cid in ids] for slug, ids in assigned[today].items()}}))

    for e in exams:
        left = queues[e["course"]]
        e["overflow"] = [c["id"] for c in left]
        if left:
            warnings.append(f"{e['course_title']} {e['name']}: {len(left)} concepts (~{sum(mins(c) for c in left) / 60:.1f} h) "
                            f"don't fit before {_slash(e['when'])}: {_id_ranges(e['overflow'], e['order'])}. "
                            "Add hours or cover them in the review block.")

    def concept_blocks(d, slug):
        e, ids = by_course[slug], assigned[d][slug]
        out, cur, cur_m = [], [], 0
        for cid in ids:
            m = mins(e["concepts"][cid])
            if cur and cur_m + m > cfg["block_minutes"]:
                out.append((cur, cur_m))
                cur, cur_m = [], 0
            cur.append(cid)
            cur_m += m
        if cur:
            out.append((cur, cur_m))
        blocks = []
        for ids, m in out:
            lecs = list(dict.fromkeys((e["concepts"][i]["lec"], e["concepts"][i]["lecture"]) for i in ids))
            title = f"{lecs[0][0]} · {lecs[0][1]}" if len(lecs) == 1 else " + ".join(l for l, _ in lecs)
            text = _id_ranges(ids, e["order"])
            done_ids = [i for i in ids if e["concepts"][i]["status"].lower().startswith("mastered")]
            done = len(done_ids)
            names = "; ".join(f"{i} {e['concepts'][i]['title'].split(':')[0][:60]}" for i in ids)
            blocks.append({"kind": "concepts", "course": slug, "minutes": m, "title": title, "detail": text, "ids": ids,
                           "done_count": done, "done_ids": done_ids, "prompt":
                           f"Calendar block for {e['name']} ({_slash(e['when'])}): work through {text} ({names}). "
                           "Placement-check each one first and skip what I already know. One question at a time."})
        return blocks

    titles = {i["slug"]: i["title"] for i in infos}
    out_days = []
    for d in days:
        studied = [concept_blocks(d, e["course"]) for e in exams if assigned[d][e["course"]]]
        interleaved = [b for group in zip_longest(*studied) for b in group if b]
        fx = fixed[d]
        order = ([b for b in fx if b["kind"] == "warmup"] + [b for b in fx if b["kind"] == "task" and b.get("due_today")] +
                 interleaved + [b for b in fx if b["kind"] == "task" and not b.get("due_today")] +
                 [b for b in fx if b["kind"] == "review"])
        for b in order:
            b["course_title"] = titles.get(b["course"], b["course"])
            b.setdefault("ids", [])
            b.setdefault("done_count", 0)
            b.setdefault("done_ids", [])
            b["done"] = bool(b["ids"]) and b["done_count"] == len(b["ids"])
            if b["kind"] == "review":
                b["prompt"] = f"Calendar review block for {by_course[b['course']]['name']}: a mixed mock in exam format, " \
                              "unscaffolded questions across its scope, shaky concepts first. One question at a time."
            elif b["kind"] == "warmup":
                b["prompt"] = f"Exam-day warm-up for {by_course[b['course']]['name']}: quick checks on my shaky concepts " \
                              "and the formula sheet, one at a time."
            elif b["kind"] == "task":
                b["prompt"] = f"I'm working on {b['title']} ({b['detail'].lower()}). Help me one question at a time " \
                              "without doing steps for me."
        day_events = [ev for ev in events if ev["date"] == d.isoformat()]
        for ev in day_events:
            t = next((t for t in tasks if t["due"] == ev["date"] and t["course"] == ev["course"]), None)
            ev["task"] = t and {"title": t["title"], "hours": t["hours"], "done": t["done"]}
        out_days.append({"date": d.isoformat(), "label": _slash(d), "today": d == today, "hours": hours[d],
                         "start_time": cfg["start_times"].get(d.isoformat()),
                         "eve_of_exam": any(e["when"] == d + timedelta(days=1) for e in exams),
                         "override": d.isoformat() in cfg["days"], "free": free[d],
                         "events": day_events, "blocks": order})
    # Tasks with no matching roadmap deadline still need a marker on their due day.
    for t in tasks:
        day = next((x for x in out_days if x["date"] == t["due"]), None)
        if day and not any(ev["kind"] == "deadline" and ev["course"] == t["course"] for ev in day["events"]):
            day["events"].append({"date": t["due"], "course": t["course"], "course_title": titles.get(t["course"], t["course"]),
                                  "kind": "deadline", "title": t["title"], "time": "",
                                  "task": {"title": t["title"], "hours": t["hours"], "done": t["done"]}})

    now = None
    for x in out_days:
        if x["date"] < today.isoformat():
            continue
        i = next((i for i, b in enumerate(x["blocks"]) if not b["done"]), None)
        if i is not None:
            now = {"date": x["date"], "index": i}
            break
    log = update_mastery_log(today, statuses) if freeze else load_mastery_log()
    ledger = study_ledger(today, log)
    exam_out = []
    for e in exams:
        st = [c["status"].lower() for c in e["concepts"].values() if c["status"].lower() != "no notes yet"]
        mastered = sum(s.startswith("mastered") for s in st)
        scheduled = sum(mins(e["concepts"][cid]) for d in days for cid in assigned[d][e["course"]])
        exam_out.append({"course": e["course"], "course_title": e["course_title"], "name": e["name"], "date": e["date"],
                         "label": _slash(e["when"]), "days_left": (e["when"] - today).days, "scope_text": e["scope_text"],
                         "total": e["total"], "mastered": mastered, "shaky": st.count("shaky"),
                         "in_progress": st.count("in progress"), "queued": e["total"] - mastered - st.count("shaky") - st.count("in progress"),
                         "no_notes": e["no_notes"], "remaining_minutes": sum(mins(c) for c in e["todo"]),
                         "scheduled_minutes": scheduled, "overflow": e["overflow"], "fits": not e["overflow"],
                         "pace": exam_pace(e, today, log, ledger, {d: hours[d] for d in days}),
                         "field": [{"lec": l, "lecture": name, "concepts": [
                             {"id": c["id"], "title": c["title"], "status": c["status"].lower()} for c in e["concepts"].values()
                             if c["lec"] == l and c["status"].lower() != "no notes yet"]}
                             for l, name in dict.fromkeys((c["lec"], c["lecture"]) for c in e["concepts"].values())]})
    return {"today": today.isoformat(), "generated": time.strftime("%Y-%m-%d %H:%M"), "exams": exam_out,
            "days": out_days, "tasks": tasks, "warnings": warnings, "now": now, "ledger": ledger,
            "habits": {"bedtime": cfg["bedtime"], "treat": cfg["habits"].get("treat", ""),
                       "checklist": cfg["habits"].get("checklist", [])},
            "yesterday": _yesterday(today, cfg, ledger),
            "settings": {k: cfg[k] for k in ("minutes_per_concept", "recheck_minutes", "block_minutes", "review_hours",
                                              "warmup_hours", "weekly_hours")}}


def _yesterday(today, cfg, ledger):
    """Whether yesterday had study time planned but little happened, so the page can say so plainly once."""
    y = today - timedelta(days=1)
    started = cfg.get("started")
    if not started or y.isoformat() < started or availability(y, cfg) < 1:
        return None
    d = next((x for x in ledger["days"] if x["date"] == y.isoformat()), None)
    if not d or d["minutes"] >= 20 or d["mastered"]:
        return None
    return {"date": y.isoformat(), "hours": availability(y, cfg), "minutes": d["minutes"]}


def habits_note(cal, now=None):
    """Long-day, late-night and night-before-exam cues for the tutor (retrieval over rereading; protect sleep)."""
    now = now or time.localtime()
    out = []
    mins = (cal.get("ledger") or {}).get("today", {}).get("minutes", 0)
    if mins >= 150:
        out.append(f"He has studied {mins} min today: keep to retrieval questions (no recaps to reread), and if two answers "
                   "in a row slip, suggest a 10-minute break.")
    bed = cal.get("habits", {}).get("bedtime", "23:30")
    bh, bm = map(int, bed.split(":"))
    left = (bh * 60 + bm) - (now.tm_hour * 60 + now.tm_min)
    # Up to 6 h after bedtime counts as past it (00:30 is 1 h past 23:30); anything else is before the next one.
    left = left - 1440 if left > 1080 else left + 1440 if left < -360 else left
    if left <= 60:
        out.append(f"It's {'past' if left < 0 else 'close to'} his bedtime ({bed}): don't start a new concept; "
                   "help him wrap up with a 'Next question:' line.")
    if cal["days"] and cal["days"][0].get("eve_of_exam"):
        out.append("He has an exam tomorrow: favour quick mixed checks over new material, and protect his sleep.")
    return " ".join(out)


def calendar_exam_days(cal, slug):
    """The calendar's days for one course, in exam_plan's day shape, so the Exam prep tab shows the real schedule."""
    ex = next((e for e in cal["exams"] if e["course"] == slug), None)
    if not ex:
        return None
    out = []
    for d in cal["days"]:
        bl = [b for b in d["blocks"] if b["course"] == slug and b["kind"] != "task"]
        if not bl and d["date"] != ex["date"]:
            continue
        ids = [i for b in bl for i in b["ids"]]
        out.append({"date": d["date"], "label": d["label"], "block": " + ".join(b["title"] for b in bl) or ex["name"],
                    "ids": ids, "note": "; ".join(b["detail"] for b in bl if not b["ids"]), "practice": ""})
        if d["date"] >= ex["date"]:
            break
    return {"title": "Study calendar (all courses)", "days": out} if out else None


def _blocks_line(blocks):
    return "; ".join(f"{b['course_title']} {b['title']}" + (f" · {b['detail']}" if b["detail"] else "") +
                     (f" ({b['done_count']}/{len(b['ids'])} done)" if b["ids"] else "") for b in blocks)


def calendar_note(cal, slug):
    """One line for the tutor's system prompt: where this course sits in today's cross-course plan."""
    today = cal["days"][0] if cal["days"] else None
    if not today or not cal["exams"]:
        return ""
    mine = [b for b in today["blocks"] if b["course"] == slug]
    other = [b for b in today["blocks"] if b["course"] != slug and not b["done"]]
    exams = ", ".join(f"{e['course_title']} {e['name']} {e['label']} ({e['mastered']}/{e['total']} mastered)" for e in cal["exams"])
    s = f"Study calendar (CALENDAR.md). Exams: {exams}. "
    s += f"Today's {mine[0]['course_title']} blocks: {_blocks_line(mine)}. " if mine else "No block for this course is scheduled today. "
    if other:
        s += f"Other blocks today: {_blocks_line(other)}. "
    s += "Stay inside today's block for this course; when it is done, say so and name the next block."
    h = habits_note(cal)
    return s + (" " + h if h else "")


def write_calendar_md(cal):
    lines = ["# Study calendar", "",
             f"Generated by the Catch-up app at {cal['generated']}; don't edit. Change availability or tasks in "
             "calendar.json. The plan rebalances from the roadmap statuses every time the app reads it; today's blocks "
             "stay fixed for the day.", "", "## Exams"]
    for e in cal["exams"]:
        lines.append(f"- {e['course_title']} · {e['name']} · {e['label']} ({e['days_left']} days): {e['mastered']}/{e['total']} "
                     f"mastered, {e['shaky']} shaky, ~{e['remaining_minutes'] / 60:.1f} h of concepts left"
                     + (f". Scope {e['scope_text']}" if e["scope_text"] else "") + ("" if e["fits"] else ". DOESN'T FIT, see warnings"))
    if not cal["exams"]:
        lines.append("- None in the next few weeks.")
    if cal["warnings"]:
        lines += ["", "## Warnings"] + [f"- {w}" for w in cal["warnings"]]
    lines += ["", "## Plan"]
    for d in cal["days"]:
        lines += ["", f"### {d['label']}{' (today)' if d['today'] else ''} · {d['hours']:g} h available"]
        for ev in d["events"]:
            lines.append(f"- {ev['kind'].upper()}: {ev['course_title']} {ev['title']}" + (f", {ev['time']}" if ev["time"] else ""))
        for i, b in enumerate(d["blocks"], 1):
            lines.append(f"{i}. {b['course_title']} · {b['title']}" + (f" · {b['detail']}" if b["detail"] else "") +
                         f" · {b['minutes']} min" + (f" · {b['done_count']}/{len(b['ids'])} done" if b["ids"] else ""))
        if not d["blocks"]:
            lines.append("- Nothing scheduled.")
    text = "\n".join(lines) + "\n"
    tmp = CALENDAR_MD.with_name(".CALENDAR.md.tmp")
    tmp.write_text(text)
    tmp.replace(CALENDAR_MD)
    return text


# ---------- motivation: mastery log, study ledger, pace, struggle signal, cliffhanger ----------

MASTERY_LOG = CACHE / "mastery_log.json"
ACTIVE_GAP = 10 * 60   # a gap this long or shorter between messages counts in full as study time
BREAK_GAP = 30 * 60    # 10–30 min counts as 10 min; longer means he left


def load_mastery_log():
    try:
        log = json.loads(MASTERY_LOG.read_text())
        return log if isinstance(log, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def update_mastery_log(today, statuses):
    """First date each concept was seen mastered. Anything already mastered when the log (or a course) is new
    is recorded as "earlier", so the ledger never credits old work to today."""
    seeding = not MASTERY_LOG.exists()
    log = load_mastery_log()
    changed = seeding
    for course, st in statuses.items():
        new_course = course not in log
        seen = log.setdefault(course, {})
        for cid, status in st.items():
            if status.startswith("mastered") and cid not in seen:
                seen[cid] = "earlier" if seeding or new_course else today.isoformat()
                changed = True
        changed = changed or new_course
    if changed:
        tmp = MASTERY_LOG.with_name(f".mastery_log.{uuid.uuid4().hex[:8]}.tmp")  # requests can overlap
        tmp.write_text(json.dumps(log, indent=1, sort_keys=True))
        tmp.replace(MASTERY_LOG)
    return log


def study_ledger(today, log, span=14):
    """Active minutes per day (from chat message timestamps), concepts mastered per day, and the streak."""
    minutes = {}
    for p in SESSIONS.glob("*.json"):
        try:
            msgs = json.loads(p.read_text()).get("messages", [])
        except (json.JSONDecodeError, OSError):
            continue
        ts = sorted(float(m["ts"]) for m in msgs if m.get("ts"))
        for a, b in zip(ts, ts[1:]):
            gap = b - a
            credit = gap if gap <= ACTIVE_GAP else ACTIVE_GAP if gap <= BREAK_GAP else 0
            day = date.fromtimestamp(b)
            minutes[day] = minutes.get(day, 0) + credit / 60
    mastered = {}
    for course, seen in log.items():
        for cid, when in seen.items():
            if when != "earlier":
                mastered.setdefault(when, []).append({"course": course, "id": cid})
    active = lambda d: minutes.get(d, 0) >= 20 or bool(mastered.get(d.isoformat()))
    streak, d = 0, today if active(today) else today - timedelta(days=1)
    while active(d):
        streak += 1
        d -= timedelta(days=1)
    days = [{"date": (today - timedelta(days=i)).isoformat(), "minutes": round(minutes.get(today - timedelta(days=i), 0)),
             "mastered": len(mastered.get((today - timedelta(days=i)).isoformat(), []))} for i in range(span - 1, -1, -1)]
    return {"today": {"minutes": days[-1]["minutes"], "mastered": mastered.get(today.isoformat(), [])},
            "streak": streak, "streak_today": active(today), "days": days}


def exam_pace(exam, today, log, ledger, hours):
    """Concepts per study day over his last three active days, and whether that finishes the exam's queue in time."""
    seen = log.get(exam["course"], {})
    scope = set(exam["concepts"])
    by_day = {}
    for cid, when in seen.items():
        if cid in scope and when != "earlier":
            by_day[when] = by_day.get(when, 0) + 1
    active = [d["date"] for d in ledger["days"] if d["minutes"] >= 20 or by_day.get(d["date"])][-3:]
    remaining = len(exam["todo"])
    study_days = [d for d, h in sorted(hours.items()) if d < exam["when"] and h > 0]
    needed = round(remaining / len(study_days), 1) if study_days else None
    # No dated mastery for this course yet (the log started after he'd begun): no history, so no pace claim.
    if not active or not by_day:
        return {"rate": None, "needed": needed, "finish": None, "on_track": None, "remaining": remaining}
    rate = round(sum(by_day.get(d, 0) for d in active) / len(active), 1)
    finish, left = None, remaining
    for d in study_days:
        if left <= 0:
            break
        left -= rate
        if left <= 0:
            finish = d.isoformat()
    if remaining == 0:
        finish = today.isoformat()
    return {"rate": rate, "needed": needed, "finish": finish, "on_track": finish is not None, "remaining": remaining}


HELP_PROMPTS = ("give me a hint for the current question", "break the current question into a smaller step",
                "explain the current idea another way")
STUCK = re.compile(r"\b(i\s*(?:still\s*)?do(?:n'?t|\s+not)\s+(?:get|understand|know|see)|idk|confused|i'?m\s+lost|no\s+idea|"
                   r"(?:i'?m\s+)?stuck|makes?\s+no\s+sense|don'?t\s+remember)\b", re.I)


def struggle_note(sess, window=6, threshold=3):
    """A cue for the tutor when his recent messages are mostly help requests or 'I don't get it'."""
    users = [m.get("text") or "" for m in sess.get("messages", []) if m["role"] == "user"][-window:]
    n = sum(1 for t in users if t.strip().lower().startswith(HELP_PROMPTS) or STUCK.search(t))
    if n < threshold:
        return ""
    return (f"Struggle signal: {n} of his last {len(users)} messages asked for help or said he's stuck. Follow AGENTS.md "
            "'When he's stuck': encouraging and specific, a smaller step, and never call a wrong or partial answer right.")


NEXT_Q = re.compile(r"^[\s>*_-]*next question\s*[:：]\s*\**\s*(.+?)\s*$", re.I | re.M)


def next_question(reply):
    """The cliffhanger a wrap-up ends with ("Next question: …"), if the reply has one."""
    hits = NEXT_Q.findall(reply or "")
    return hits[-1].strip(" *_") if hits else None


# ---------- shortcuts (his own \name → text, merged over the built-ins in symbols.js) ----------

SHORTCUTS = ROOT / "shortcuts.json"
SHORTCUT_NAME = re.compile(r"[A-Za-z][A-Za-z0-9]{0,31}")


def load_shortcuts():
    try:
        raw = json.loads(SHORTCUTS.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return {k: v for k, v in raw.items() if isinstance(v, str) and SHORTCUT_NAME.fullmatch(k) and 0 < len(v) <= 64} \
        if isinstance(raw, dict) else {}


def save_shortcuts(d):
    tmp = SHORTCUTS.with_name(".shortcuts.json.tmp")
    tmp.write_text(json.dumps(dict(sorted(d.items(), key=lambda kv: kv[0].lower())), indent=2, ensure_ascii=False) + "\n")
    tmp.replace(SHORTCUTS)


def course_materials(slug):
    out = []
    folder = COURSES / slug / "files"
    for path in sorted(folder.glob("*")):
        match = re.match(r"(\d+)_(.+)", path.name)
        # Match the original-file endpoint; never follow a symlink out of this course.
        if not match or not path.is_file() or not path.resolve().is_relative_to(folder.resolve()):
            continue
        fid, name = match.groups()
        out.append({"id": fid, "name": name, "type": path.suffix[1:].upper(),
                    "bytes": path.stat().st_size, "url": f"/file/{slug}/{fid}"})
    return out


def find_file(slug, fid):
    hits = list((COURSES / slug / "files").glob(f"{int(fid)}_*"))
    return hits[0] if hits else None


def render_page(slug, fid, page, dpi=110):
    src = find_file(slug, fid)
    if not src or src.suffix.lower() != ".pdf":
        return None
    out = CACHE / f"{slug}_{int(fid)}_{int(page)}_{dpi}.png"
    if not out.exists():
        prefix = out.with_suffix("")
        subprocess.run(["pdftoppm", "-png", "-r", str(dpi), "-f", str(page), "-l", str(page), "-singlefile",
                        str(src), str(prefix)], capture_output=True, timeout=60)
    return out if out.exists() else None


# ---------- engines ----------

def _short(s, n=90):
    s = " ".join(str(s).split())
    return s if len(s) <= n else s[: n - 1] + "…"


def tool_label(name, inp):
    inp = inp or {}
    path = inp.get("file_path") or inp.get("path") or inp.get("pattern") or ""
    path = str(path).replace(str(ROOT) + "/", "")
    if name == "Read":
        return f"Reading {path}" + (f" (pages {inp['pages']})" if inp.get("pages") else "")
    if name in ("Edit", "Write"):
        return f"Updating {path}"
    if name in ("Glob", "Grep"):
        return f"Searching {path}"
    if name == "Bash":
        return "Drawing / running: " + _short(inp.get("command", ""), 70)
    return name


def run_claude(sess, prompt, emit):
    cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
           "--model", sess.get("model") or "opus", "--permission-mode", "acceptEdits", "--strict-mcp-config",
           "--append-system-prompt", surface_note(sess),
           "--allowedTools", *CLAUDE_TOOLS]
    if sess.get("engine_session"):
        cmd += ["--resume", sess["engine_session"]]
    else:
        sess["engine_session"] = str(uuid.uuid4())
        cmd += ["--session-id", sess["engine_session"]]
    proc = subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, bufsize=1, start_new_session=True)
    proc.stdin.write(prompt)
    proc.stdin.close()
    _running[sess["id"]] = proc
    text, block_open, err = [], False, None
    for line in proc.stdout:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = ev.get("type")
        if t == "stream_event":
            e = ev["event"]
            if e.get("type") == "content_block_start" and e["content_block"].get("type") == "text":
                if text and not "".join(text).endswith("\n\n"):
                    text.append("\n\n")
                    emit({"t": "delta", "text": "\n\n"})
                block_open = True
            elif e.get("type") == "content_block_delta" and e["delta"].get("type") == "text_delta":
                text.append(e["delta"]["text"])
                emit({"t": "delta", "text": e["delta"]["text"]})
        elif t == "assistant":
            for b in ev["message"].get("content", []):
                if b.get("type") == "tool_use":
                    emit({"t": "status", "text": tool_label(b.get("name"), b.get("input"))})
        elif t == "result":
            if ev.get("is_error") or ev.get("subtype", "success") != "success":
                err = ev.get("result") or ev.get("subtype")
    proc.wait()
    if proc.returncode and not err and proc.returncode > 0:
        err = _short(proc.stderr.read(), 400) or f"claude exited {proc.returncode}"
    return "".join(text).strip(), err


def run_codex(sess, prompt, images, emit):
    base = ["--json", "--skip-git-repo-check", "-c", 'sandbox_mode="workspace-write"']
    if sess.get("model"):
        base += ["-m", sess["model"]]
    for img in images:
        base += ["-i", img]
    if sess.get("engine_session"):
        cmd = ["codex", "exec", "resume", sess["engine_session"], *base, "-"]
        if sess.get("calendar_note"):  # a resumed Codex thread has no system prompt to refresh
            prompt = "[" + sess["calendar_note"] + "]\n\n" + prompt
    else:
        cmd = ["codex", "exec", *base, "-"]
        prompt = "[" + surface_note(sess) + "]\n\n" + prompt
    proc = subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, bufsize=1, start_new_session=True)
    proc.stdin.write(prompt)
    proc.stdin.close()
    _running[sess["id"]] = proc
    text, err = [], None
    for line in proc.stdout:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = ev.get("type")
        if t == "thread.started":
            sess["engine_session"] = ev["thread_id"]
        elif t in ("item.started", "item.completed"):
            it = ev.get("item", {})
            kind = it.get("type")
            if kind == "agent_message" and t == "item.completed":
                chunk = ("\n\n" if text else "") + it.get("text", "")
                text.append(chunk)
                emit({"t": "delta", "text": chunk})
            elif kind == "command_execution" and t == "item.started":
                emit({"t": "status", "text": "Running: " + _short(it.get("command", ""), 70)})
            elif kind == "file_change" and t == "item.completed":
                emit({"t": "status", "text": "Updating " + ", ".join(
                    c.get("path", "").replace(str(ROOT) + "/", "") for c in it.get("changes", []))})
            elif kind == "reasoning" and t == "item.started":
                emit({"t": "status", "text": "Thinking…"})
            elif kind == "error" and "configuration" not in it.get("message", ""):
                err = it.get("message")
        elif t == "turn.failed":
            err = (ev.get("error") or {}).get("message", "turn failed")
    proc.wait()
    if proc.returncode and not err and proc.returncode > 0:
        err = _short(proc.stderr.read(), 400) or f"codex exited {proc.returncode}"
    return "".join(text).strip(), err


# ---------- HTTP ----------

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    server_version = "catchup/0.1"

    def log_message(self, fmt, *args):
        if os.environ.get("CATCHUP_LOG"):
            sys.stderr.write("%s\n" % (fmt % args))

    def _send(self, code, body, ctype="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store" if ctype in ("application/json", "text/html") else "max-age=3600")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path, base):
        try:
            path = path.resolve()
            path.relative_to(base.resolve())
        except (ValueError, OSError):
            return self._send(404, {"error": "not found"})
        if not path.is_file():
            return self._send(404, {"error": "not found"})
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if path.suffix == ".mjs":
            ctype = "text/javascript"
        self._send(200, path.read_bytes(), ctype)

    def _json_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _origin_ok(self):
        o = self.headers.get("Origin")
        return o is None or o in (f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}")

    def do_GET(self):
        u = urlparse(self.path)
        p = unquote(u.path)
        if p in ("/", "/index.html"):
            return self._file(APP / "static/index.html", APP / "static")
        if p.startswith("/static/"):
            return self._file(APP / "static" / p[len("/static/"):], APP / "static")
        if p.startswith("/vendor/"):
            name, _, rest = p[len("/vendor/"):].partition("/")
            if name in VENDOR:
                return self._file(VENDOR[name] / rest, VENDOR[name])
            return self._send(404, {"error": "not found"})
        if p == "/api/health":
            return self._send(200, {"app": "catchup", "version": 1})
        if p == "/api/courses":
            return self._send(200, courses())
        if p == "/api/sessions":
            return self._send(200, list_sessions())
        if p == "/api/shortcuts":
            return self._send(200, load_shortcuts())
        if p == "/api/calendar":
            preview = (parse_qs(u.query).get("today") or [""])[0]
            if preview:  # ?today=YYYY-MM-DD previews another day: no freeze, no CALENDAR.md
                try:
                    return self._send(200, study_calendar(date.fromisoformat(preview), freeze=False))
                except ValueError as e:
                    return self._send(400, {"error": str(e)})
            return self._calendar()
        m = re.fullmatch(r"/api/(plan|materials)/([\w-]+)", p)
        if m:
            kind, slug = m.groups()
            if not (COURSES / slug / "course.json").is_file():
                return self._send(404, {"error": "unknown course"})
            if kind == "materials":
                return self._send(200, course_materials(slug))
            plan = study_plan(slug)
            if plan["exam"]:
                try:  # show the cross-course calendar's days in the Exam prep tab; keep the roadmap's own table too
                    with _lock:
                        days = calendar_exam_days(study_calendar(), slug)
                except Exception:
                    days = None
                if days:
                    plan["exam"]["roadmap_plan"], plan["exam"]["plan"] = plan["exam"]["plan"], days
            return self._send(200, plan)
        m = re.fullmatch(r"/api/session/([\w-]+)", p)
        if m:
            s = load_session(m.group(1))
            return self._send(200, s | {"running": s["id"] in _running}) if s else self._send(404, {"error": "no session"})
        m = re.fullmatch(r"/api/(roadmap|progress)/([\w-]+)", p)
        if m:
            f = COURSES / m.group(2) / f"{m.group(1)}.md"
            return self._send(200, {"markdown": f.read_text() if f.exists() else ""})
        m = re.fullmatch(r"/page/([\w-]+)/(\d+)/(\d+)(?:\.png)?", p)
        if m:
            q = parse_qs(u.query)
            dpi = 160 if q.get("hi") else 110
            out = render_page(m.group(1), m.group(2), m.group(3), dpi)
            return self._send(200, out.read_bytes(), "image/png") if out else self._send(404, {"error": "no page"})
        m = re.fullmatch(r"/file/([\w-]+)/(\d+)", p)
        if m:
            f = find_file(m.group(1), m.group(2))
            return self._file(f, COURSES) if f else self._send(404, {"error": "no file"})
        m = re.fullmatch(r"/(media|uploads)/([\w-]+)/(.+)", p)
        if m:
            return self._file(COURSES / m.group(2) / m.group(1) / m.group(3), COURSES / m.group(2) / m.group(1))
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._origin_ok():
            return self._send(403, {"error": "bad origin"})
        p = urlparse(self.path).path
        m = re.fullmatch(r"/api/session/([\w-]+)/rename", p)
        if m:
            b = self._json_body()
            title = b.get("title")
            if not isinstance(title, str) or not 1 <= len(title.strip()) <= 120:
                return self._send(400, {"error": "Use a session name between 1 and 120 characters."})
            with _lock:
                sid = m.group(1)
                if sid in _running:
                    return self._send(409, {"error": "Wait for the tutor to finish before renaming."})
                s = load_session(sid)
                if not s:
                    return self._send(404, {"error": "no session"})
                s["title"] = title.strip()
                save_session(s)
            return self._send(200, s)
        if p == "/api/session":
            b = self._json_body()
            if not (COURSES / b.get("course", "") / "course.json").exists():
                return self._send(400, {"error": "unknown course"})
            s = {"id": uuid.uuid4().hex[:12], "course": b["course"], "engine": b.get("engine", "claude"),
                 "model": b.get("model") or ("opus" if b.get("engine", "claude") == "claude" else ""),
                 "title": b.get("title") or "", "created": time.time(), "engine_session": None, "messages": []}
            save_session(s)
            return self._send(200, s)
        if p == "/api/stop":
            sid = self._json_body().get("session")
            proc = _running.get(sid)
            if proc and proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
            return self._send(200, {"ok": True})
        if p == "/api/upload":
            q = parse_qs(urlparse(self.path).query)
            s = load_session((q.get("session") or [""])[0])
            if not s:
                return self._send(400, {"error": "no session"})
            n = int(self.headers.get("Content-Length") or 0)
            if n > 25 * 1024 * 1024:
                return self._send(413, {"error": "too large"})
            ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/heic": ".heic"}.get(
                self.headers.get("Content-Type", ""), ".png")
            d = COURSES / s["course"] / "uploads"
            d.mkdir(exist_ok=True)
            f = d / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}{ext}"
            f.write_bytes(self.rfile.read(n))
            return self._send(200, {"path": str(f.relative_to(ROOT)), "url": f"/uploads/{s['course']}/{f.name}"})
        if p == "/api/chat":
            return self._chat(self._json_body())
        if p == "/api/shortcuts":
            b = self._json_body()
            name, text = b.get("name"), b.get("text")
            if not isinstance(name, str) or not SHORTCUT_NAME.fullmatch(name):
                return self._send(400, {"error": "Use a name of letters and digits that starts with a letter (up to 32)."})
            if text is not None and (not isinstance(text, str) or not 0 < len(text.strip()) <= 64):
                return self._send(400, {"error": "The shortcut's text must be 1 to 64 characters."})
            with _lock:
                d = load_shortcuts()
                if text is None:
                    d.pop(name, None)
                else:
                    d[name] = text.strip()
                save_shortcuts(d)
            return self._send(200, d)
        if p.startswith("/api/calendar/"):
            return self._calendar_post(p.rsplit("/", 1)[1], self._json_body())
        self._send(404, {"error": "not found"})

    def _calendar(self):
        try:
            with _lock:
                cal = study_calendar()
                write_calendar_md(cal)
        except ValueError as e:
            return self._send(400, {"error": str(e)})
        return self._send(200, cal)

    def _calendar_post(self, action, b):
        if action == "rebalance":
            with _lock:
                CAL_FREEZE.unlink(missing_ok=True)
            return self._calendar()
        try:
            with _lock:
                raw = _raw_calendar_cfg()
                if action == "hours":
                    day, hours = b.get("date"), b.get("hours")
                    date.fromisoformat(day if isinstance(day, str) else "")
                    if hours is None:
                        (raw.get("days") or {}).pop(day, None)
                    elif isinstance(hours, (int, float)) and not isinstance(hours, bool) and 0 <= hours <= 16:
                        raw.setdefault("days", {})[day] = round(float(hours) * 4) / 4
                    else:
                        return self._send(400, {"error": "Use a number of hours from 0 to 16."})
                elif action == "start":
                    day, at = b.get("date"), b.get("time")
                    date.fromisoformat(day if isinstance(day, str) else "")
                    if at is None:
                        (raw.get("start_times") or {}).pop(day, None)
                    elif isinstance(at, str) and HHMM.fullmatch(at):
                        raw.setdefault("start_times", {})[day] = at
                    else:
                        return self._send(400, {"error": "Use a time like 09:00."})
                elif action == "habits":
                    treat, items, bed = b.get("treat", ""), b.get("checklist", []), b.get("bedtime", "23:30")
                    if not isinstance(treat, str) or len(treat) > 80:
                        return self._send(400, {"error": "Keep the treat under 80 characters."})
                    if not isinstance(items, list) or len(items) > 8 or not all(isinstance(i, str) and 0 < len(i.strip()) <= 60 for i in items):
                        return self._send(400, {"error": "Use up to 8 checklist items of 60 characters or fewer."})
                    if not isinstance(bed, str) or not HHMM.fullmatch(bed):
                        return self._send(400, {"error": "Use a bedtime like 23:30."})
                    raw["habits"] = {"treat": treat.strip(), "checklist": [i.strip() for i in items]}
                    raw["bedtime"] = bed
                elif action == "task":
                    i = b.get("index")
                    tasks = raw.get("tasks") or []
                    if not isinstance(i, int) or isinstance(i, bool) or not 0 <= i < len(tasks):
                        return self._send(400, {"error": "unknown task"})
                    tasks[i]["done"] = bool(b.get("done"))
                else:
                    return self._send(404, {"error": "not found"})
                save_calendar_cfg(raw)
        except ValueError as e:
            return self._send(400, {"error": str(e) if "calendar.json" in str(e) else "Use a date like 2026-11-16."})
        return self._calendar()

    def _chat(self, b):
        with _lock:
            s = load_session(b.get("session", ""))
            if not s:
                return self._send(400, {"error": "no session"})
            if s["id"] in _running:
                return self._send(409, {"error": "busy"})
            _running[s["id"]] = None
        text = (b.get("text") or "").strip()
        images = [i for i in (b.get("images") or []) if (ROOT / i).is_file()]
        prompt = text
        if images:
            prompt += "\n\n" + "\n".join(f"[attached image: {i}]" for i in images)
        s["messages"].append({"role": "user", "text": text, "images": images, "ts": time.time()})
        if not s.get("title"):
            s["title"] = _short(text, 60)
        save_session(s)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        alive = [True]

        def emit(ev):
            if not alive[0]:
                return
            try:
                self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                alive[0] = False  # browser went away; keep the engine running so history is saved

        try:  # the cross-course plan, so every tutor knows today's blocks and the other exams
            with _lock:
                cal = study_calendar()
                write_calendar_md(cal)
            s["calendar_note"] = calendar_note(cal, s["course"])
        except Exception:
            s["calendar_note"] = ""
        s["calendar_note"] = " ".join(x for x in (s["calendar_note"], struggle_note(s)) if x)
        t0 = time.time()
        had_engine_session = bool(s.get("engine_session"))
        try:
            if s["engine"] == "codex":
                reply, err = run_codex(s, prompt, [str(ROOT / i) for i in images], emit)
            else:
                reply, err = run_claude(s, prompt, emit)
        except Exception as e:  # surface, don't crash the server
            reply, err = "", f"{type(e).__name__}: {e}"
        if err and not reply and not had_engine_session:
            s["engine_session"] = None  # first turn failed: don't try to resume a session that never existed
        s.pop("calendar_note", None)
        if reply:
            s["next_question"] = next_question(reply)
            s["messages"].append({"role": "tutor", "text": reply, "engine": s["engine"], "ts": time.time(),
                                  "secs": round(time.time() - t0, 1)})
        with _lock:
            try:
                save_session(s)
            finally:
                _running.pop(s["id"], None)
        emit({"t": "done", "error": err, "engine_session": s.get("engine_session")})


def main():
    for tool in ("claude", "codex", "pdftoppm"):
        if not shutil.which(tool):
            print(f"warning: {tool} not on PATH", file=sys.stderr)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    srv.daemon_threads = True
    print(f"catch-up app on http://127.0.0.1:{PORT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
