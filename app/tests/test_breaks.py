"""Supervised breaks: the server's call-back timer, the one snooze, and the breaks.jsonl log (temporary data only)."""
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from test_server import server


class BreaksTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.alerts = []
        for name, value in {"SPRINT": Path(self.temp.name) / "sprint", "BREAK_NAG_S": 0.05, "BREAK_NAG_MAX": 3,
                            "_break_alert": lambda t, b: self.alerts.append(t)}.items():
            p = patch.object(server, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(lambda: server.break_event({"event": "stop"}))

    def log(self):
        f = Path(self.temp.name) / "sprint/breaks.jsonl"
        return [json.loads(x) for x in f.read_text().splitlines()] if f.exists() else []

    def test_calls_back_then_nags_then_gives_up(self):
        server.break_event({"event": "start", "minutes": 0.5, "kind": "rest"})
        server._break_arm(0.01, server._brk["id"], 0)  # end the break now instead of in 30 s
        time.sleep(0.4)
        self.assertEqual(self.alerts[0], "Break's over")
        self.assertEqual(len(self.alerts), 3)
        self.assertEqual(self.log()[-1]["event"], "gave_up")
        self.assertIsNone(server._brk["id"])

    def test_back_stops_alerts_and_logs_overrun(self):
        t0 = 1_000_000.0
        server.break_event({"event": "start", "minutes": 7, "kind": "rest"}, now=t0)
        server.break_event({"event": "back"}, now=t0 + 10 * 60)
        rec = self.log()[-1]
        self.assertEqual((rec["event"], rec["kind"], rec["planned"], rec["actual"], rec["over"]), ("back", "rest", 7, 10.0, 3.0))
        self.assertIsNone(server._brk["timer"])
        self.assertEqual(self.alerts, [])

    def test_one_snooze_only_and_counts_as_over(self):
        t0 = 2_000_000.0
        server.break_event({"event": "start", "minutes": 5, "kind": "move"}, now=t0)
        self.assertTrue(server.break_event({"event": "snooze", "minutes": 2}, now=t0 + 300)["ok"])
        self.assertFalse(server.break_event({"event": "snooze", "minutes": 2}, now=t0 + 420)["ok"])
        server.break_event({"event": "back"}, now=t0 + 420)
        rec = self.log()[-1]
        self.assertEqual((rec["planned"], rec["over"], rec["snoozed"]), (5, 2.0, 1))

    def test_bad_kind_and_minutes_are_clamped(self):
        r = server.break_event({"event": "start", "minutes": 999, "kind": "youtube"}, now=3_000_000.0)
        self.assertEqual((server._brk["kind"], server._brk["minutes"]), ("walk", 30.0))
        self.assertEqual(r["ends"], (3_000_000.0 + 1800) * 1000)
        with self.assertRaises(ValueError):
            server.break_event({"event": "nonsense"})


if __name__ == "__main__":
    unittest.main()
