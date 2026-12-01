#!/usr/bin/env python3
"""Catch-up command line: first-time setup, start, Canvas sign-in and sync. Run it through ./catchup:

    ./catchup setup              guided first-time setup (safe to re-run; each step can be kept or redone)
    ./catchup setup --step S     run one step: check, install, profile, calendar, signin, courses, roadmaps, start
    ./catchup start              start the app and open it in your browser
    ./catchup stop               stop the background app (when installed as a login service)
    ./catchup signin             open the Canvas sign-in window (school login + two-factor)
    ./catchup sync               pull new lecture files for your courses from Canvas
    ./catchup courses            choose which Canvas courses to study
    ./catchup roadmaps           have your tutor draft a study roadmap for courses that lack one
    ./catchup status             what's set up, signed in and synced
    ./catchup launcher           add Catch-up to your app menu / Applications folder

Most people never need these: ./install.sh (or the one-line installer in the README) sets everything up and then
the browser setup page at http://127.0.0.1:8795/setup does the rest with buttons.
"""
import argparse, json, os, platform, re, shutil, subprocess, sys, time, urllib.error, urllib.parse, urllib.request
import webbrowser
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winproc import hide_child_consoles  # noqa: E402
hide_child_consoles()

WIN = os.name == "nt"
if WIN and __name__ == "__main__" and not sys.flags.utf8_mode:  # ✓ and accents in a Windows console and in files
    sys.exit(subprocess.call([sys.executable, "-X", "utf8", *sys.argv]))

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "tools"
VENV_PY = ROOT / ".venv" / ("Scripts/python.exe" if WIN else "bin/python")
PROFILE = ROOT / "profile.json"
CALENDAR = ROOT / "calendar.json"
COURSES = ROOT / "courses"
URL = "http://127.0.0.1:" + os.environ.get("CATCHUP_PORT", "8795")
MAC = sys.platform == "darwin"
STEPS = ["check", "install", "profile", "calendar", "signin", "courses", "roadmaps", "start"]
NEEDS_VENV = {"signin", "courses", "roadmaps", "start", "status", "sync", "launcher"}  # steps from signin on import websocket-client

B = "\033[1m" if sys.stdout.isatty() else ""
DIM = "\033[2m" if sys.stdout.isatty() else ""
R = "\033[0m" if sys.stdout.isatty() else ""


def widen_path():
    """Desktop sessions and fresh shells often miss ~/.local/bin and nvm's node, where claude/codex/uv live."""
    home = Path.home()
    nvm = sorted((home / ".nvm/versions/node").glob("v*/bin"),
                 key=lambda p: tuple(map(int, re.findall(r"\d+", p.parent.name))), reverse=True)
    extra = [str(home / ".local/bin"), str(home / ".cargo/bin"), *map(str, nvm), "/opt/homebrew/bin", "/usr/local/bin"]
    if WIN:
        extra = [str(home / ".local/bin"), str(home / ".cargo/bin"), str(Path(os.environ.get("APPDATA", home)) / "npm")]
    os.environ["PATH"] = os.pathsep.join([*extra, os.environ.get("PATH", "")])


# ---------- small terminal helpers ----------

def head(n, title):
    print(f"\n{B}{n}. {title}{R}")


def ask(prompt, default=""):
    try:
        got = input(f"   {prompt}" + (f" {DIM}[{default}]{R}" if default else "") + ": ").strip()
    except EOFError:
        got = ""
    return got or default


def yes(prompt, default=True):
    got = ask(prompt + (" (Y/n)" if default else " (y/N)")).lower()
    return default if not got else got.startswith("y")


def resolve(cmd):
    """Windows starts only .exe files by bare name (npm's codex is codex.cmd): look commands up on PATH."""
    cmd = list(map(str, cmd))
    if WIN and cmd and not os.path.dirname(cmd[0]):
        cmd[0] = shutil.which(cmd[0]) or cmd[0]
    return cmd


def run(cmd, **kw):
    print(f"   {DIM}$ {' '.join(map(str, cmd))}{R}", flush=True)
    return subprocess.run(resolve(cmd), **kw)


