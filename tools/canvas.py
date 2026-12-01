#!/usr/bin/env python3
"""Reach Canvas through the automation Chrome's session, opening the sign-in window when needed.

    .venv/bin/python tools/canvas.py status                # signed in? Never opens a window.
    .venv/bin/python tools/canvas.py login [--wait S]      # start Chrome if needed; if signed out, show the
                                                           # sign-in window and wait for the learner to finish signing in
    .venv/bin/python tools/canvas.py get PATH [--wait S] [--out FILE]
                                                           # read-only GET of a Canvas API path (all pages),
                                                           # printed as JSON; signs in first the same way

Examples of PATH:
    /api/v1/courses/<course id>/assignments?search_term=essay     (includes "rubric" if there is one)
    /api/v1/courses/<course id>/discussion_topics?only_announcements=true
    /api/v1/users/self/upcoming_events

Exit codes: 0 done, 3 still signed out (the sign-in window is open on screen), 1 anything else.

Canvas login sits behind university SSO and two-factor approval, which only a person can complete. This script never
types credentials. It brings up the window, waits, and continues once the session is live.
The browser is the automation Chrome profile used by the sync (tools/sync.md): port 9222,
~/.config/catchup-chrome. Needs websocket-client (requirements.txt).
The Canvas address comes from CATCHUP_CANVAS_URL, else from profile.json (written by `./catchup setup`).
"""
import argparse, json, os, re, shutil, subprocess, sys, time, urllib.parse, urllib.request
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winproc import hide_child_consoles  # noqa: E402
hide_child_consoles()

ROOT = Path(__file__).resolve().parent.parent


def profile():
    """profile.json at the repo root (name, pronouns, canvas_url, engine, courses), or {}."""
    try:
        return json.loads((ROOT / "profile.json").read_text())
    except (OSError, ValueError):
        return {}


CANVAS = (os.environ.get("CATCHUP_CANVAS_URL") or profile().get("canvas_url") or "").rstrip("/")
PORT = int(os.environ.get("CATCHUP_CDP_PORT", "9222"))
WIN = os.name == "nt"
PROFILE = os.path.expanduser(os.environ.get("CATCHUP_CHROME_PROFILE") or (
    os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "Catch-up", "chrome-profile") if WIN
    else "~/.config/catchup-chrome"))
LOGIN_HINT = re.compile(r"//(cas|login|sso|idp|shib)[.\w-]*/|duosecurity\.com|/login(/|\?|$)", re.I)
SIGNED_OUT = 3


class CanvasError(Exception):
    pass


# ---------- Chrome DevTools plumbing ----------

def _http(path, method="GET", timeout=2):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"null")


def chrome_up():
    try:
        _http("/json/version", timeout=1)
        return True
    except OSError:
        return False


def pages():
    return [t for t in _http("/json/list") if t.get("type") == "page"]


