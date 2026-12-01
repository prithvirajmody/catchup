"""End-to-end check of an installed Catch-up, run by CI on Windows, macOS and Linux.

    <install dir>/.venv/.../python -X utf8 .github/ci/e2e.py <install dir>

Starts a stand-in Canvas server and a headless browser (Chrome, or Edge on Windows), runs the installed app on
port 8796, and drives the setup page's API the way the page does: profile, study time, Canvas sign-in, course list,
download and text extraction, then checks the app serves the course, a rendered PDF page and its libraries.
"""
import json, os, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(sys.argv[1]).resolve()
TMP = Path(tempfile.mkdtemp(prefix="catchup-e2e-"))
CANVAS_PORT = 8899
CDP_PORT = int(os.environ.get("E2E_CDP_PORT", "9333"))
APP_PORT = int(os.environ.get("E2E_APP_PORT", "8796"))
CANVAS, APP = f"http://127.0.0.1:{CANVAS_PORT}", f"http://127.0.0.1:{APP_PORT}"
NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def log(msg):
    print(f"[e2e {time.strftime('%H:%M:%S')}] {msg}", flush=True)


def lecture_pdf():
    import matplotlib
    matplotlib.use("Agg")
    matplotlib.rcParams["pdf.fonttype"] = 42
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages
    out = TMP / "lecture.pdf"
    with PdfPages(out) as pp:
        for t in ["Lecture 1: Newton's second law. Net force F equals mass times acceleration, F = m a.",
                  "Free body diagrams: draw every force acting on the object. Normal force, gravity, tension."]:
            f = plt.figure()
            f.text(0.05, 0.5, t, wrap=True)
            pp.savefig(f)
            plt.close(f)
    return out.read_bytes()


def fake_canvas(pdf):
    syllabus = "<p>" + "Physics 7A covers mechanics. Midterm exam on Friday October 10, 2030 covering lectures 1 to 5. " * 4 + "</p>"
    routes = {
        "/api/v1/users/self": {"id": 1, "name": "Test Student"},
        "/api/v1/courses": [
            {"id": 101, "name": "Intro Physics", "course_code": "PHYS 7A", "term": {"name": "Fall 2030", "end_at": "2030-12-20T00:00:00Z"}},
            {"id": 102, "name": "Old History", "course_code": "HIST 1", "term": {"name": "Spring 2020", "end_at": "2020-06-01T00:00:00Z"}}],
        "/api/v1/courses/101/modules": [{"position": 1, "name": "Week 1",
                                         "items": [{"type": "File", "content_id": 501, "title": "Lecture 1", "position": 1}]}],
        "/api/v1/courses/101/files": [{"id": 501, "display_name": "Lecture 1 Newton.pdf", "filename": "Lecture 1 Newton.pdf",
                                       "size": len(pdf), "url": CANVAS + "/files/501/download",
                                       "updated_at": "2030-09-01T00:00:00Z", "folder_id": 9}],
        "/api/v1/courses/101/folders": [{"id": 9, "full_name": "course files"}],
        "/api/v1/courses/101/pages": [],
        "/api/v1/courses/101": {"id": 101, "syllabus_body": syllabus, "updated_at": "2030-09-01T00:00:00Z"},
    }

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            path = urlsplit(self.path).path
            code, ctype = 200, "application/json"
            if path == "/files/501/download":
                body, ctype = pdf, "application/pdf"
            elif path in routes:
                body = ("while(1);" + json.dumps(routes[path])).encode()
            elif path.startswith("/api/"):
                code, body = 404, b'{"errors":[{"message":"not found"}]}'
            else:
                body, ctype = b"<html><body>Dashboard</body></html>", "text/html"
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", CANVAS_PORT), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()


STARTUP_BUDGET_S = float(os.environ.get("E2E_STARTUP_BUDGET", "20"))  # launch.py → /api/health answering


def status_of(path, headers):
    req = urllib.request.Request(APP + path, headers=headers)
    try:
        with NO_PROXY.open(req, timeout=30) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def call(path, body=None, timeout=180):
    req = urllib.request.Request(APP + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="GET" if body is None else "POST")
    try:
        with NO_PROXY.open(req, timeout=timeout) as r:
            data, ctype = r.read(), r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        raise AssertionError(f"{path} answered {e.code}: {e.read()[:500]!r}")
    return json.loads(data) if ctype.startswith("application/json") else (ctype, data)


def wait_for(what, fn, seconds):
    end = time.time() + seconds
    while time.time() < end:
        got = fn()
        if got:
            return got
        time.sleep(2)
    raise AssertionError(f"timed out after {seconds} s waiting for {what}")