def load(path, fallback):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return fallback


def save(path, data):
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    tmp.replace(path)


def venv_ok():
    return VENV_PY.exists() and subprocess.run([str(VENV_PY), "-c", "import websocket, pypdf"],
                                               capture_output=True).returncode == 0


def into_venv(argv):
    """Re-run this command under the tools venv, which has websocket-client for the Canvas sign-in."""
    if Path(sys.prefix).resolve() == (ROOT / ".venv").resolve():
        return
    if not venv_ok():
        sys.exit("The tools environment isn't installed yet. Run: ./catchup setup --step install")
    if WIN:  # execv on Windows returns to the prompt while the child still runs: wait for it instead
        sys.exit(subprocess.call([str(VENV_PY), "-X", "utf8", str(Path(__file__).resolve()), *argv]))
    os.execv(str(VENV_PY), [str(VENV_PY), str(Path(__file__).resolve()), *argv])


# ---------- 1. prerequisites ----------

def install_hint(what):
    if WIN:
        return {"pdftotext": "optional; Catch-up reads PDFs without it",
                "chrome": "Microsoft Edge works too; or install Chrome from https://www.google.com/chrome/",
                "uv": "powershell -c \"irm https://astral.sh/uv/install.ps1 | iex\"",
                "tutor": "Claude Code: irm https://claude.ai/install.ps1 | iex   (in PowerShell)",
                "node": "https://nodejs.org"}[what]
    apt, brew = {
        "node": ("sudo apt install nodejs npm   (or nvm: https://github.com/nvm-sh/nvm)", "brew install node"),
        "pdftotext": ("sudo apt install poppler-utils", "brew install poppler"),
        "chrome": ("install Google Chrome from https://www.google.com/chrome/ (or: sudo apt install chromium)",
                   "install Google Chrome from https://www.google.com/chrome/"),
        "uv": ("curl -LsSf https://astral.sh/uv/install.sh | sh", "brew install uv"),
        "tutor": ("Claude Code: https://claude.com/claude-code  ·  Codex: npm install -g @openai/codex",
                  "Claude Code: https://claude.com/claude-code  ·  Codex: npm install -g @openai/codex"),
    }[what]
    return brew if MAC else apt


def find_chrome():
    sys.path.insert(0, str(TOOLS))
    import canvas
    return canvas.find_chrome()


def step_check():
    head(1, "Checking what's installed")
    rows = [
        ("Python 3.10+", sys.version_info >= (3, 10), "", True),
        ("pdftotext (faster PDF reading; optional)", bool(shutil.which("pdftotext")), "pdftotext", False),
        ("Google Chrome, Chromium or Microsoft Edge (Canvas sign-in)", bool(find_chrome()), "chrome", True),
        ("A tutor: Claude Code or Codex", bool(shutil.which("claude") or shutil.which("codex")), "tutor", True),
        ("uv (faster Python setup; optional)", bool(shutil.which("uv")), "uv", False),
    ]
    missing = False
    for label, ok, hint, required in rows:
        mark = "✓" if ok else ("✗" if required else "·")
        print(f"   {mark} {label}")
        if not ok and hint:
            print(f"     {DIM}→ {install_hint(hint)}{R}")
        missing |= required and not ok
    if shutil.which("claude"):
        print(f"   {DIM}Tutor: Claude Code found. Make sure you've signed in once by running `claude` in a terminal.{R}")
    elif shutil.which("codex"):
        print(f"   {DIM}Tutor: Codex found. Make sure you've signed in once by running `codex` in a terminal.{R}")
    if missing:
        print("\n   Install the ✗ items above, then run ./catchup setup again.")
    return not missing


# ---------- 2. install ----------

