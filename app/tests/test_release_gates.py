"""Release gates: invariants that, if broken, reach users on machines CI doesn't look like.

Each test names the escape that earned it its place (Catch-up release, Nov 30 - Dec 1 2026) or the incident class.
"""
import ast
import importlib.util
import io
import re
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / "app"
spec = importlib.util.spec_from_file_location("catchup_server_gates", APP / "server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)

PY_FILES = sorted([*APP.glob("*.py"), *(ROOT / "tools").glob("*.py")])


def request(path, headers=None, method="GET"):
    """Run one request through the real handler; returns (status, headers dict, body bytes)."""
    h = object.__new__(server.H)
    h.path, h.headers, h.wfile = path, dict(headers or {}), io.BytesIO()
    h.rfile = io.BytesIO(b"{}")
    out = {"status": None, "headers": {}}
    h.send_response = lambda code, *a: out.__setitem__("status", code)
    h.send_header = lambda k, v: out["headers"].__setitem__(k, v)
    h.end_headers = lambda: None
    (h.do_GET if method == "GET" else h.do_POST)()
    return out["status"], out["headers"], h.wfile.getvalue()


class ErrorPathGate(unittest.TestCase):
    """92% of catastrophic failures came from mishandled errors, often empty handlers (Yuan et al., OSDI 2014)."""

    def test_silent_handlers_say_why_and_none_are_bare(self):
        problems = []
        for f in PY_FILES:
            src = f.read_text()
            lines = src.splitlines()
            for node in ast.walk(ast.parse(src)):
                if not isinstance(node, ast.ExceptHandler):
                    continue
                where = f"{f.relative_to(ROOT)}:{node.lineno}"
                if node.type is None:
                    problems.append(f"{where}: bare except")
                body = node.body
                if len(body) == 1 and isinstance(body[0], (ast.Pass, ast.Continue)):
                    said = "#" in lines[node.lineno - 1] or "#" in lines[body[0].lineno - 1]
                    if not said:
                        problems.append(f"{where}: silent handler without a '# ok: reason' comment")
        self.assertEqual(problems, [], "\n".join(problems))


class ConsoleWindowGate(unittest.TestCase):
    """Escape #4: console windows flashed over the page from a window-less server on Windows."""

    EXEMPT = {
        "server.py": "patches subprocess.Popen itself at import (CREATE_NO_WINDOW + PATH resolution)",
        "setup_api.py": "runs inside the server process, under the server's patch",
        "learning.py": "runs inside the server process, under the server's patch",
        "launch.py": "its only Windows child (the server) passes creationflags explicitly",
        "export_public.py": "developer-only, never shipped or run on Windows",
        "winproc.py": "is the helper",
    }

    def test_programs_are_started_without_new_windows(self):
        missing = [f.name for f in PY_FILES
                   if re.search(r"subprocess\.(run|Popen|call|check_output|check_call)\(", f.read_text())
                   and f.name not in self.EXEMPT and "hide_child_consoles()" not in f.read_text()]
        self.assertEqual(missing, [], "call winproc.hide_child_consoles() at start-up in: " + ", ".join(missing))


class ServingGate(unittest.TestCase):
    """Escapes #2 and #10: CSS served as text/plain on Windows; stale assets cached for an hour."""

    def test_types_are_pinned_even_when_the_registry_lies(self):
        with patch.object(server.mimetypes, "guess_type", lambda *a, **k: ("text/plain", None)):
            for path, want in (("/static/style.css", "text/css"), ("/static/app.js", "text/javascript"),
                               ("/static/icon.svg", "image/svg+xml"), ("/", "text/html")):
                status, headers, _ = request(path)
                self.assertEqual(status, 200, path)
                self.assertEqual(headers["Content-Type"].split(";")[0], want, path)
                self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff", path)

    def test_pages_are_never_cached_and_assets_are_versioned(self):
        for page in ("/", "/setup"):
            _, headers, body = request(page)
            self.assertEqual(headers["Cache-Control"], "no-store", page)
            for ref in re.findall(r'(?:src|href)="(/(?:static|vendor)/[^"]+\.(?:js|css))([^"]*)"', body.decode()):
                self.assertTrue(ref[1].startswith("?v="), f"{page}: {ref[0]} has no ?v= version, browsers may keep a stale copy")


class LocalhostGate(unittest.TestCase):
    """CVE-2025-49596 (MCP Inspector) and Ollama-style DNS rebinding: web pages reaching a local app."""

    PORT = server.PORT

    def test_foreign_host_is_refused(self):
        status, _, _ = request("/api/courses", {"Host": f"evil.example:{self.PORT}"})
        self.assertEqual(status, 403)

    def test_cross_site_requests_to_data_are_refused(self):
        for path in ("/api/courses", "/api/sessions", "/api/setup/state", "/static/app.js"):
            status, _, _ = request(path, {"Host": f"127.0.0.1:{self.PORT}", "Sec-Fetch-Site": "cross-site",
                                          "Sec-Fetch-Mode": "no-cors"})
            self.assertEqual(status, 403, path)
        status, _, _ = request("/api/setup/state", {"Host": f"127.0.0.1:{self.PORT}", "Sec-Fetch-Site": "same-site"})
        self.assertEqual(status, 403, "another localhost port is a different site's page")

    def test_cross_site_post_is_refused(self):
        status, _, _ = request("/api/setup/profile", {"Host": f"127.0.0.1:{self.PORT}", "Origin": "https://evil.example",
                                                      "Content-Length": "2"}, method="POST")
        self.assertEqual(status, 403)

    def test_links_to_the_app_and_own_requests_still_work(self):
        status, _, _ = request("/setup", {"Host": f"127.0.0.1:{self.PORT}", "Sec-Fetch-Site": "cross-site",
                                          "Sec-Fetch-Mode": "navigate"})
        self.assertEqual(status, 200)
        status, _, _ = request("/api/health", {"Host": f"localhost:{self.PORT}", "Sec-Fetch-Site": "same-origin"})
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
