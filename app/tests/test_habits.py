"""Start times, habits/bedtime settings, the 'yesterday' note and the tutor's habit cues (temporary data only)."""
from datetime import date
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from test_server import server, handler

TODAY = date(2026, 11, 16)


class HabitsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        (root / "courses").mkdir()
        (root / "sessions").mkdir()
        self.cfg = root / "calendar.json"
        for name, value in {"COURSES": root / "courses", "SESSIONS": root / "sessions", "CALENDAR_CFG": self.cfg,
                            "CALENDAR_MD": root / "C.md", "CAL_FREEZE": root / "f.json", "MASTERY_LOG": root / "m.json"}.items():
            p = patch.object(server, name, value)
            p.start()
            self.addCleanup(p.stop)
        d = root / "courses" / "eng"
        d.mkdir()
        (d / "course.json").write_text("{}")
        (d / "roadmap.md").write_text("# ENG\n\n- Next exam: Midterm II, Thu Nov 19. Covers L9.\n\n## Queue\n\n### L9 · Thu Oct 22 · Caps\n"
                                      "| id | concept | pages | builds on | status |\n|---|---|---|---|---|\n| 9.1 | C: x | 1 | — | queued |\n")
        self.cfg.write_text(json.dumps({"weekly_hours": {d: 4 for d in server.WEEKDAYS}, "started": "2026-11-14"}))

    def post(self, path, body):
        h = handler()
        h.path = path
        h._origin_ok = lambda: True
        h._json_body = lambda: body
        h.do_POST()
        return h.responses[-1]

    def test_start_times_validate_and_appear_on_days(self):
        for bad in [{"date": "2026-11-17", "time": "9:00"}, {"date": "2026-11-17", "time": "24:00"}, {"date": "x", "time": "09:00"}]:
            self.assertEqual(self.post("/api/calendar/start", bad)[0], 400, bad)
        self.assertEqual(self.post("/api/calendar/start", {"date": "2026-11-17", "time": "09:30"})[0], 200)
        cal = server.study_calendar(TODAY, freeze=False)
        self.assertEqual(next(d for d in cal["days"] if d["date"] == "2026-11-17")["start_time"], "09:30")
        self.post("/api/calendar/start", {"date": "2026-11-17", "time": None})
        self.assertNotIn("2026-11-17", json.loads(self.cfg.read_text()).get("start_times", {}))

    def test_habits_validate_and_save(self):
        for bad in [{"treat": "x" * 81}, {"checklist": ["a"] * 9}, {"checklist": [""]}, {"bedtime": "11pm"}, {"checklist": "phone"}]:
            self.assertEqual(self.post("/api/calendar/habits", bad)[0], 400, bad)
        code, cal = self.post("/api/calendar/habits", {"treat": " cold brew ", "checklist": ["Phone away "], "bedtime": "23:00"})
        self.assertEqual(code, 200)
        self.assertEqual(cal["habits"], {"bedtime": "23:00", "treat": "cold brew", "checklist": ["Phone away"]})

    def test_yesterday_only_after_the_calendar_started_and_when_little_happened(self):
        cal = server.study_calendar(TODAY, freeze=False)
        self.assertEqual(cal["yesterday"]["date"], "2026-11-15")      # 4 h planned, 0 min studied
        self.assertIsNone(server.study_calendar(date(2026, 11, 14), freeze=False)["yesterday"])   # before "started"
        t = time.mktime((2026, 11, 15, 10, 0, 0, 0, 0, -1))
        (server.SESSIONS / "s.json").write_text(json.dumps({"messages": [{"role": "user", "ts": t + 300 * i} for i in range(6)]}))
        self.assertIsNone(server.study_calendar(TODAY, freeze=False)["yesterday"])  # 25 active minutes

    def test_habit_cues_for_the_tutor(self):
        cal = server.study_calendar(TODAY, freeze=False)
        at = lambda h, m: time.struct_time((2026, 11, 16, h, m, 0, 0, 320, -1))
        self.assertEqual(server.habits_note(cal, at(14, 0)), "")
        self.assertIn("bedtime", server.habits_note(cal, at(22, 45)))
        self.assertIn("past", server.habits_note(cal, at(0, 30)))
        self.assertEqual(server.habits_note(cal, at(10, 0)), "")   # 13.5 h before bedtime is not "past" it
        self.assertIn("past", server.habits_note(cal, at(5, 0)))
        cal["ledger"]["today"]["minutes"] = 200
        self.assertIn("retrieval", server.habits_note(cal, at(14, 0)))
        eve = server.study_calendar(date(2026, 11, 18), freeze=False)
        self.assertIn("exam tomorrow", server.habits_note(eve, at(14, 0)))


if __name__ == "__main__":
    unittest.main()