def main():
    log(f"install dir {ROOT}, python {sys.version.split()[0]}, utf8 mode {sys.flags.utf8_mode}")
    fake_canvas(lecture_pdf())
    sys.path.insert(0, str(ROOT / "tools"))
    import canvas
    browser = canvas.find_chrome()
    assert browser, "no Chrome, Chromium or Edge found"
    log(f"browser {browser}")
    chrome = subprocess.Popen([browser, "--headless=new", f"--remote-debugging-port={CDP_PORT}",
                               f"--user-data-dir={TMP / 'browser'}", "--no-first-run", "--no-default-browser-check",
                               CANVAS + "/"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    env = dict(os.environ, CATCHUP_PORT=str(APP_PORT), CATCHUP_CDP_PORT=str(CDP_PORT),
               CATCHUP_CHROME_PROFILE=str(TMP / "browser"))
    try:
        t0 = time.time()
        subprocess.run([sys.executable, str(ROOT / "app/launch.py"), "--no-open"], env=env, check=True, timeout=60)
        startup = time.time() - t0
        log(f"startup: {startup:.1f} s (budget {STARTUP_BUDGET_S:.0f} s)")
        assert startup <= STARTUP_BUDGET_S, f"startup took {startup:.1f} s, over the {STARTUP_BUDGET_S:.0f} s budget"
        assert call("/api/health")["app"] == "catchup"
        # Web pages elsewhere must not reach the app (DNS rebinding, cross-site requests), over real HTTP.
        assert status_of("/api/courses", {"Host": f"evil.example:{APP_PORT}"}) == 403, "foreign Host accepted"
        assert status_of("/api/setup/state", {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors"}) == 403, \
            "cross-site request accepted"
        assert status_of("/setup", {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate",
                                    "Sec-Fetch-Dest": "document"}) == 200, "a link to the setup page was refused"
        ctype, html = call("/setup")
        assert b"Set up Catch-up" in html, "setup page missing"
        state = call("/api/setup/state")
        log(f"checks {state['checks']}")
        assert state["checks"]["libs"] and state["checks"]["venv"] and state["checks"]["chrome"], state["checks"]

        r = call("/api/setup/profile", {"name": "Maya Lopez", "pronouns": "she/her", "canvas_url": CANVAS,
                                         "about": "Visual learner; café ✓ naïve résumé", "engine": "claude"})
        assert r.get("ok"), r
        assert call("/api/setup/calendar", {"weekday": 2.5, "weekend": 4, "bedtime": "23:30"})["ok"]
        prof = json.loads((ROOT / "profile.json").read_text(encoding="utf-8"))
        assert prof["about"].endswith("naïve résumé"), "profile isn't UTF-8"

        user = wait_for("Canvas sign-in", lambda: (lambda c: c.get("signed_in") and c)(call("/api/setup/canvas")), 90)
        log(f"Canvas: signed in as {user['name']}")
        found = call("/api/setup/canvas-courses")["courses"]
        assert [c["id"] for c in found] == [101, 102], found
        assert found[0]["current"] and not found[1]["current"], found

        call("/api/setup/sync", {"ids": [101]})
        job = wait_for("the sync job", lambda: (lambda j: j and not j["running"] and j)(call("/api/setup/state")["jobs"].get("sync")), 300)
        log("sync output:\n  " + "\n  ".join(job["lines"]))
        assert job["rc"] == 0, f"sync failed with {job['rc']}"
        course = next(c for c in call("/api/setup/state")["courses"] if c["slug"] == "phys-7a")
        assert course["texts"] >= 2, course
        text = next((ROOT / "courses/phys-7a/text").glob("501_*.md")).read_text(encoding="utf-8")
        assert "Newton" in text and "## Page 2" in text, text[:400]

        assert any(c["slug"] == "phys-7a" for c in call("/api/courses"))
        ctype, png = call("/page/phys-7a/501/1")
        assert ctype.startswith("image/png") and png[:4] == b"\x89PNG", ctype
        for lib in ("/vendor/katex/katex.min.js", "/vendor/mermaid/mermaid.min.js", "/vendor/mathjs/math.js", "/"):
            ctype, body = call(lib)
            assert len(body) > 1000, lib
        # browsers refuse stylesheets and module scripts with the wrong type (Windows' registry can supply one)
        for path, want in (("/", "text/html"), ("/setup", "text/html"), ("/static/style.css", "text/css"),
                           ("/static/setup.css", "text/css"), ("/static/app.js", "text/javascript"),
                           ("/vendor/katex/katex.min.css", "text/css"), ("/static/icon.svg", "image/svg+xml")):
            ctype, _ = call(path)
            assert ctype.split(";")[0] == want, f"{path} served as {ctype}, want {want}"
        with NO_PROXY.open(APP + "/static/style.css", timeout=30) as r:
            assert r.headers.get("X-Content-Type-Options") == "nosniff", "no nosniff header"
        tutor = call("/api/setup/tutor/claude")
        log(f"tutor: {tutor}")
        assert tutor["installed"], "the installer didn't install Claude Code"
        log("E2E OK")
    except BaseException:
        try:  # what the browser had open helps explain a failed sign-in or crawl
            with NO_PROXY.open(f"http://127.0.0.1:{CDP_PORT}/json/list", timeout=5) as r:
                log("browser tabs: " + json.dumps([(t.get("type"), t.get("url")) for t in json.load(r)]))
        except Exception as e:
            log(f"browser tabs: unavailable ({e})")
        tail = (ROOT / "app/server.log")
        if tail.exists():
            log("server log tail:\n" + "".join(tail.read_text(errors="replace").splitlines(True)[-20:]))
        raise
    finally:
        if os.name == "nt":  # the browser's helper processes too, so the next run gets a clean port
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(chrome.pid)], capture_output=True)
        else:
            chrome.terminate()


if __name__ == "__main__":
    main()