def step_install():
    head(2, "Installing the app's libraries")
    if venv_ok():
        print("   ✓ Python tools environment (.venv) is ready")
    else:
        if shutil.which("uv"):
            ok = run(["uv", "venv", "-q", "-p", "3.11", ROOT / ".venv"]).returncode == 0 and \
                 run(["uv", "pip", "install", "-q", "-p", ROOT / ".venv", "-r", ROOT / "requirements.txt"]).returncode == 0
        else:
            ok = run([sys.executable, "-m", "venv", ROOT / ".venv"]).returncode == 0 and \
                 run([VENV_PY, "-m", "pip", "install", "-q", "-r", ROOT / "requirements.txt"]).returncode == 0
        if not ok or not venv_ok():
            print("   ✗ Couldn't build .venv. If your Python is older than 3.11, install uv (see above) and retry.")
            return False
        print("   ✓ Python tools environment (.venv) installed")
    if libs_ok():
        print("   ✓ Front-end libraries are installed")
    else:
        if run([VENV_PY, TOOLS / "vendor.py"]).returncode != 0:
            print("   ✗ Couldn't download the front-end libraries (see above). Check the internet connection and retry.")
            return False
        print("   ✓ Front-end libraries installed")
    return True


def libs_ok():
    return all((ROOT / "app/node_modules" / d).exists() for d in ("katex/dist", "mermaid/dist", "mathjs/lib/browser", "@fontsource/inter"))


# ---------- 3. profile ----------

def normalize_canvas(text):
    text = text.strip()
    if not text:
        return ""
    if "://" not in text:
        text = "https://" + text
    u = urllib.parse.urlsplit(text)
    return f"{'http' if u.scheme == 'http' else 'https'}://{u.netloc.lower()}" if u.netloc else ""


def looks_like_canvas(url):
    """True if the address answers like Canvas (its API refuses an anonymous request with JSON)."""
    req = urllib.request.Request(url + "/api/v1/users/self", headers={"Accept": "application/json", "User-Agent": "catchup-setup"})
    try:
        urllib.request.urlopen(req, timeout=10)
        return True
    except urllib.error.HTTPError as e:
        body = e.read(400).decode("utf-8", "replace")
        return e.code in (401, 403) and ("errors" in body or "unauthorized" in body.lower())
    except (urllib.error.URLError, OSError, ValueError):
        return False


def step_profile():
    head(3, "About you")
    p = load(PROFILE, {})
    print(f"   {DIM}This stays on your computer (profile.json). The tutor uses your name and pronouns.{R}")
    p["name"] = ask("Your name", p.get("name", ""))
    p["pronouns"] = ask("Pronouns the tutor should use", p.get("pronouns", "they/them"))
    print(f"\n   {DIM}Your school's Canvas address: the site you see after signing in to Canvas, e.g.\n"
          f"   canvas.myschool.edu or myschool.instructure.com{R}")
    while True:
        url = normalize_canvas(ask("Canvas address", p.get("canvas_url", "")))
        if not url:
            print("   Canvas is needed to pull your lecture notes. Enter its address (or press Ctrl+C to stop).")
            continue
        if looks_like_canvas(url) or yes(f"{url} didn't answer like Canvas. Use it anyway?", False):
            p["canvas_url"] = url
            break
    p["school"] = ask("School (optional)", p.get("school", ""))
    engines = [e for e in ("claude", "codex") if shutil.which(e)] or ["claude"]
    default = p.get("engine") if p.get("engine") in engines else engines[0]
    if len(engines) > 1:
        p["engine"] = ask("Default tutor (claude or codex)", default).lower()
        p["engine"] = p["engine"] if p["engine"] in engines else default
    else:
        p["engine"] = default
    print(f"\n   {DIM}Anything the tutor should know about how you learn? Your major, what you find hard,\n"
          f"   whether you like pictures or equations first. One line; Enter to skip.{R}")
    p["about"] = ask("About you", p.get("about", ""))
    save(PROFILE, p)
    print(f"   ✓ Saved profile.json")
    return True


# ---------- 4. calendar ----------

DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]