class _Session:
    def __init__(self, ws_url, timeout):
        import websocket  # websocket-client
        self.ws = websocket.create_connection(ws_url, timeout=timeout, suppress_origin=True)
        self.n = 0

    def __call__(self, method, **params):
        self.n += 1
        self.ws.send(json.dumps({"id": self.n, "method": method, "params": params}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == self.n:
                if "error" in msg:
                    raise CanvasError(f"{method}: {msg['error'].get('message')}")
                return msg.get("result", {})


@contextmanager
def browser(timeout=30):
    s = _Session(_http("/json/version")["webSocketDebuggerUrl"], timeout)
    try:
        yield s
    finally:
        s.ws.close()


@contextmanager
def page(tid, timeout=30):
    t = next((t for t in pages() if t["id"] == tid), None)
    if not t or "webSocketDebuggerUrl" not in t:
        raise CanvasError(f"tab {tid} is gone or already attached elsewhere")
    s = _Session(t["webSocketDebuggerUrl"], timeout)
    try:
        yield s
    finally:
        s.ws.close()


def evaluate(tid, expression, timeout=30):
    with page(tid, timeout) as p:
        r = p("Runtime.evaluate", expression=expression, awaitPromise=True, returnByValue=True)
    if "exceptionDetails" in r:
        raise CanvasError(r["exceptionDetails"].get("text", "script error"))
    return r["result"].get("value")


def wait_loaded(tid, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if evaluate(tid, "document.readyState", timeout=5) == "complete":
                return
        except Exception:
            pass  # mid-navigation: the context was replaced
        time.sleep(0.5)


def raise_tab(tid):
    """Bring the tab to the front and un-minimize its window."""
    with browser() as b:
        b("Target.activateTarget", targetId=tid)
        try:
            w = b("Browser.getWindowForTarget", targetId=tid)
            if w.get("bounds", {}).get("windowState") == "minimized":
                b("Browser.setWindowBounds", windowId=w["windowId"], bounds={"windowState": "normal"})
        except CanvasError:  # ok: raising the window is cosmetic
            pass


MAC_CHROME = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
              "/Applications/Chromium.app/Contents/MacOS/Chromium"]


def win_browsers():
    """Chrome first, then Edge, which every Windows PC has and which speaks the same DevTools protocol."""
    roots = [os.environ.get(k) for k in ("LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)")]
    rels = [r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe"]
    return [os.path.join(root, rel) for rel in rels for root in roots if root]


def find_chrome():
    if os.environ.get("CATCHUP_BROWSER") and os.path.exists(os.environ["CATCHUP_BROWSER"]):  # a specific browser
        return os.environ["CATCHUP_BROWSER"]
    if WIN:
        return next((p for p in win_browsers() if os.path.exists(p)), None)
    exe = next((shutil.which(n) for n in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser")
                if shutil.which(n)), None)
    return exe or next((p for p in MAC_CHROME if sys.platform == "darwin" and os.path.exists(p)), None)


def need_canvas():
    if not CANVAS:
        raise CanvasError("no Canvas address set yet: run ./catchup setup (or set CATCHUP_CANVAS_URL)")
    u = urllib.parse.urlsplit(CANVAS)
    local = u.hostname in ("127.0.0.1", "localhost")  # a stand-in Canvas for tests
    if u.scheme != "https" and not (u.scheme == "http" and local) or u.path not in ("", "/") or u.query:
        raise CanvasError(f"the Canvas address {CANVAS!r} must be an https:// address like https://canvas.myschool.edu")


def start_chrome():
    need_canvas()
    if os.environ.get("CODEX_SANDBOX_NETWORK_DISABLED"):
        raise CanvasError("Canvas can't be reached from the Codex sandbox (no network). "
                          "Tell the learner to open a Claude session for anything that needs Canvas.")
    if not WIN and sys.platform != "darwin" and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        raise CanvasError("no display to show the Canvas sign-in window on")
    exe = find_chrome()
    if not exe:
        raise CanvasError("Chrome isn't installed (Google Chrome or Chromium is needed for the Canvas sign-in)")
    cmd = [exe, f"--remote-debugging-port={PORT}", f"--user-data-dir={PROFILE}",
           "--no-first-run", "--no-default-browser-check", CANVAS + "/"]
    # Own systemd scope, so the browser outlives the tutor turn and a restart of catchup.service.
    if shutil.which("systemd-run") and os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        cmd = ["systemd-run", "--user", "--scope", "--quiet", *cmd]
    if WIN:  # detached, so the browser outlives this script and the app
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
    else:
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    end = time.time() + 20
    while not chrome_up():
        if time.time() > end:
            raise CanvasError("Chrome started but its debugging port never opened. A Chrome window using "
                              f"{PROFILE} may already be open without it; close that window and retry.")
        time.sleep(0.5)
    for t in pages():
        wait_loaded(t["id"])


# ---------- Canvas session ----------

def on_canvas(url):
    if not CANVAS:
        return False
    return url == CANVAS or url.startswith(CANVAS + "/")


_WHOAMI = r"""fetch('/api/v1/users/self', {headers: {Accept: 'application/json'}, credentials: 'same-origin'})
  .then(async r => r.ok ? JSON.parse((await r.text()).replace(/^while\(1\);/, '')) : null).catch(() => null)"""


def whoami(tab):
    """The signed-in Canvas user for this Canvas tab's session, or None."""
    try:
        u = evaluate(tab["id"], _WHOAMI, timeout=15)
    except Exception:
        return None
    return u if isinstance(u, dict) and u.get("id") else None


def canvas_tabs():
    return [t for t in pages() if on_canvas(t["url"]) and not LOGIN_HINT.search(t["url"])]


def notify():
    if shutil.which("notify-send"):
        subprocess.run(["notify-send", "-a", "Catch-up", "-u", "critical", "Canvas sign-in needed",
                        "Sign in (password + two-factor) in the Chrome window that just opened."],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)


def show_login():
    """Bring up a sign-in page: reuse one that is already open, else turn a signed-out Canvas tab into
    one, else open a new window."""
    tabs = pages()
    login = next((t for t in tabs if LOGIN_HINT.search(t["url"])), None)
    stale = next((t for t in tabs if on_canvas(t["url"])), None)
    if login:
        tid = login["id"]
    elif stale:
        tid = stale["id"]
        with page(tid) as p:
            p("Page.navigate", url=CANVAS + "/")  # signed out, so Canvas redirects to the SSO page
        wait_loaded(tid)
    else:
        with browser() as b:
            tid = b("Target.createTarget", url=CANVAS + "/", newWindow=True)["targetId"]
        wait_loaded(tid)
    raise_tab(tid)
    notify()


def ensure_login(wait, show=True):
    """Return (tab, user) once Canvas is signed in. When signed out and `show`, bring up the sign-in
    window and poll for up to `wait` seconds. Returns (None, None) if still signed out."""
    need_canvas()
    if not chrome_up():
        if not show:
            return None, None
        start_chrome()
    end, shown = time.time() + wait, False
    while True:
        for tab in canvas_tabs():
            user = whoami(tab)
            if user:
                return tab, user
        if not show:
            return None, None
        if not shown:
            show_login()
            shown = True
            print(f"Canvas sign-in window is open; waiting up to {wait} s for sign-in…", file=sys.stderr, flush=True)
        if time.time() >= end:
            return None, None
        time.sleep(3)


_GET = r"""(async () => {
  let url = __URL__, out = null;
  for (let n = 0; url && n < 50; n++) {
    const r = await fetch(url, {headers: {Accept: 'application/json'}, credentials: 'same-origin'});
    if (!r.ok) return JSON.stringify({error: r.status, url});
    let j;
    try { j = JSON.parse((await r.text()).replace(/^while\(1\);/, '')); }
    catch (e) { return JSON.stringify({error: 'not JSON', url: r.url}); }
    if (!Array.isArray(j)) return JSON.stringify({data: j});
    out = (out || []).concat(j);
    const next = (r.headers.get('Link') || '').split(',').find(s => s.includes('rel="next"'));
    url = next ? next.match(/<([^>]+)>/)[1] : null;
  }
  return JSON.stringify({data: out});
})()"""


def api_url(path):
    need_canvas()
    url = path if on_canvas(path) else CANVAS + "/" + path.lstrip("/")
    raw = urllib.parse.urlsplit(url).path
    if ".." in raw or "\\" in raw or re.search(r"%2e|%2f|%5c", raw, re.I):  # no climbing out of /api/v1/
        raise CanvasError("Canvas API paths can't contain '..', backslashes or encoded slashes")
    if not raw.startswith("/api/v1/"):
        raise CanvasError("only Canvas API paths (/api/v1/...) can be read")
    return url


def get(path, wait):
    url = api_url(path)
    for _ in range(2):
        tab, _user = ensure_login(wait)
        if not tab:
            return None
        res = json.loads(evaluate(tab["id"], _GET.replace("__URL__", json.dumps(url)), timeout=120))
        if res.get("error") == 401:
            continue  # session expired between the check and the request: sign in again
        if "error" in res:
            raise CanvasError(f"Canvas answered {res['error']} for {res.get('url')}")
        return res["data"]
    return None


def _signed_out(wait):
    print(f"SIGN-IN NEEDED: the Canvas sign-in window is open on the learner's screen (password + two-factor), and nobody signed in "
          f"within {wait} s. Ask the learner to finish signing in there, then run the same command again.")
    return SIGNED_OUT


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="report whether Canvas is signed in; never opens a window")
    lg = sub.add_parser("login", help="open the sign-in window if needed and wait for sign-in")
    gt = sub.add_parser("get", help="read-only GET of a Canvas API path, all pages, as JSON")
    gt.add_argument("path")
    gt.add_argument("--out", help="write the JSON here instead of printing it")
    for p in (lg, gt):
        # 100 s plus Chrome's start-up fits inside a tutor's default 2-minute Bash timeout.
        p.add_argument("--wait", type=int, default=100, help="seconds to wait for sign-in (default 100)")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "status":
            need_canvas()
            if not chrome_up():
                print("signed out: the automation Chrome isn't running")
                return SIGNED_OUT
            _tab, user = ensure_login(0, show=False)
            print(f"signed in as {user['name']}" if user else "signed out")
            return 0 if user else SIGNED_OUT
        if a.cmd == "login":
            _tab, user = ensure_login(a.wait)
            if not user:
                return _signed_out(a.wait)
            print(f"signed in as {user['name']}")
            return 0
        data = get(a.path, a.wait)
        if data is None:
            return _signed_out(a.wait)
        text = json.dumps(data, indent=1, ensure_ascii=False)
        if a.out:
            with open(a.out, "w") as fh:
                fh.write(text + "\n")
            print(f"wrote {a.out} ({len(data) if isinstance(data, list) else 1} item(s))")
        else:
            print(text)
        return 0
    except (CanvasError, OSError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
