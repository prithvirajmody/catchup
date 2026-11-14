"""Regression checks that run without calling a paid tutor engine."""
import importlib.util
import io
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("catchup_server", Path(__file__).parents[1] / "server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
# Never let tests touch the real study calendar files.
_calendar_tmp = tempfile.TemporaryDirectory()
server.CALENDAR_CFG = Path(_calendar_tmp.name) / "calendar.json"
server.CALENDAR_MD = Path(_calendar_tmp.name) / "CALENDAR.md"
server.CAL_FREEZE = Path(_calendar_tmp.name) / "calendar_today.json"
server.MASTERY_LOG = Path(_calendar_tmp.name) / "mastery_log.json"
server.SHORTCUTS = Path(_calendar_tmp.name) / "shortcuts.json"


def handler():
    h = object.__new__(server.H)
    h.wfile = io.BytesIO()
    h.send_response = lambda *args: None
    h.send_header = lambda *args: None
    h.end_headers = lambda: None
    h.responses = []
    h._send = lambda code, body: h.responses.append((code, body))
    return h


class ChatConcurrencyTest(unittest.TestCase):
    def test_second_turn_is_busy_even_before_engine_process_starts(self):
        entered, release = threading.Event(), threading.Event()

        def engine(session, prompt, images, emit):
            entered.set()
            if not release.wait(3):
                raise RuntimeError("test timed out")
            emit({"t": "delta", "text": "Saved reply"})
            return "Saved reply", None

        with tempfile.TemporaryDirectory() as d, patch.object(server, "SESSIONS", Path(d)), patch.object(server, "_running", {}), patch.object(server, "run_codex", engine):
            server.save_session({"id": "test-session", "course": "circ-101", "engine": "codex", "messages": []})
            first = handler()
            thread = threading.Thread(target=first._chat, args=({"session": "test-session", "text": "First"},))
            thread.start()
            try:
                self.assertTrue(entered.wait(2), "first turn did not reach engine")
                second = handler()
                second._chat({"session": "test-session", "text": "Second"})
                self.assertEqual(second.responses, [(409, {"error": "busy"})])
            finally:
                release.set()
                thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertNotIn("test-session", server._running)
            self.assertEqual([m["text"] for m in server.load_session("test-session")["messages"]], ["First", "Saved reply"])


if __name__ == "__main__":
    unittest.main()