def step_calendar():
    head(4, "Your study time")
    if CALENDAR.exists() and not yes("You already have a study calendar (calendar.json). Redo the basics?", False):
        print("   ✓ Kept calendar.json")
        return True
    cal = load(CALENDAR, {})
    print(f"   {DIM}The app plans study blocks across your courses from these. You can change them any time in\n"
          f"   calendar.json, and add exams and deadlines there or by telling the tutor.{R}")
    old = cal.get("weekly_hours", {})
    def hours(prompt, key):
        while True:
            got = ask(prompt, str(old.get(key, 2 if key in DAYS[:5] else 3)))
            try:
                h = max(0.0, min(16.0, float(got)))
                return int(h) if h.is_integer() else h
            except ValueError:
                print("   A number of hours, e.g. 2 or 1.5")
    wk = hours("Hours you can study on a typical weekday", "mon")
    we = hours("Hours on a weekend day", "sat")
    bed = ask("Bedtime, for the wind-down reminder (HH:MM, or 'none')", cal.get("bedtime", "23:30"))
    cal.update({"minutes_per_concept": cal.get("minutes_per_concept", 20), "recheck_minutes": cal.get("recheck_minutes", 10),
                "block_minutes": cal.get("block_minutes", 90), "review_hours": cal.get("review_hours", 2),
                "warmup_hours": cal.get("warmup_hours", 1), "horizon_days": cal.get("horizon_days", 21),
                "weekly_hours": {d: (wk if d in DAYS[:5] else we) for d in DAYS}})
    cal.setdefault("days", {})
    cal.setdefault("tasks", [])
    cal.setdefault("start_times", {})
    cal.setdefault("habits", {"treat": "", "checklist": ["Phone in another room, not just face down",
                                                          "Water within reach", "Notes for this block open"]})
    if re.fullmatch(r"\d{1,2}:\d{2}", bed):
        cal["bedtime"] = bed.zfill(5)
    else:
        cal.pop("bedtime", None)
    save(CALENDAR, cal)
    print("   ✓ Saved calendar.json")
    return True


# ---------- 5. Canvas sign-in ----------

def canvas_mod():
    sys.path.insert(0, str(TOOLS))
    import canvas
    canvas.CANVAS = (os.environ.get("CATCHUP_CANVAS_URL") or load(PROFILE, {}).get("canvas_url", "")).rstrip("/")
    return canvas


def step_signin():
    head(5, "Signing in to Canvas")
    canvas = canvas_mod()
    try:
        if canvas.chrome_up():
            _t, user = canvas.ensure_login(0, show=False)
            if user:
                print(f"   ✓ Already signed in as {user['name']}")
                return True
        print("   A Chrome window will open on your Canvas. Sign in there the way you normally do\n"
              "   (school login and two-factor). Catch-up never sees your password: it only reads Canvas\n"
              "   through that window. Waiting up to 5 minutes…")
        _t, user = canvas.ensure_login(300)
    except canvas.CanvasError as e:
        print(f"   ✗ {e}")
        return False
    if not user:
        print("   ✗ Not signed in yet. Finish signing in in the Chrome window, then run: ./catchup signin")
        return False
    print(f"   ✓ Signed in as {user['name']}. Keep that Chrome window around; Catch-up reuses it for syncs.")
    return True


# ---------- 6. courses ----------

def parse_pick(text, n):
    if text.strip().lower() in ("all", "*"):
        return list(range(n))
    picks = []
    for part in re.split(r"[,\s]+", text.strip()):
        if re.fullmatch(r"\d+-\d+", part):
            a, b = map(int, part.split("-"))
            picks += range(a - 1, b)
        elif part.isdigit():
            picks.append(int(part) - 1)
    return sorted({i for i in picks if 0 <= i < n})


