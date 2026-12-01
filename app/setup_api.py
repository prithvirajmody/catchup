"""Backend of the browser setup page (/setup): GET and POST /api/setup/*.

Everything a new person needs after installing, without a terminal: connect Claude (or Codex), their profile and
study hours, the Canvas sign-in window, picking courses, syncing them and drafting roadmaps. Long steps run as
background jobs, one per kind, whose output the page polls. The work itself is done by the same tools the command
line uses (tools/cli.py, tools/canvas.py, tools/canvas_sync.py), run under the tools venv.
"""
import json, os, re, shutil, subprocess, sys, threading, time
from pathlib import Path

APP = Path(__file__).resolve().parent
ROOT = APP.parent
TOOLS = ROOT / "tools"
WIN = os.name == "nt"
VENV_PY = ROOT / ".venv" / ("Scripts/python.exe" if WIN else "bin/python")
sys.path.insert(0, str(TOOLS))
import cli  # noqa: E402  (stdlib-only at import time)

PROFILE_KEYS = ("name", "pronouns", "school", "canvas_url", "engine", "about")
URL_RE = re.compile(r"https://\S+")
_jobs, _lock = {}, threading.Lock()
_cache = {}


class Job:
    def __init__(self, kind, cmd, stdin=False):
        self.kind, self.lines, self.rc, self.started = kind, [], None, time.time()
        env = dict(os.environ, PYTHONUNBUFFERED="1", NO_COLOR="1")
        self.proc = subprocess.Popen([str(c) for c in cmd], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     stdin=subprocess.PIPE if stdin else subprocess.DEVNULL, text=True, bufsize=1,
                                     encoding="utf-8", errors="replace",  # other programs' output isn't always UTF-8
                                     env=env, start_new_session=True)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            for line in self.proc.stdout:
                line = re.sub(r"\x1b\[[0-9;]*m", "", line.rstrip())
                if line:
                    self.lines = (self.lines + [line])[-300:]
        finally:  # whatever happens reading, the job must end, or the page spins forever
            self.rc = self.proc.wait()

    def state(self):
        text = "\n".join(self.lines)
        url = URL_RE.search(text)
        return {"kind": self.kind, "running": self.rc is None, "rc": self.rc, "lines": self.lines[-80:],
                "url": url.group(0) if url else None, "seconds": int(time.time() - self.started)}

    def send(self, text):
        if self.rc is None and self.proc.stdin:
            self.proc.stdin.write(text.strip() + "\n")
            self.proc.stdin.flush()

    def stop(self):
        """Stop the job and anything it started (the drafter's claude, the sign-in's browser helper)."""
        if self.rc is not None:
            return
        if WIN:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.proc.pid)], capture_output=True)
        else:
            import signal
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except OSError:  # ok: already gone
                pass


def start_job(kind, cmd, stdin=False, exclusive=()):
    with _lock:
        for k in (kind, *exclusive):
            j = _jobs.get(k)
            if j and j.rc is None:
                raise ValueError(f"Wait for the current {k.replace('-', ' ')} step to finish.")
        _jobs[kind] = Job(kind, cmd, stdin)
        return _jobs[kind].state()


def cached(key, seconds, fn):
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < seconds:
        return hit[1]
    val = fn()
    _cache[key] = (time.time(), val)
    return val


def run_json(cmd, timeout):
    try:
        r = subprocess.run([str(c) for c in cmd], cwd=ROOT, capture_output=True, text=True, timeout=timeout)
        return json.loads(r.stdout) if r.stdout.strip().startswith(("{", "[")) else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


# ---------- state ----------

def tutor_status(engine):
    if engine == "claude":
        if not shutil.which("claude"):
            return {"installed": False}
        st = run_json(["claude", "auth", "status", "--json"], 20) or {}
        return {"installed": True, "signed_in": bool(st.get("loggedIn")), "account": st.get("email") or "",
                "plan": st.get("subscriptionType") or ""}
    if not shutil.which("codex"):
        return {"installed": False}
    try:
        r = subprocess.run(["codex", "login", "status"], capture_output=True, text=True, timeout=20)
        out = (r.stdout + r.stderr).strip()
        return {"installed": True, "signed_in": r.returncode == 0 and "not logged in" not in out.lower(), "account": out[:80]}
    except (OSError, subprocess.SubprocessError):
        return {"installed": True, "signed_in": False}


