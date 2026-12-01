"""Step-size slider (tutor note, saved level) and symbol usage (ranks \\shortcut suggestions). No tutor engine calls."""
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("catchup_server_step", Path(__file__).parents[1] / "server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
_tmp = tempfile.TemporaryDirectory()
server.CALENDAR_CFG = Path(_tmp.name) / "calendar.json"
server.CALENDAR_MD = Path(_tmp.name) / "CALENDAR.md"
server.CAL_FREEZE = Path(_tmp.name) / "calendar_today.json"
server.MASTERY_LOG = Path(_tmp.name) / "mastery_log.json"
server.SHORTCUTS = Path(_tmp.name) / "shortcuts.json"


def handler(body=None):
    h = object.__new__(server.H)
    h.wfile = io.BytesIO()
    h.send_response = lambda *args: None
    h.send_header = lambda *args: None
    h.end_headers = lambda: None
    h.responses = []
    h._send = lambda code, b, *a, **k: h.responses.append((code, b))
    raw = json.dumps(body or {}).encode()
    h.rfile = io.BytesIO(raw)
    h.headers = {"Content-Length": str(len(raw)), "Origin": f"http://127.0.0.1:{server.PORT}"}
    return h


class StepNoteTest(unittest.TestCase):
    def test_default_is_the_middle_level(self):
        note = server.step_note({})
        self.assertIn("Step size 3 of 5 (Balanced)", note)
        self.assertNotIn("moved", note)

    def test_every_level_has_a_name_and_instruction(self):
        self.assertEqual(sorted(server.STEP_LEVELS), [1, 2, 3, 4, 5])
        self.assertIn("Tiny steps", server.step_note({"step": 1}))
        self.assertIn("whole concept in one turn", server.step_note({"step": 5}))

    def test_moving_the_slider_is_called_out_once(self):
        self.assertIn("moved it from 3 (Balanced) to 1", server.step_note({"step": 1, "step_sent": 3}))
        self.assertNotIn("moved", server.step_note({"step": 1, "step_sent": 1}))

    def test_invalid_levels_fall_back_to_default(self):
        for bad in (0, 6, "2", True, None, 2.5):
            self.assertIn("Step size 3 of 5", server.step_note({"step": bad}))
            self.assertFalse(server.valid_step(bad))


class StepChatTest(unittest.TestCase):
    def run_turn(self, step, sess=None):
        seen = {}

        def engine(s, prompt, images, emit):
            seen["note"] = s.get("calendar_note", "")
            emit({"t": "delta", "text": "ok"})
            return "ok", None

        with patch.object(server, "run_codex", engine), patch.object(server, "study_calendar", side_effect=ValueError("no calendar")):
            server.save_session(sess or {"id": "step-s", "course": "phys-201", "engine": "codex", "messages": []})
            body = {"session": "step-s", "text": "hi"}
            if step is not None:
                body["step"] = step
            handler()._chat(body)
        return seen["note"], server.load_session("step-s")

    def test_step_from_request_reaches_the_tutor_and_is_saved(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server, "SESSIONS", Path(d)), patch.object(server, "_running", {}):
            note, saved = self.run_turn(2)
            self.assertIn("Step size 2 of 5 (Guided)", note)
            self.assertEqual((saved["step"], saved["step_sent"]), (2, 2))
            note, saved = self.run_turn(5, saved)
            self.assertIn("moved it from 2 (Guided) to 5", note)
            note, saved = self.run_turn(None, saved)   # no step sent: keep the saved level, no "moved"
            self.assertIn("Step size 5 of 5", note)
            self.assertNotIn("moved", note)

    def test_bad_step_is_ignored(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server, "SESSIONS", Path(d)), patch.object(server, "_running", {}):
            note, saved = self.run_turn("9")
            self.assertIn("Step size 3 of 5", note)
            self.assertNotIn("step", saved)


class SymbolUsageTest(unittest.TestCase):
    def write(self, d, sid, course, msgs):
        (Path(d) / f"{sid}.json").write_text(json.dumps({"id": sid, "course": course, "messages": msgs}))

    def test_counts_his_messages_per_course_with_recency(self):
        now = time.time()
        with tempfile.TemporaryDirectory() as d, patch.object(server, "SESSIONS", Path(d)):
            self.write(d, "a", "phys-201", [
                {"role": "user", "text": "Δx doubles, so Δk halves", "ts": now},
                {"role": "tutor", "text": "δ is the phase δ δ δ", "ts": now},                  # tutor text never counts
                {"role": "user", "text": "Calendar block for MT2: work through 14.1 (Δk)", "ts": now},  # generated
                {"role": "user", "text": "ΔΔΔΔΔ", "ts": now - 7 * 86400},                     # a week old, capped at 3
            ])
            self.write(d, "b", "circ-101", [{"role": "user", "text": "4 kΩ and 2 µF", "ts": now}])
            u = server.symbol_usage(["Δ", "δ", "Ω", "kΩ", "µF", "ψ"], now=now)
        self.assertAlmostEqual(u["Δ"]["phys-201"], 2 + 3 * 0.5, places=3)
        self.assertNotIn("δ", u)
        self.assertNotIn("ψ", u)
        self.assertEqual(set(u["Ω"]), {"circ-101"})
        self.assertIn("kΩ", u)
        self.assertIn("µF", u)

    def test_endpoint_validates_body(self):
        h = handler({"symbols": "Δ"})
        h.path = "/api/symbols/usage"
        h.do_POST()
        self.assertEqual(h.responses[0][0], 400)
        with tempfile.TemporaryDirectory() as d, patch.object(server, "SESSIONS", Path(d)):
            h = handler({"symbols": ["Δ", 5, ""]})
            h.path = "/api/symbols/usage"
            h.do_POST()
        self.assertEqual(h.responses[0], (200, {"usage": {}, "half_life_days": 7.0}))


if __name__ == "__main__":
    unittest.main()