def step_courses():
    head(6, "Choosing your courses")
    canvas_mod()
    import canvas_sync, canvas
    try:
        found = canvas_sync.list_courses(300)
    except canvas.CanvasError as e:
        print(f"   ✗ {e}")
        return False
    if not found:
        print("   ✗ Canvas lists no active courses for you.")
        return False
    p = load(PROFILE, {})
    chosen = set(p.get("courses") or [])
    for i, c in enumerate(found, 1):
        mark = "•" if c["id"] in chosen else " "
        print(f"   {mark}{i:>3}. {c['course_code']:<22} {c['name'][:44]:<44} {DIM}{c['term']}{' (ended)' if not c['current'] else ''}{R}")
    default = " ".join(str(i) for i, c in enumerate(found, 1) if c["id"] in chosen) or \
        " ".join(str(i) for i, c in enumerate(found, 1) if c["current"])
    print(f"   {DIM}Type the numbers of the courses to study, e.g. 1 3 4 (ranges like 2-5 work; 'all' for all).{R}")
    while True:
        idx = parse_pick(ask("Courses", default), len(found))
        if idx:
            break
        print("   Pick at least one course.")
    p["courses"] = [found[i]["id"] for i in idx]
    save(PROFILE, p)
    print(f"   ✓ {len(idx)} course(s) chosen. Downloading lecture files and reading them; the first sync can take a few minutes.")
    try:
        canvas_sync.run(p["courses"], 300, say=lambda m: print("   " + m, flush=True))
    except canvas.CanvasError as e:
        print(f"   ✗ {e}\n   Run ./catchup sync to try again.")
        return False
    return True


# ---------- 7. roadmaps ----------

ROADMAP_PROMPT = """Build the catch-up roadmap for one course: courses/{slug}/.

Read AGENTS.md's sections "roadmap.md format" and "Status values in roadmap.md" first, and follow that format exactly.
Sources: courses/{slug}/course.json (Canvas modules, in course order) and the extracted lecture text in
courses/{slug}/text/ (search and skim it; open an original PDF in courses/{slug}/files/ only when its text file
says it is nearly empty). Canvas pages such as the syllabus are in text/page_*.md: use them for the exam dates.

Write courses/{slug}/roadmap.md:
- the header (course code and title), plus "Next exam:" and "Next class:" lines only if the syllabus or pages give dates;
- the Queue: one ### section per lecture or topic in course order, each with its Source line and a table of 2 to 5
  small concepts (ids like 3.1, pages from that file, builds-on ids, status `queued`), then Traps and a Mastery check
  taken from what the notes emphasize.
Also write courses/{slug}/progress.md containing only the heading "# {code} progress".
Write nothing outside courses/{slug}/. Don't ask questions; make reasonable choices. When done, reply with one line:
how many lectures and concepts you queued."""


def drafter_settings(slug):
    """Claude Code rules for drafting one course's roadmap: it reads the course and AGENTS.md, writes only that
    course's folder, runs nothing. The drafter reads raw Canvas text, which can carry hidden instructions."""
    cache = ROOT / "app" / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / f"drafter-{slug}.json"
    save(path, {"permissions": {"allow": [f"Edit(./courses/{slug}/**)"], "defaultMode": "dontAsk",
                                "deny": [f"Edit(./{x})" for x in ("app/**", "tools/**", ".venv/**", ".claude/**",
                                                                   "profile.json", "AGENTS.md", "CLAUDE.md")]}})
    return path


def engine_cmd(engine, prompt, slug):
    """(command, working folder, stdin) for drafting one course's roadmap, confined to that course's folder.
    The prompt goes on stdin: on Windows a command line to a .cmd shim passes through cmd.exe."""
    if engine == "codex":  # Codex's sandbox can write anywhere under its working folder: work inside the course
        here = prompt.replace(f"courses/{slug}/", "./").replace("AGENTS.md's", "../../AGENTS.md's")
        return resolve(["codex", "exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"]), COURSES / slug, here
    return resolve(["claude", "-p", "--restricted", "--settings", str(drafter_settings(slug)),
                    "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep,Edit,Write",
                    "--disallowedTools", "Bash", "WebFetch", "WebSearch", "Agent", "mcp__*", "--strict-mcp-config",
                    "--max-turns", "80", "--output-format", "text"]), ROOT, prompt  # claude -p reads stdin