def canvas_status():
    p = cli.load(cli.PROFILE, {})
    if not p.get("canvas_url"):
        return {"configured": False, "signed_in": False}
    if not VENV_PY.exists():
        return {"configured": True, "signed_in": False, "error": "The app's libraries aren't installed yet."}
    try:
        r = subprocess.run([str(VENV_PY), str(TOOLS / "canvas.py"), "status"], cwd=ROOT, capture_output=True,
                           text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return {"configured": True, "signed_in": False}
    m = re.search(r"signed in as (.+)", r.stdout)
    return {"configured": True, "signed_in": bool(m), "name": m.group(1).strip() if m else "",
            "error": r.stderr.strip()[-300:] if r.returncode not in (0, 3) else ""}


def synced_courses():
    out = []
    for d in sorted(cli.COURSES.glob("*/")):
        meta = cli.load(d / "course.json", None)
        if meta is None:
            continue
        text = d / "text"
        out.append({"slug": d.name, "id": meta.get("id"), "code": meta.get("course_code", d.name), "name": meta.get("name", ""),
                    "texts": len(list(text.glob("*.md"))) if text.is_dir() else 0, "roadmap": (d / "roadmap.md").exists()})
    return out


def calendar_basics():
    cal = cli.load(cli.CALENDAR, {})
    wk = cal.get("weekly_hours") or {}
    return {"exists": cli.CALENDAR.exists(), "weekday": wk.get("mon", 2), "weekend": wk.get("sat", 3),
            "bedtime": cal.get("bedtime", "23:30"), "tasks": len(cal.get("tasks") or [])}


def state():
    profile = cli.load(cli.PROFILE, {})
    engines = {e: bool(shutil.which(e)) for e in ("claude", "codex")}
    return {
        "profile": {k: profile.get(k, "") for k in PROFILE_KEYS} | {"courses": profile.get("courses") or []},
        "has_profile": cli.PROFILE.exists(),
        "calendar": calendar_basics(),
        "checks": {"libs": cli.libs_ok(), "venv": cached("venv", 60, cli.venv_ok), "chrome": bool(cached("chrome", 60, cli.find_chrome)),
                   "engines": engines, "platform": "windows" if WIN else "mac" if sys.platform == "darwin" else "linux"},
        "courses": synced_courses(),
        "jobs": {k: j.state() for k, j in _jobs.items()},
    }


# ---------- actions ----------

def save_profile(body):
    p = cli.load(cli.PROFILE, {})
    name = str(body.get("name", "")).strip()[:80]
    if not name:
        raise ValueError("Add your name, so the tutor knows what to call you.")
    url = cli.normalize_canvas(str(body.get("canvas_url", "")))
    if not url:
        raise ValueError("Add your school's Canvas address, e.g. canvas.myschool.edu.")
    if url != p.get("canvas_url") and not body.get("force") and not cli.looks_like_canvas(url):
        return {"confirm": f"{url} didn't answer like a Canvas site. Check the address, or save it anyway."}
    engine = body.get("engine") if body.get("engine") in ("claude", "codex") else p.get("engine", "claude")
    p.update({"name": name, "pronouns": str(body.get("pronouns", "")).strip()[:40] or "they/them",
              "school": str(body.get("school", "")).strip()[:80], "canvas_url": url, "engine": engine,
              "about": str(body.get("about", "")).strip()[:600]})
    cli.save(cli.PROFILE, p)
    return {"ok": True, "profile": {k: p.get(k, "") for k in PROFILE_KEYS}}


def save_calendar(body):
    def hours(v):
        try:
            h = max(0.0, min(16.0, float(v)))
        except (TypeError, ValueError):
            raise ValueError("Study hours must be numbers, like 2 or 1.5.")
        return int(h) if h.is_integer() else h
    wk, we = hours(body.get("weekday")), hours(body.get("weekend"))
    cal = {}
    if cli.CALENDAR.exists():  # never replace a calendar we can't read: it holds the student's exams and tasks
        try:
            cal = json.loads(cli.CALENDAR.read_text(encoding="utf-8-sig"))
        except (ValueError, OSError) as e:
            raise ValueError(f"calendar.json has a mistake in it ({e}), so it wasn't changed. Fix it, or ask the tutor "
                             f"to, then save again.")
        if not isinstance(cal, dict):
            raise ValueError("calendar.json isn't in the expected format, so it wasn't changed.")
    old = cal.get("weekly_hours") if isinstance(cal.get("weekly_hours"), dict) else {}
    for k, v in (("minutes_per_concept", 20), ("recheck_minutes", 10), ("block_minutes", 90), ("review_hours", 2),
                 ("warmup_hours", 1), ("horizon_days", 21)):
        cal.setdefault(k, v)
    # The form shows Monday's and Saturday's hours. Days are only rewritten for the number the student changed, so
    # different hours per day (set by hand or by the tutor) survive pressing Save.
    week = dict(old)
    if wk != old.get("mon", 2) or not old:
        week.update({d: wk for d in cli.DAYS[:5]})
    if we != old.get("sat", 3) or not old:
        week.update({d: we for d in cli.DAYS[5:]})
    cal["weekly_hours"] = {d: week.get(d, wk if d in cli.DAYS[:5] else we) for d in cli.DAYS}
    for k, v in (("days", {}), ("tasks", []), ("start_times", {})):
        cal.setdefault(k, v)
    cal.setdefault("habits", {"treat": "", "checklist": ["Phone in another room, not just face down",
                                                          "Water within reach", "Notes for this block open"]})
    bed = str(body.get("bedtime", "")).strip()
    if re.fullmatch(r"\d{1,2}:\d{2}", bed):
        cal["bedtime"] = bed.zfill(5)
    else:
        cal.pop("bedtime", None)
    cli.save(cli.CALENDAR, cal)
    return {"ok": True, "calendar": calendar_basics()}


def canvas_courses():
    if not VENV_PY.exists():
        raise ValueError("The app's libraries aren't installed yet.")
    found = run_json([VENV_PY, TOOLS / "canvas_sync.py", "--list", "--json", "--wait", "5"], 120)
    if found is None:
        raise ValueError("Couldn't read your courses from Canvas. Sign in to Canvas first, then try again.")
    return {"courses": found, "chosen": cli.load(cli.PROFILE, {}).get("courses") or []}


def start_sync(body):
    ids = [int(i) for i in body.get("ids") or [] if str(i).isdigit()]
    if not ids:
        raise ValueError("Pick at least one course.")
    p = cli.load(cli.PROFILE, {})
    p["courses"] = ids
    cli.save(cli.PROFILE, p)
    return start_job("sync", [VENV_PY, "-u", TOOLS / "canvas_sync.py"], exclusive=("roadmaps",))


def start_roadmaps(body):
    slugs = [s for s in body.get("slugs") or [] if re.fullmatch(r"[\w-]+", str(s))]
    if not slugs:
        raise ValueError("Pick at least one course.")
    cmd = [VENV_PY, "-u", TOOLS / "cli.py", "roadmaps", "--yes"] + [x for s in slugs for x in ("--course", s)]
    return start_job("roadmaps", cmd, exclusive=("sync",))


def install_tutor(body):
    if body.get("engine") == "codex":
        if not shutil.which("npm"):
            raise ValueError("Codex needs Node.js. Install Claude Code instead, or install Node.js first.")
        return start_job("install-tutor", ["npm", "install", "-g", "@openai/codex"])
    if WIN:
        return start_job("install-tutor", ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
                                           "irm https://claude.ai/install.ps1 | iex"])
    return start_job("install-tutor", ["bash", "-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"])


