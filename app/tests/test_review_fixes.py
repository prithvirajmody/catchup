"""Regression tests for findings from the adversarial review (security, bugs, LLM/agent lenses; Dec 2026).

Each test names the finding it pins down. If one fails, the old problem is back.
"""
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "app"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


server = load("catchup_server_review", APP / "server.py")
setup_api = load("catchup_setup_review", APP / "setup_api.py")
sys.path.insert(0, str(ROOT / "tools"))
import canvas  # noqa: E402
import sync  # noqa: E402


def request(path, headers=None):
    h = object.__new__(server.H)
    h.path, h.headers, h.wfile = path, dict(headers or {}), io.BytesIO()
    out = {"status": None, "headers": {}}
    h.send_response = lambda code, *a: out.__setitem__("status", code)
    h.send_header = lambda k, v: out["headers"].__setitem__(k, v)
    h.end_headers = lambda: None
    h.do_GET()
    return out["status"], out["headers"], h.wfile.getvalue()


class TutorConfinement(unittest.TestCase):
    """Critical: a tutor turn could run any Python and edit the app; untrusted lecture text reaches it."""

    def test_rules_allow_course_edits_and_named_tools_only(self):
        rules = server.tutor_rules()["permissions"]
        self.assertIn("Edit(./courses/**)", rules["allow"])
        for rule in rules["allow"]:
            if rule.startswith(("Bash(", "PowerShell(")):
                self.assertRegex(rule, r"python(\.exe)? tools/\w+\.py", f"general command allowed: {rule}")
        for path in ("app/**", "tools/**", ".venv/**", "profile.json", "AGENTS.md"):
            self.assertIn(f"Edit(./{path})", rules["deny"])
        self.assertEqual(rules["defaultMode"], "dontAsk")

    def test_tutor_runs_restricted_and_never_accept_edits(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server, "CACHE", Path(d)):
            flags = server.claude_confined("opus")
        self.assertIn("--restricted", flags)
        self.assertEqual(flags[flags.index("--permission-mode") + 1], "dontAsk")
        self.assertIn("--max-turns", flags)
        self.assertNotIn("acceptEdits", flags)
        self.assertNotIn("--allowedTools", flags)

    def test_text_only_calls_get_no_tools(self):
        calls = []
        fake = lambda cmd, **k: calls.append(cmd) or type("R", (), {"stdout": '{"result": "ok"}', "stderr": "", "returncode": 0})()
        with patch.object(server.subprocess, "run", fake):
            server.lightning_engine("q")
            server.sim_engine_call("q")
        for cmd in calls:
            self.assertEqual(cmd[cmd.index("--tools") + 1], "", cmd)
            self.assertIn("--restricted", cmd)


class FigureRunner(unittest.TestCase):
    """The tutor's only way to run its own Python (circuit drawings) is tools/figure.py, with guard rails."""

    def run_fig(self, code):
        with tempfile.TemporaryDirectory() as d:
            inst = Path(d)
            (inst / "tools").mkdir()
            (inst / "tools" / "figure.py").write_bytes((ROOT / "tools" / "figure.py").read_bytes())
            media = inst / "courses" / "demo" / "media"
            media.mkdir(parents=True)
            (media / "f.py").write_text(code)
            outside = Path.home() / f".catchup-figure-escape-{os.getpid()}"
            r = subprocess.run([sys.executable, str(inst / "tools" / "figure.py"), str(media / "f.py")],
                               capture_output=True, text=True, timeout=60,
                               env={**os.environ, "TMPDIR": str(media)})
            escaped = outside.exists()
            if escaped:
                outside.unlink()
            return r, sorted(p.name for p in media.iterdir()), escaped, outside

    def test_blocks_network_programs_and_outside_writes(self):
        for code in ("import socket; socket.create_connection(('127.0.0.1', 9))",
                     "import subprocess; subprocess.run(['true'])", "import os; os.system('true')"):
            r, _, _, _ = self.run_fig(code)
            self.assertNotEqual(r.returncode, 0, code)
            self.assertIn("PermissionError", r.stderr, code)
        r, _, escaped, outside = self.run_fig(f"open({str(Path.home() / ('.catchup-figure-escape-' + str(os.getpid())))!r}, 'w').write('x')")
        self.assertFalse(escaped, "a figure script wrote outside its media folder")
        self.assertIn("PermissionError", r.stderr)

    def test_a_normal_figure_still_draws(self):
        r, files, _, _ = self.run_fig("open('drawing.svg', 'w').write('<svg/>')\nprint('ok')")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("drawing.svg", files)

    def test_only_scripts_in_a_media_folder(self):
        r = subprocess.run([sys.executable, str(ROOT / "tools" / "figure.py"), str(ROOT / "tools" / "figure.py")],
                           capture_output=True, text=True, timeout=30)
        self.assertNotEqual(r.returncode, 0)