def step_roadmaps(auto=False, only=None):
    head(7, "Study roadmaps")
    todo = [d for d in sorted(COURSES.glob("*/")) if (d / "course.json").exists() and (d / "text").is_dir()
            and not (d / "roadmap.md").exists() and any((d / "text").iterdir()) and (not only or d.name in only)]
    if not todo:
        print("   ✓ Every synced course has a roadmap")
        return True
    engine = load(PROFILE, {}).get("engine", "claude")
    if not shutil.which(engine):
        engine = "codex" if shutil.which("codex") else "claude"
    print(f"   {DIM}A roadmap turns a course's notes into a queue of small concepts the tutor teaches one by one.\n"
          f"   {engine.capitalize()} can draft one per course now (a few minutes each, on your own {engine} plan).\n"
          f"   You can also skip this and ask the tutor in the app: \"build the roadmap for this course\".{R}")
    for d in todo:
        code = load(d / "course.json", {}).get("course_code", d.name)
        if not auto and not yes(f"Draft the roadmap for {code} now?", True):
            continue
        print(f"   Working on {code}… (this runs {engine} in the background of this terminal)", flush=True)
        t0 = time.time()
        cmd, here, prompt = engine_cmd(engine, ROADMAP_PROMPT.format(slug=d.name, code=code), d.name)
        try:
            r = subprocess.run(cmd, cwd=here, input=prompt, capture_output=True, text=True, timeout=1800)
        except subprocess.TimeoutExpired:
            print(f"   ✗ {code}: stopped after 30 minutes without finishing. Try again, or ask the tutor in the app.")
            continue
        last = (r.stdout.strip().splitlines() or [""])[-1][:200]
        if (d / "roadmap.md").exists():
            mins = round((time.time() - t0) / 60)
            print(f"   ✓ {code}: {last or 'roadmap written'} ({f'{mins} min' if mins else 'under a minute'})")
        else:
            print(f"   ✗ {code}: no roadmap was written. {DIM}{(r.stderr or r.stdout).strip()[-300:]}{R}")
    return True


# ---------- 8. start ----------

def ready():
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(URL + "/api/health", timeout=1) as r:
            return json.load(r).get("app") == "catchup"
    except (OSError, ValueError):
        return False


def systemd_user():
    return not MAC and not WIN and shutil.which("systemctl") and subprocess.run(
        ["systemctl", "--user", "is-system-running"], capture_output=True).returncode in (0, 1)


UNIT = Path.home() / ".config/systemd/user/catchup.service"


def install_service():
    UNIT.parent.mkdir(parents=True, exist_ok=True)
    UNIT.write_text(f"""[Unit]
Description=Catch-up local tutoring app

[Service]
Type=simple
WorkingDirectory={ROOT}
ExecStart={shutil.which('python3') or sys.executable} {ROOT}/app/launch.py --serve
Restart=on-failure
RestartSec=2
TimeoutStopSec=10

[Install]
WantedBy=default.target
""")
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
    subprocess.run(["systemctl", "--user", "enable", "--now", "catchup.service"], check=False)


WIN_SHORTCUTS = r"""
$shell = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'), $env:CATCHUP_ROOT)) {
  if (-not $dir) { continue }
  $s = $shell.CreateShortcut((Join-Path $dir 'Catch-up.lnk'))
  $s.TargetPath = $env:CATCHUP_PYW
  $s.Arguments = '"' + $env:CATCHUP_LAUNCH + '"'
  $s.WorkingDirectory = $env:CATCHUP_ROOT
  $s.IconLocation = $env:CATCHUP_ICON
  $s.Description = 'Catch up on lectures with a tutor'
  $s.Save()
}
"""


