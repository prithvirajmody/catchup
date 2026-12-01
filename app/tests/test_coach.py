"""Asides, the app wishlist, watch-outs/terms tables and file uploads. No tutor engine calls."""
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("catchup_server_coach", Path(__file__).parents[1] / "server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
_tmp = tempfile.TemporaryDirectory()
server.CALENDAR_CFG = Path(_tmp.name) / "calendar.json"
server.CALENDAR_MD = Path(_tmp.name) / "CALENDAR.md"
server.CAL_FREEZE = Path(_tmp.name) / "calendar_today.json"
server.MASTERY_LOG = Path(_tmp.name) / "mastery_log.json"
server.SHORTCUTS = Path(_tmp.name) / "shortcuts.json"

ROADMAP = """# PHYS 201 · Modern Physics · catch-up roadmap

## Queue

### L14 · Mon Nov 2 · Wave packets
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 14.2 | Wave packets | 11–16 | 14.1 | {status} |
"""


def handler(body=b"", headers=None, path="/"):
    h = object.__new__(server.H)
    h.wfile = io.BytesIO()
    h.send_response = lambda *a: None
    h.send_header = lambda *a: None
    h.end_headers = lambda: None
    h.responses = []
    h._send = lambda code, b, *a, **k: h.responses.append((code, b))
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    h.rfile = io.BytesIO(raw)
    h.headers = {"Content-Length": str(len(raw)), "Origin": f"http://127.0.0.1:{server.PORT}", **(headers or {})}
    h.path = path
    return h


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        (root / "courses" / "phys-201").mkdir(parents=True)
        (root / "courses" / "phys-201" / "course.json").write_text('{"course_code": "PHYS 201"}')
        self.roadmap = root / "courses" / "phys-201" / "roadmap.md"
        self.roadmap.write_text(ROADMAP.format(status="in progress"))
        (root / "sessions").mkdir()
        self.patches = [patch.object(server, "ROOT", root), patch.object(server, "COURSES", root / "courses"),
                        patch.object(server, "SESSIONS", root / "sessions"), patch.object(server, "_running", {}),
                        patch.object(server, "APP_REQUESTS", root / "APP_REQUESTS.md"),
                        patch.object(server, "study_calendar", side_effect=ValueError("no calendar"))]
        for p in self.patches:
            p.start()
        self.root = root

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.dir.cleanup()


class AsideTest(Sandbox):
    def turn(self, text, reply="ok", **body):
        seen = {}

        def engine(s, prompt, images, emit):
            seen["note"], seen["prompt"] = s.get("calendar_note", ""), prompt
            emit({"t": "delta", "text": reply})
            return reply, None

        if not server.load_session("a"):
            server.save_session({"id": "a", "course": "phys-201", "engine": "codex", "messages": [], "step": 4})
        h = handler()
        with patch.object(server, "run_codex", engine):
            h._chat({"session": "a", "text": text, **body})
        done = json.loads(h.wfile.getvalue().decode().strip().split("data: ")[-1])
        return seen, done, server.load_session("a")

    def test_button_aside_reaches_tutor_and_ends_on_marker(self):
        seen, done, s = self.turn("Let's take an aside", aside="aside")
        self.assertIn("Aside in progress", seen["note"])
        self.assertIn("on 14.2", seen["note"])
        self.assertIn("usual step size is 4", seen["note"])
        self.assertEqual(done["aside"]["kind"], "aside")
        seen, done, s = self.turn("got it, the crests", reply="Right.\n\nAside done. Back to the question: what is Δk?")
        self.assertIsNone(done["aside"])
        self.assertNotIn("aside", s)

    def test_typed_requests_start_the_right_kind(self):
        self.assertEqual(server.typed_aside("can we have a quick explainer aside about the concept"), "aside")
        self.assertEqual(server.typed_aside("still doesnt make sense build this up for me from the basics"), "aside")
        self.assertEqual(server.typed_aside("can we have a quick revision for the concepts before we practice"), "revision")
        self.assertIsNone(server.typed_aside("if im really struggling we can take an aside where you slowly build it up"))
        self.assertIsNone(server.typed_aside("is this a revision of my essay?"))
        seen, done, s = self.turn("i dont know any of this, can we have a quick revision for the concepts first?")
        self.assertIn("Quick revision in progress", seen["note"])

    def test_mastered_concept_ends_the_aside(self):
        self.turn("take an aside please", aside="aside")
        self.roadmap.write_text(ROADMAP.format(status="mastered"))
        seen, done, s = self.turn("next")
        self.assertIn("is over (it's mastered now)", seen["note"])
        self.assertNotIn("Aside in progress", seen["note"])

    def test_end_endpoint_and_suggestions(self):
        self.turn("x", aside="revision")
        h = handler({"kind": None}, path="/api/session/a/aside")
        h.do_POST()
        self.assertEqual(h.responses[0][0], 200)
        self.assertNotIn("aside", server.load_session("a"))
        _, done, _ = self.turn("i dont remember this lecture at all")
        self.assertEqual(done["suggest"], "revision")
        _, done, _ = self.turn("i still dont get it")
        self.assertEqual(done["suggest"], "aside")
        _, done, _ = self.turn("p = h/λ so 2p")
        self.assertIsNone(done["suggest"])


class NotebookAndWishlistTest(Sandbox):
    def test_tables_parse_with_escaped_pipes(self):
        (self.root / "courses" / "phys-201" / "watchouts.md").write_text(
            "# w\n\nintro\n\n| slip | quick check | seen | last |\n|---|---|---|---|\n"
            "| conjugate: \\|Ae^{iδ}\\|² as A²e^{2iδ} | \\|3e^{iπ/4}\\|² = ? | 1 | 2026-11-05 |\n")
        nb = server.notebook("phys-201")
        self.assertEqual(nb["terms"], [])
        self.assertEqual(nb["watchouts"][0]["quick check"], "|3e^{iπ/4}|² = ?")
        self.assertEqual(nb["watchouts"][0]["seen"], "1")

    def test_requests_add_and_toggle(self):
        h = handler({"text": "make the  plot\nbigger", "course": "phys-201"}, path="/api/requests")
        h.do_POST()
        code, rows = h.responses[0]
        self.assertEqual(code, 200)
        self.assertEqual(rows[0]["done"], False)
        self.assertTrue(rows[0]["text"].endswith("· PHYS 201 · make the plot bigger"))
        h = handler({"line": rows[0]["line"], "done": True}, path="/api/requests/done")
        h.do_POST()
        self.assertTrue(h.responses[0][1][0]["done"])
        self.assertIn("- [x] ", server.APP_REQUESTS.read_text())
        bad = handler({"text": "x"}, path="/api/requests")
        bad.do_POST()
        self.assertEqual(bad.responses[0][0], 400)


class UploadTest(Sandbox):
    def upload(self, data, name, ctype):
        server.save_session({"id": "u", "course": "phys-201", "engine": "codex", "messages": []})
        h = handler(data, headers={"Content-Type": ctype}, path=f"/api/upload?session=u&name={name}")
        h.do_POST()
        return h.responses[0]

    def test_names_are_sanitized_and_kept(self):
        self.assertEqual(server.upload_name("../../etc/My Essay (v2).DOCX", ""), ("My-Essay-v2", ".docx"))
        self.assertEqual(server.upload_name("", "image/png"), ("file", ".png"))
        code, out = self.upload(b"\x89PNG fake", "photo.png", "image/png")
        self.assertEqual((code, out["kind"]), (200, "image"))
        self.assertTrue(out["path"].startswith("courses/phys-201/uploads/") and out["path"].endswith("-photo.png"))

    def test_text_file_gets_a_readable_copy_and_reaches_the_prompt(self):
        code, out = self.upload("notes about Δx\n".encode(), "notes.txt", "text/plain")
        self.assertEqual(out["kind"], "file")
        tools = Path(__file__).parents[2] / "tools"
        if not (Path(__file__).parents[2] / ".venv" / "bin" / "python").exists():
            self.skipTest("tools venv missing")
        # the extractor lives in the real repo; the sandbox ROOT has no tools/, so run it from there
        with patch.object(server, "EXTRACTOR", tools / "extract_upload.py"), \
                patch.object(server, "VENV_PY", Path(__file__).parents[2] / ".venv" / "bin" / "python"):
            code, out = self.upload("notes about Δx\n".encode(), "notes.txt", "text/plain")
        self.assertTrue(out["text"].endswith("notes.txt.md"))
        self.assertIn("notes about Δx", (self.root / out["text"]).read_text())
        seen = {}

        def engine(s, prompt, images, emit):
            seen["prompt"] = prompt
            return "ok", None

        with patch.object(server, "run_codex", engine):
            handler()._chat({"session": "u", "text": "read this", "files": [out, {"path": "../../etc/passwd", "name": "x"}]})
        self.assertIn(f'[attached file: {out["path"]} · "notes.txt" · extracted text: {out["text"]}]', seen["prompt"])
        self.assertNotIn("passwd", seen["prompt"])
        msg = server.load_session("u")["messages"][0]
        self.assertEqual(msg["files"][0]["url"], f"/uploads/phys-201/{Path(out['path']).name}")


if __name__ == "__main__":
    unittest.main()