def get(p):
    if p == "/api/setup/state":
        return 200, state()
    if p in ("/api/setup/tutor/claude", "/api/setup/tutor/codex"):
        engine = p.rsplit("/", 1)[1]
        return 200, {"engine": engine, **tutor_status(engine)}
    if p == "/api/setup/canvas":
        return 200, canvas_status()
    if p == "/api/setup/canvas-courses":
        return 200, canvas_courses()
    return 404, {"error": "not found"}


def post(p, body):
    if p == "/api/setup/profile":
        return 200, save_profile(body)
    if p == "/api/setup/calendar":
        return 200, save_calendar(body)
    if p == "/api/setup/tutor-install":
        return 200, install_tutor(body)
    if p == "/api/setup/tutor-login":
        if body.get("engine") == "codex":
            return 200, start_job("tutor-login", ["codex", "login"], stdin=True)
        return 200, start_job("tutor-login", ["claude", "auth", "login"], stdin=True)
    if p == "/api/setup/tutor-code":
        j = _jobs.get("tutor-login")
        if not j or j.rc is not None:
            raise ValueError("Start the sign-in again, then paste the code.")
        j.send(str(body.get("code", ""))[:2000])
        return 200, j.state()
    if p == "/api/setup/signin":
        if not cli.load(cli.PROFILE, {}).get("canvas_url"):
            raise ValueError("Save your Canvas address first.")
        return 200, start_job("signin", [VENV_PY, "-u", TOOLS / "canvas.py", "login", "--wait", "600"])
    if p == "/api/setup/sync":
        return 200, start_sync(body)
    if p == "/api/setup/roadmaps":
        return 200, start_roadmaps(body)
    if p == "/api/setup/launcher":
        if not VENV_PY.exists():
            raise ValueError("The app's libraries aren't installed yet.")
        r = subprocess.run([str(VENV_PY), str(TOOLS / "cli.py"), "launcher"], cwd=ROOT, capture_output=True, text=True, timeout=30)
        return 200, {"ok": r.returncode == 0, "message": (r.stdout + r.stderr).strip()[-300:]}
    if p == "/api/setup/stop":
        j = _jobs.get(str(body.get("kind")))
        if j:
            j.stop()
        return 200, {"ok": True}
    return 404, {"error": "not found"}