def windows_icon():
    """app/static/icon.ico for the shortcuts, drawn with Pillow (in the tools venv): an open book on ink."""
    ico = ROOT / "app/static/icon.ico"
    if ico.exists():
        return ico
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return None
    img = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((8, 8, 248, 248), radius=52, fill=(28, 28, 31, 255))
    d.polygon([(44, 78), (124, 96), (124, 196), (44, 178)], fill=(246, 246, 244, 255))
    d.polygon([(132, 96), (212, 78), (212, 178), (132, 196)], fill=(246, 246, 244, 255))
    d.line([(128, 92), (128, 200)], fill=(74, 77, 201, 255), width=6)
    img.save(ico, sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    return ico


def make_launchers():
    """An app-menu entry (Linux), an app in ~/Applications (macOS) or Start-menu and Desktop shortcuts (Windows)
    that start Catch-up and open it."""
    py = VENV_PY if VENV_PY.exists() else Path(shutil.which("python3") or sys.executable)
    if WIN:
        pyw = py.with_name("pythonw.exe") if py.with_name("pythonw.exe").exists() else py
        ico = windows_icon()
        env = dict(os.environ, CATCHUP_PYW=str(pyw), CATCHUP_LAUNCH=str(ROOT / "app/launch.py"),
                   CATCHUP_ROOT=str(ROOT), CATCHUP_ICON=str(ico or pyw))
        r = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", WIN_SHORTCUTS],
                           env=env, capture_output=True, text=True)
        if r.returncode:
            print(f"   ✗ Couldn't add the shortcuts: {(r.stderr or r.stdout).strip()[-300:]}")
            return
        print("   ✓ Added Catch-up to your Start menu, your Desktop and the Catch-up folder")
        return
    if MAC:
        app = Path.home() / "Applications/Catch-up.app/Contents"
        (app / "MacOS").mkdir(parents=True, exist_ok=True)
        (app / "Info.plist").write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Catch-up</string>
<key>CFBundleDisplayName</key><string>Catch-up</string>
<key>CFBundleIdentifier</key><string>local.catchup.app</string>
<key>CFBundleExecutable</key><string>Catch-up</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
""")
        exe = app / "MacOS/Catch-up"
        exe.write_text(f'#!/bin/bash\nexec "{py}" "{ROOT}/app/launch.py"\n')
        exe.chmod(0o755)
        desk = Path.home() / "Desktop/Catch-up.app"
        if (Path.home() / "Desktop").is_dir() and not desk.exists():
            desk.symlink_to(app.parent)
        print("   ✓ Added Catch-up to your Applications folder and Desktop")
        return
    entry = f"""[Desktop Entry]