class ServingAndPaths(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        c = Path(self.tmp.name) / "courses" / "demo"
        for sub in ("uploads", "media", "files"):
            (c / sub).mkdir(parents=True)
        (c / "course.json").write_text(json.dumps({"id": 1, "name": "Demo", "course_code": "DEMO 1"}))
        (c / "uploads" / "notes.html").write_text("<script>alert(1)</script>")
        (c / "media" / "fig.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")
        bad = Path(self.tmp.name) / "courses" / "broken"
        bad.mkdir()
        (bad / "course.json").write_text('{"id": 2, "name": "Bro')
        self.p = [patch.object(server, "COURSES", Path(self.tmp.name) / "courses"),
                  patch.object(server, "SESSIONS", Path(self.tmp.name) / "sessions")]
        for x in self.p:
            x.start()
        (Path(self.tmp.name) / "sessions").mkdir()

    def tearDown(self):
        for x in self.p:
            x.stop()
        self.tmp.cleanup()

    def test_uploads_and_media_are_inert(self):
        """Medium: uploaded or tutor-written HTML/SVG ran script in the app's own origin."""
        status, h, _ = request("/uploads/demo/notes.html")
        self.assertEqual(status, 200)
        self.assertTrue(h["Content-Type"].startswith("text/plain"))
        self.assertIn("sandbox", h["Content-Security-Policy"])
        status, h, _ = request("/media/demo/fig.svg")
        self.assertIn("sandbox", h["Content-Security-Policy"])

    def test_pages_carry_csp_and_refuse_framing(self):
        """High: tutor output could load remote images (exfiltration) and forms (phishing); any site could frame the app."""
        _, h, _ = request("/")
        csp = h["Content-Security-Policy"]
        for part in ("img-src 'self' data: blob:", "form-action 'self'", "frame-ancestors 'none'", "script-src 'self'"):
            self.assertIn(part, csp)
        self.assertEqual(h["X-Frame-Options"], "DENY")

    def test_windows_network_and_absolute_paths_are_refused(self):
        for tail in ("%5C%5Cattacker%5Cshare%5Ca.png", "C:/Windows/win.ini", "%2Fetc%2Fpasswd"):
            status, _, _ = request(f"/uploads/demo/{tail}")
            self.assertEqual(status, 404, tail)

    def test_session_ids_cannot_name_other_files(self):
        """Low: a crafted session id read and wrote .json files anywhere."""
        self.assertIsNone(server.load_session("../../courses/demo/uploads/x"))
        with self.assertRaises(ValueError):
            server.save_session({"id": "/../../../tmp/x", "messages": []})

    def test_one_broken_course_doesnt_hide_the_rest(self):
        """Medium: a truncated course.json made /api/courses fail, so every course vanished."""
        slugs = {c["slug"] for c in server.courses()}
        self.assertEqual(slugs, {"demo", "broken"})


class SetupData(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cal = Path(self.tmp.name) / "calendar.json"
        self.p = patch.object(setup_api.cli, "CALENDAR", self.cal)
        self.p.start()

    def tearDown(self):
        self.p.stop()
        self.tmp.cleanup()

    def test_unreadable_calendar_is_never_overwritten(self):
        """High: Study time treated an invalid calendar.json as empty and replaced it, losing exams and tasks."""
        broken = '{"tasks": [{"title": "Midterm"},], "weekly_hours": {}}'
        self.cal.write_text(broken)
        with self.assertRaises(ValueError):
            setup_api.save_calendar({"weekday": 2, "weekend": 3})
        self.assertEqual(self.cal.read_text(), broken)

    def test_per_day_hours_survive_an_unchanged_save(self):
        """High: pressing Save flattened different per-day hours to one weekday/weekend value."""
        week = {"mon": 1, "tue": 0, "wed": 3, "thu": 2, "fri": 0, "sat": 6, "sun": 5}
        self.cal.write_text(json.dumps({"weekly_hours": week, "tasks": [{"title": "PS 5"}]}))
        setup_api.save_calendar({"weekday": 1, "weekend": 6, "bedtime": "23:00"})
        saved = json.loads(self.cal.read_text())
        self.assertEqual(saved["weekly_hours"], week)
        self.assertEqual(saved["tasks"], [{"title": "PS 5"}])
        setup_api.save_calendar({"weekday": 2, "weekend": 6})
        self.assertEqual(json.loads(self.cal.read_text())["weekly_hours"]["wed"], 2)

    def test_a_job_with_odd_output_bytes_still_finishes(self):
        """Medium: one non-UTF-8 byte killed the reader thread; the job showed 'running' forever."""
        job = setup_api.Job("demo", [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'ok \\xff\\xfe done\\n')"])
        deadline = time.time() + 10
        while job.rc is None and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(job.rc, 0)
        self.assertFalse(job.state()["running"])


class SyncData(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.p = patch.object(sync, "COURSES", Path(self.tmp.name))
        self.p.start()

    def tearDown(self):
        self.p.stop()
        self.tmp.cleanup()

    def test_courses_with_similar_codes_get_separate_folders(self):
        """Medium: "CHEM 2A" and "CHEM 2A LAB" were merged into one folder."""
        a = {"id": 201, "name": "Chem", "course_code": "CHEM 2A", "modules": [], "files": [], "folders": []}
        b = {"id": 202, "name": "Chem lab", "course_code": "CHEM 2A LAB", "modules": [], "files": [], "folders": []}
        sync.sync_course(a)
        sync.sync_course(b)
        self.assertNotEqual(sync.slug_for(a), sync.slug_for(b))
        self.assertEqual(json.loads((Path(self.tmp.name) / sync.slug_for(a) / "course.json").read_text())["id"], 201)

    def test_old_copy_isnt_extracted_as_the_new_version(self):
        """Medium: after a failed re-download, the old PDF's text was saved under the new version's date."""
        f = {"id": 7, "display_name": "L1.txt", "filename": "L1.txt", "size": 10, "url": "http://x/7",
             "updated_at": "2030-09-02", "folder_id": 1}
        c = {"id": 3, "name": "Phys", "course_code": "PHYS 7A", "modules": [], "files": [f], "folders": []}
        cdir = Path(self.tmp.name) / sync.slug_for(c)
        (cdir / "files").mkdir(parents=True)
        (cdir / "files" / "7_L1.txt").write_text("old lecture")
        (cdir / "downloads.json").write_text(json.dumps({"7": "2030-09-01"}))  # what's on disk is the old version
        _, new, _, failed = sync.sync_course(c)
        self.assertEqual(new, [])
        self.assertTrue(any("newer version" in why for _, why in failed), failed)


class CanvasHelper(unittest.TestCase):
    def test_api_paths_cant_climb_out(self):
        """High (with agent access): /api/v1/../../profile passed the /api/v1/ prefix check."""
        with patch.object(canvas, "CANVAS", "https://canvas.school.edu"):
            for bad in ("/api/v1/../../profile/settings", "/api/v1/%2e%2e/x", "/api/v1/a%2Fb"):
                with self.assertRaises(canvas.CanvasError, msg=bad):
                    canvas.api_url(bad)
            self.assertTrue(canvas.api_url("/api/v1/users/self").endswith("/api/v1/users/self"))

    def test_canvas_address_must_be_https(self):
        for bad in ("http://lookalike.example", "https://canvas.school.edu/login?x=1", "javascript:alert(1)"):
            with patch.object(canvas, "CANVAS", bad), self.assertRaises(canvas.CanvasError, msg=bad):
                canvas.need_canvas()
        with patch.object(canvas, "CANVAS", "http://127.0.0.1:" + str(8000 + 899)):  # a local stand-in port
            canvas.need_canvas()  # a local stand-in for tests is fine


if __name__ == "__main__":
    unittest.main()
