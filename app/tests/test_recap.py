"""Weekly recap: which week it covers on each weekday, hours and concepts mastered in that week only, exam readiness at
the start vs the end, the hardest rematch won and the best Lightning round. Temporary data only."""
from datetime import date, datetime
import json
import unittest
from unittest.mock import patch

from test_coach import Sandbox, server

SUN = date(2026, 11, 22)


class RecapTest(Sandbox):
    def setUp(self):
        super().setUp()
        p = patch.object(server, "MASTERY_LOG", self.root / "log.json")
        p.start()
        self.addCleanup(p.stop)
        c = self.root / "courses" / "phys-201"
        (c / "review.json").write_text(json.dumps({"reviews": {}, "rematches": [
            {"id": "a", "concept": "12.1", "question": "Normalise psi = Ax on [0, L].", "missed": "2026-11-17", "tries": 3, "won": "2026-11-20"},
            {"id": "b", "concept": "12.2", "question": "Easy one.", "missed": "2026-11-18", "tries": 1, "won": "2026-11-21"},
            {"id": "c", "concept": "12.3", "question": "Last week's.", "missed": "2026-11-09", "tries": 5, "won": "2026-11-12"}]}))
        (c / "lightning.json").write_text(json.dumps({"rounds": [
            {"date": "2026-11-19", "score": 6, "total": 10, "ms": 90000}, {"date": "2026-11-21", "score": 8, "total": 10, "ms": 120000},
            {"date": "2026-11-12", "score": 10, "total": 10, "ms": 60000}], "next": None}))
        msgs = [{"role": "user", "ts": datetime(2026, 11, 18, 10, m).timestamp()} for m in range(0, 50, 5)]
        (self.root / "sessions" / "s.json").write_text(json.dumps({"messages": msgs}))
        self.log = {"phys-201": {"12.1": "earlier", "12.2": "2026-11-12", "12.3": "2026-11-18", "12.4": "2026-11-21"}}
        concepts = {cid: {"id": cid, "status": "mastered"} for cid in ("12.1", "12.2", "12.3", "12.4")}
        concepts["12.5"] = {"id": "12.5", "status": "queued"}
        self.exams = [{"course": "phys-201", "course_title": "PHYS 201", "name": "Final", "date": "2026-12-09",
                       "when": date(2026, 12, 9), "concepts": concepts}]
        self.statuses = {"phys-201": {cid: c["status"] for cid, c in concepts.items()}}

    def test_sunday_covers_this_week(self):
        r = server.weekly_recap(SUN, self.exams, self.log, self.statuses)
        self.assertEqual((r["start"], r["end"], r["show"], r["final"]), ("2026-11-16", "2026-11-22", True, True))
        self.assertEqual(r["minutes"], 45)
        self.assertEqual(sorted(r["mastered"]["phys-201"]), ["12.3", "12.4"])   # not 12.2 (last week) or "earlier"
        e = r["exams"][0]
        self.assertEqual((e["start"], e["end"], e["total"]), (2, 4, 5))
        self.assertEqual(r["rematch"]["concept"], "12.1")                         # 3 tries beats 1; last week's excluded
        self.assertEqual(r["lightning"]["score"], 8)                              # this week's best, not last week's 10

    def test_monday_shows_last_week_other_days_so_far(self):
        mon = server.weekly_recap(date(2026, 11, 23), self.exams, self.log, self.statuses)
        self.assertEqual((mon["start"], mon["end"], mon["show"]), ("2026-11-16", "2026-11-22", True))
        wed = server.weekly_recap(date(2026, 11, 18), self.exams, self.log, self.statuses)
        self.assertEqual((wed["start"], wed["end"], wed["show"], wed["final"]), ("2026-11-16", "2026-11-18", False, False))
        self.assertEqual(wed["mastered"]["phys-201"], ["12.3"])


if __name__ == "__main__":
    unittest.main()