Type=Application
Name=Catch-up
Comment=Catch up on lectures with a tutor
Exec="{py}" "{ROOT}/app/launch.py"
Icon={ROOT}/app/static/icon.svg
Terminal=false
Categories=Education;
"""
    apps = Path.home() / ".local/share/applications"
    apps.mkdir(parents=True, exist_ok=True)
    (apps / "catchup.desktop").write_text(entry)
    desk_dir = Path(subprocess.run(["xdg-user-dir", "DESKTOP"], capture_output=True, text=True).stdout.strip()
                    or Path.home() / "Desktop") if shutil.which("xdg-user-dir") else Path.home() / "Desktop"
    if desk_dir.is_dir() and desk_dir != Path.home():
        desk = desk_dir / "catchup.desktop"
        desk.write_text(entry)
        desk.chmod(0o755)
        if shutil.which("gio"):  # GNOME: let it launch on double-click without the "untrusted" prompt
            subprocess.run(["gio", "set", str(desk), "metadata::trusted", "true"], capture_output=True)
    print("   ✓ Added Catch-up to your app menu and Desktop")


def start(foreground_ok=True):
    if ready():
        webbrowser.open(URL)
        print(f"   ✓ Catch-up is running at {URL}")
        return True
    if UNIT.exists() and f"{ROOT}/app/launch.py" in UNIT.read_text().replace("%h", str(Path.home())):
        subprocess.run(["systemctl", "--user", "start", "catchup.service"], check=False)
        for _ in range(60):
            if ready():
                webbrowser.open(URL)
                print(f"   ✓ Catch-up is running at {URL}")
                return True
            time.sleep(0.25)
        print("   ✗ The service didn't start. Check: journalctl --user -u catchup.service -n 30")
        return False
    if not foreground_ok:
        return False
    return subprocess.run([sys.executable, str(ROOT / "app/launch.py")]).returncode == 0  # starts it in the background


def step_start():
    head(8, "Starting Catch-up")
    if systemd_user() and not UNIT.exists() and yes("Keep Catch-up running in the background and add it to your app menu?", True):
        install_service()
    make_launchers()
    return start()


# ---------- commands ----------

def cmd_setup(a):
    widen_path()
    steps = [a.step] if a.step else STEPS[STEPS.index(a.resume):] if a.resume else STEPS
    if not a.step and not a.resume:
        print(f"{B}Catch-up setup{R}  {DIM}(safe to re-run; Ctrl+C stops, and nothing is lost){R}")
    for s in steps:
        if s in NEEDS_VENV and not a.step:
            into_venv(["setup", "--resume", s])  # continue the remaining steps inside .venv
        if s in NEEDS_VENV and a.step:
            into_venv(["setup", "--step", s])
        ok = globals()[f"step_{s}"]()
        if not ok and s in ("check", "install", "profile", "signin"):
            print(f"\n   Fix the step above, then continue with: ./catchup setup --resume {s}")
            return 1
    return 0


def cmd_status(_a):
    p = load(PROFILE, {})
    print(f"Profile:   {p.get('name') or '(not set)'} · {p.get('canvas_url') or 'no Canvas address'} · tutor {p.get('engine', '?')}")
    print(f"Libraries: {'ready' if venv_ok() and libs_ok() else 'not installed (./catchup setup)'}")
    if p.get("canvas_url"):
        canvas = canvas_mod()
        user = None
        try:
            user = canvas.chrome_up() and canvas.ensure_login(0, show=False)[1]
        except canvas.CanvasError:  # ok: status then reports Canvas as signed out
            pass
        print(f"Canvas:    {'signed in as ' + user['name'] if user else 'signed out (./catchup signin)'}")
    for d in sorted(COURSES.glob("*/")):
        if (d / "course.json").exists():
            c = load(d / "course.json", {})
            n = len(list((d / "text").glob("*.md"))) if (d / "text").exists() else 0
            print(f"Course:    {c.get('course_code', d.name):<24} {n} text file(s) · "
                  f"{'roadmap' if (d / 'roadmap.md').exists() else 'no roadmap yet (./catchup roadmaps)'}")
    print(f"App:       {'running at ' + URL if ready() else 'stopped (./catchup start)'}")
    return 0


def main():
    ap = argparse.ArgumentParser(prog="./catchup", description=__doc__.split("\n\n")[0],
                                 formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__.split("\n\n", 1)[1])
    sub = ap.add_subparsers(dest="cmd")
    st = sub.add_parser("setup", help="guided first-time setup")
    st.add_argument("--step", choices=STEPS, help="run only this step")
    st.add_argument("--resume", choices=STEPS, help=argparse.SUPPRESS)
    for name, h in [("start", "start the app and open it"), ("stop", "stop the background app"),
                    ("signin", "sign in to Canvas"), ("sync", "pull new lecture files from Canvas"),
                    ("courses", "choose which Canvas courses to study"),
                    ("status", "what's set up"), ("launcher", "add Catch-up to your app menu")]:
        sub.add_parser(name, help=h)
    rm = sub.add_parser("roadmaps", help="draft roadmaps for courses without one")
    rm.add_argument("--yes", action="store_true", help="don't ask; draft every course without a roadmap")
    rm.add_argument("--course", action="append", help="only this course folder (repeatable)")
    a = ap.parse_args()
    widen_path()
    if not a.cmd:
        ap.print_help()
        return 0
    if a.cmd == "setup":
        return cmd_setup(a)
    if a.cmd == "stop":
        return subprocess.run(["systemctl", "--user", "stop", "catchup.service"]).returncode if UNIT.exists() else \
            print("Catch-up isn't installed as a background service; stop it with Ctrl+C where it runs.") or 0
    if a.cmd in NEEDS_VENV:
        into_venv(sys.argv[1:])
    if a.cmd == "status":
        return cmd_status(a)
    if a.cmd == "start":
        return 0 if start() else 1
    if a.cmd == "signin":
        return 0 if step_signin() else 1
    if a.cmd == "courses":
        return 0 if step_courses() else 1
    if a.cmd == "roadmaps":
        return 0 if step_roadmaps(a.yes, a.course) else 1
    if a.cmd == "launcher":
        make_launchers()
        return 0
    if a.cmd == "sync":
        canvas_mod()
        import canvas_sync
        return canvas_sync.main([])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nStopped. Run the same command again to pick up where you left off.")
        sys.exit(130)
