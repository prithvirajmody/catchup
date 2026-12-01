"""Exam aids: reading what Canvas allows in an exam, the sheet panel's API, his own sheet, and the tutor's note.
No Canvas, tutor engine or network calls."""
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("catchup_server_aids", APP / "server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
aids = server.exam_aids

ROADMAP = """# PHYS 201 · Modern Physics · catch-up roadmap

- Next exam: {exam}, Fri Nov 20, covering L10–12

## Queue

### L10 · Mon Oct 12 · Photons
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 10.1 | Photoelectric effect | 2–4 | — | queued |
"""


def handler(body=b"", path="/"):
    h = object.__new__(server.H)
    h.wfile = io.BytesIO()
    h.send_response = lambda *a: None
    h.send_header = lambda *a: None
    h.end_headers = lambda: None
    h.responses = []
    h._send = lambda code, b, *a, **k: h.responses.append((code, b))
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    h.rfile = io.BytesIO(raw)
    h.headers = {"Content-Length": str(len(raw)), "Origin": f"http://127.0.0.1:{server.PORT}"}
    h.path = path
    return h


class ClassifyTest(unittest.TestCase):
    def kind(self, s):
        r = aids.classify(aids.clean(s))
        return r and r["kind"]

    def test_provided_formula_sheets(self):
        self.assertEqual(self.kind("A formula sheet (found in Canvas Files) and scratch paper will be provided with the exam."), "provided")
        self.assertEqual(self.kind("During this exam, I am permitted only to consult the formula sheet attached to the exam."), "provided")
        self.assertEqual(self.kind("An equation booklet is included with the final."), "provided")

    def test_own_sheet_and_its_details(self):
        s = ("Exams are closed book/notes: you may bring a graphing calculator (without internet connectivity), one "
             "double-sided 8.5x11 hand-written sheet of notes, and scratch paper to exams.")
        r = aids.classify(aids.clean(s))
        self.assertEqual(r["kind"], "own")
        self.assertEqual((r["count"], r["sides"], r["size"], r["handwritten"]), (1, 2, "8.5×11", True))
        self.assertEqual(aids.describe_own(r), "one double-sided 8.5×11 handwritten sheet")
        # the same rule on an intro slide, with PDF extraction damage (tt ligature, × as an arrow)
        r = aids.classify(aids.clean("On exams you may use: a graphing calculator, one double-sided 8.5 → 11 sheet of hand-wri!en notes, and your brain."))
        self.assertEqual((r["kind"], r["size"], r["handwritten"]), ("own", "8.5×11", True))
        r = aids.classify(aids.clean("You may bring one 3x5 index card to each quiz."))
        self.assertEqual((r["kind"], r["size"]), ("own", "3×5 card"))
        self.assertEqual(aids.describe_own(r), "one 3×5 card")
        self.assertEqual(self.kind("Students may bring their own formula sheet to the midterm."), "own")
        r = aids.classify(aids.clean("For the final you may bring a calculator and two sheets of notes."))
        self.assertEqual((r["count"], aids.describe_own(r)), (2, "two sheets"))

    def test_closed_book_and_noise(self):
        self.assertEqual(self.kind("Exams are closed book and the use of AI is not permitted."), "none")
        self.assertEqual(self.kind("No notes or formula sheets are allowed during the exam."), "none")
        # not about an exam, or no aid named: ignored
        self.assertIsNone(self.kind("“a closed-book” vs. “an open-book” model"))
        self.assertIsNone(self.kind("For the midterm exams, you will be provided a basic scientific calculator."))
        self.assertIsNone(self.kind("Lecture notes are posted after class."))

    def test_scope(self):
        self.assertEqual(aids.scope_of("For the final you may bring two sheets of notes."), "final")
        self.assertEqual(aids.scope_of("On exams you may use one sheet of notes."), "all")
        self.assertEqual(aids.scope_of("Midterms and the final: one sheet of notes."), "all")


class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.c = Path(self.dir.name) / "phys-201"
        (self.c / "text").mkdir(parents=True)
        (self.c / "files").mkdir()

    def tearDown(self):
        self.dir.cleanup()

    def page(self, name, title, body):
        (self.c / "text" / f"page_{name}.md").write_text(f"# {title}\n\n- source: Canvas page {name}\n- updated: 2026-09-23\n\n{body}\n")

    def sheet(self, fid, name, updated, pages=2):
        (self.c / "files" / f"{fid}_{name}.pdf").write_bytes(b"%PDF-1.4")
        (self.c / "text" / f"{fid}_{name}.md").write_text(f"# {name}.pdf\n\n- source: files/{fid}_{name}.pdf\n- updated: {updated}\n- pages: {pages}\n")

    def test_provided_picks_this_exams_sheet(self):
        self.page("5-exams", "5. Exams", "All Exams\n\nA formula sheet (found in Canvas Files) and scratch paper will be provided with the exam.")
        self.sheet(1, "9X_formula_sheet_old", "2026-09-01T00:00:00Z")
        self.sheet(2, "9X_FormulaSheet_Midterm1", "2026-10-16T00:00:00Z")
        self.sheet(3, "9X_Formula_sheet_Midterm_2", "2026-11-07T00:00:00Z")
        found = aids.detect(self.c)
        self.assertEqual({s["exam"] for s in found["sheets"]}, {"", "midterm 1", "midterm 2"})
        p = aids.policy(found, "Midterm 2")
        self.assertEqual((p["mode"], p["sheet"]["id"]), ("provided", "3"))
        self.assertEqual(p["evidence"][0]["source"], "Canvas page “5. Exams”")
        self.assertEqual(aids.policy(found, "Midterm I")["sheet"]["id"], "2")
        self.assertEqual(aids.policy(found, "Final")["sheet"]["id"], "3")  # no final sheet yet: the newest current one

    def test_exam_specific_rule_beats_general_and_closed_book(self):
        self.page("syllabus", "Syllabus", "Exams are closed book.\n\nFor the final exam you may bring one single-sided 8.5x11 sheet of notes.")
        found = aids.detect(self.c)
        self.assertEqual(aids.policy(found, "Midterm 2")["mode"], "none")
        p = aids.policy(found, "Final Exam")
        self.assertEqual((p["mode"], p["own"]["sides"]), ("own", 1))

    def test_unknown_and_files_only(self):
        self.page("intro", "Intro", "Welcome to the course. The midterm is in week 5.")
        self.assertEqual(aids.policy(aids.detect(self.c), "Midterm")["mode"], "unknown")
        self.sheet(4, "Equation_Sheet", "2026-11-01T00:00:00Z", pages=1)
        p = aids.policy(aids.detect(self.c), "Midterm")
        self.assertEqual(p["mode"], "provided")
        self.assertTrue(p["evidence"][0]["inferred"])

    def test_live_announcement_is_read_first(self):
        self.page("syllabus", "Syllabus", "You may bring one sheet of notes to exams.")
        live = [{"kind": "announcement", "title": "Midterm 2 logistics", "ref": "", "date": "2026-11-15T00:00:00Z",
                 "text": aids.html_text("<p>Reminder: for the midterm you may bring <b>two</b> double-sided sheets of notes.</p>")}]
        p = aids.policy(aids.detect(self.c, live), "Midterm 2")
        self.assertEqual((p["own"]["count"], p["own"]["sides"]), (2, 2))
        self.assertEqual(p["evidence"][0]["source"], "Canvas announcement “Midterm 2 logistics”")

    def test_refresh_keeps_live_items_and_stale_tracks_new_text(self):
        self.page("syllabus", "Syllabus", "Exams are closed book.")
        live = [{"kind": "announcement", "title": "A", "ref": "", "date": "2026-11-15", "text": "Formula sheets are provided at the exam."}]
        aids.refresh(self.c, live)
        found = aids.refresh(self.c)  # snapshot-only refresh keeps the last live read
        self.assertEqual(aids.policy(found, "Midterm")["mode"], "provided")
        self.assertFalse(aids.stale(self.c))
        import os, time
        t = time.time() + 5
        self.page("new", "New page", "Nothing here.")
        os.utime(self.c / "text" / "page_new.md", (t, t))
        self.assertTrue(aids.stale(self.c))


class SheetApiTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        for slug, exam, page in [("phys-201", "Midterm 2", "A formula sheet will be provided with the exam."),
                                 ("circ-101", "Midterm II", "Exams are closed book/notes: you may bring one double-sided 8.5x11 hand-written sheet of notes."),
                                 ("writ-1", None, "Bring a draft to every class.")]:
            c = root / "courses" / slug
            (c / "text").mkdir(parents=True)
            (c / "files").mkdir()
            (c / "course.json").write_text('{"id": 1}')
            if exam:
                (c / "roadmap.md").write_text(ROADMAP.format(exam=exam))
            (c / "text" / "page_exams.md").write_text(f"# Exams\n\n- source: Canvas page exams\n\n{page}\n")
        c = root / "courses" / "phys-201"
        (c / "files" / "77_Formula_sheet_Midterm_2.pdf").write_bytes(b"%PDF-1.4")
        (c / "text" / "77_Formula_sheet_Midterm_2.md").write_text("# Formula_sheet_Midterm_2.pdf\n\n- pages: 2\n- updated: 2026-11-07\n")
        self.patches = [patch.object(server, "ROOT", root), patch.object(server, "COURSES", root / "courses"),
                        patch.object(server, "SESSIONS", root / "sessions"), patch.object(server, "_running", {}),
                        patch.object(server, "study_calendar", side_effect=ValueError("no calendar"))]
        (root / "sessions").mkdir()
        for p in self.patches:
            p.start()
        self.root = root

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.dir.cleanup()

    def get(self, path):
        h = handler(path=path)
        h.do_GET()
        return h.responses[0]

    def post(self, path, body):
        h = handler(body, path=path)
        h.do_POST()
        return h.responses[0]

    def test_provided_course(self):
        code, a = self.get("/api/aids/phys-201")
        self.assertEqual((code, a["mode"], a["applies"]), (200, "provided", True))
        self.assertEqual(a["exam"]["name"], "Midterm 2")
        self.assertEqual(a["sheet"]["pages_urls"], ["/page/phys-201/77/1", "/page/phys-201/77/2"])
        self.assertIsNone(a["cheatsheet"])
        self.assertTrue((self.root / "courses" / "phys-201" / "exam_aids.json").exists())

    def test_own_sheet_round_trip(self):
        code, a = self.get("/api/aids/circ-101")
        self.assertEqual((a["mode"], a["own_text"], a["cheatsheet"]), ("own", "one double-sided 8.5×11 handwritten sheet", [""]))
        code, r = self.post("/api/cheatsheet/circ-101", {"sides": ["$\\tau = L/R$", "RLC: $\\alpha = R/2L$"]})
        self.assertEqual((code, r["sides"]), (200, ["$\\tau = L/R$", "RLC: $\\alpha = R/2L$"]))
        text = (self.root / "courses" / "circ-101" / "cheatsheet.md").read_text()
        self.assertIn("<!-- side 2 -->", text)
        self.assertEqual(self.get("/api/aids/circ-101")[1]["cheatsheet"], ["$\\tau = L/R$", "RLC: $\\alpha = R/2L$"])
        self.assertEqual(self.post("/api/cheatsheet/circ-101", {"sides": ["x" * (server.SHEET_MAX + 1)]})[0], 400)
        self.assertEqual(self.post("/api/cheatsheet/circ-101", {"sides": ["a"] * 5})[0], 400)
        self.assertEqual(self.post("/api/cheatsheet/nope", {"sides": ["a"]})[0], 404)

    def test_course_without_exam_hides_the_panel(self):
        code, a = self.get("/api/aids/writ-1")
        self.assertEqual((a["mode"], a["applies"]), ("unknown", False))
        self.assertEqual(self.get("/api/aids/nope")[0], 404)

    def test_recheck_reports_signed_out(self):
        class Done:
            returncode, stderr = 3, ""
        with patch.object(server.subprocess, "run", return_value=Done()) as run:
            code, a = self.post("/api/aids/phys-201/recheck", {})
        self.assertIn("--live", run.call_args[0][0])
        self.assertNotIn("--login", run.call_args[0][0])
        self.assertEqual((code, a["signed_in"], a["mode"]), (200, False, "provided"))
        self.assertIn("signed out", a["message"])

    def test_tutor_note(self):
        self.assertIn("formula sheet is provided at Midterm 2 (files/77_Formula_sheet_Midterm_2.pdf)", server.aids_note("phys-201"))
        note = server.aids_note("circ-101")
        self.assertIn("one double-sided 8.5×11 handwritten sheet to Midterm II", note)
        self.assertIn("courses/circ-101/cheatsheet.md", note)
        self.assertEqual(server.aids_note("writ-1"), "")
        seen = {}

        def engine(s, prompt, images, emit):
            seen["note"] = s.get("calendar_note", "")
            return "ok", None

        server.save_session({"id": "n", "course": "circ-101", "engine": "codex", "messages": []})
        with patch.object(server, "run_codex", engine):
            handler()._chat({"session": "n", "text": "hi"})
        self.assertIn("Exam aids (Canvas)", seen["note"])


if __name__ == "__main__":
    unittest.main()
