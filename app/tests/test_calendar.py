"""Cross-course study calendar: scheduling, events, freeze and endpoints, using only temporary data."""
from datetime import date
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_server import server, handler

TODAY = date(2026, 11, 15)  # a Sunday


def roadmap(code, exam_line, lectures, header=""):
    out = [f"# {code} · roadmap", "", f"- Next exam: {exam_line}", header, "", "## Queue"]
    for lec, name, rows in lectures:
        out += ["", f"### {lec} · Mon Oct 5 · {name}", "| id | concept | pages | builds on | status |", "|---|---|---|---|---|"]
        out += [f"| {cid} | {title}: detail | 1 | — | {status} |" for cid, title, status in rows]
    return "\n".join(out) + "\n"


def concepts(prefix, n, status="queued"):
    return [(f"{prefix}.{i}", f"Concept {prefix}.{i}", status) for i in range(1, n + 1)]


class CalendarTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.courses = root / "courses"
        self.courses.mkdir()
        self.cfg_path = root / "calendar.json"
        for name, value in {"COURSES": self.courses, "CALENDAR_CFG": self.cfg_path, "CALENDAR_MD": root / "CALENDAR.md",
                            "CAL_FREEZE": root / "freeze.json", "SESSIONS": root}.items():
            p = patch.object(server, name, value)
            p.start()
            self.addCleanup(p.stop)
        # ENG: exam Thu 11/19, 12 concepts left. PHY: exam Fri 11/20, 6 left + 1 shaky.
        self.course("eng", roadmap("CIRC 101", "Midterm II, Thu Nov 19. Covers L9–L10.",
                                   [("L9", "Capacitors", concepts("9", 6)), ("L10", "RC", concepts("10", 6))],
                                   header="- Homework: HW5 due Sun Nov 15, 11:59pm."))
        self.course("phy", roadmap("PHYS 201", "Midterm 2, Fri Nov 20 in lecture, covering **L14**. Wed Nov 18 is the review lecture.",
                                   [("L14", "Schrödinger", concepts("14", 6) + [("14.7", "Phase", "shaky"), ("14.8", "Done", "mastered")])]))
        self.course("writ", "# WRIT 1\n\n- Next deadline: Essay (1,000 words, MLA), Mon Nov 16, 11:59 pm, Canvas. "
                           "Then Multimodal project, Mon Nov 30.\n- Upcoming deadlines:\n"
                           "  - [HW3: CLIP](https://example.edu/a/1): due Wed Nov 18, 11:59 pm PST (deck 1's Nov 13 date is stale).\n")
        self.write_cfg({"weekly_hours": {d: 3 for d in server.WEEKDAYS}, "days": {"2026-11-16": 0}})

    def course(self, slug, text):
        d = self.courses / slug
        d.mkdir()
        (d / "course.json").write_text("{}")
        (d / "roadmap.md").write_text(text)

    def write_cfg(self, cfg):
        self.cfg_path.write_text(json.dumps(cfg))

    def cal(self, today=TODAY, freeze=False):
        return server.study_calendar(today, freeze=freeze)

    def day(self, cal, iso):
        return next(d for d in cal["days"] if d["date"] == iso)

    def post(self, path, body, origin_ok=True):
        h = handler()
        h.path = path
        h._origin_ok = lambda: origin_ok
        h._json_body = lambda: body
        h.do_POST()
        return h.responses[-1]

    def test_zero_hour_day_gets_nothing_and_both_exams_interleave(self):
        cal = self.cal()
        self.assertEqual(self.day(cal, "2026-11-16")["blocks"], [])
        sunday = self.day(cal, "2026-11-15")["blocks"]
        self.assertEqual({b["course"] for b in sunday if b["kind"] == "concepts"}, {"eng", "phy"})
        mins = {c: sum(b["minutes"] for b in sunday if b["course"] == c and b["kind"] == "concepts") for c in ("eng", "phy")}
        self.assertGreater(mins["eng"], mins["phy"])  # sooner exam and more left: more time today
        self.assertLessEqual(sum(b["minutes"] for b in sunday), 180)
        self.assertEqual([b["course"] for b in sunday if b["kind"] == "concepts"][:2], ["eng", "phy"])  # alternates

    def test_review_on_eve_warmup_on_exam_day_and_shaky_first(self):
        cal = self.cal()
        self.assertIn(("review", "eng"), [(b["kind"], b["course"]) for b in self.day(cal, "2026-11-18")["blocks"]])
        thu = self.day(cal, "2026-11-19")["blocks"]
        self.assertIn(("warmup", "eng"), [(b["kind"], b["course"]) for b in thu])
        self.assertIn(("review", "phy"), [(b["kind"], b["course"]) for b in thu])
        self.assertFalse([b for d in cal["days"] if d["date"] >= "2026-11-19" for b in d["blocks"]
                          if b["course"] == "eng" and b["kind"] == "concepts"])  # nothing new on exam day
        first_phy = next(b for d in cal["days"] for b in d["blocks"] if b["course"] == "phy" and b["kind"] == "concepts")
        self.assertEqual(first_phy["ids"][0], "14.7")
        phy = next(e for e in cal["exams"] if e["course"] == "phy")
        self.assertEqual((phy["total"], phy["mastered"], phy["shaky"], phy["remaining_minutes"]), (8, 1, 1, 6 * 20 + 10))
        self.assertTrue(all(e["fits"] for e in cal["exams"]))
        self.assertEqual(cal["warnings"], [])

    def test_overflow_is_named_not_dropped(self):
        self.write_cfg({"weekly_hours": {d: 1 for d in server.WEEKDAYS}, "review_hours": 0, "warmup_hours": 0})
        cal = self.cal()
        eng = next(e for e in cal["exams"] if e["course"] == "eng")
        self.assertFalse(eng["fits"])
        self.assertTrue(eng["overflow"])
        self.assertTrue(any("don't fit before Thu 11/19" in w and "CIRC 101" in w for w in cal["warnings"]))

    def test_tasks_reserve_time_and_done_frees_it(self):
        task = {"course": "eng", "title": "HW5", "due": "2026-11-15", "hours": 2}
        self.write_cfg({"weekly_hours": {d: 3 for d in server.WEEKDAYS}, "tasks": [task]})
        sunday = self.day(self.cal(), "2026-11-15")
        self.assertEqual(sunday["blocks"][0]["kind"], "task")
        self.assertEqual(sunday["blocks"][0]["minutes"], 120)
        hw = [e for e in sunday["events"] if e["kind"] == "deadline"]
        self.assertEqual((hw[0]["title"], hw[0]["time"], hw[0]["task"]["hours"]), ("HW5", "11:59pm", 2))
        self.write_cfg({"weekly_hours": {d: 3 for d in server.WEEKDAYS}, "tasks": [task | {"done": True}]})
        self.assertNotIn("task", [b["kind"] for b in self.day(self.cal(), "2026-11-15")["blocks"]])

    def test_events_from_all_courses(self):
        ev = [(e["date"], e["course"], e["kind"], e["title"], e["time"]) for d in self.cal()["days"] for e in d["events"]]
        self.assertIn(("2026-11-16", "writ", "deadline", "Essay", "11:59 pm"), ev)
        self.assertIn(("2026-11-18", "writ", "deadline", "HW3: CLIP", "11:59 pm"), ev)
        self.assertIn(("2026-11-18", "phy", "class", "review lecture", ""), ev)  # second sentence of an exam bullet
        self.assertIn(("2026-11-19", "eng", "exam", "Midterm II", ""), ev)
        self.assertNotIn("2026-11-30", [e[0] for e in ev])  # beyond the last exam

    def test_today_is_frozen_until_rebalance(self):
        first = self.day(self.cal(freeze=True), "2026-11-15")
        ids = [b["ids"] for b in first["blocks"]]
        md = self.courses / "eng" / "roadmap.md"
        md.write_text(md.read_text().replace("| 9.1 | Concept 9.1: detail | 1 | — | queued |", "| 9.1 | Concept 9.1: detail | 1 | — | mastered |"))
        again = self.day(self.cal(freeze=True), "2026-11-15")
        self.assertEqual([b["ids"] for b in again["blocks"]], ids)
        self.assertEqual(again["blocks"][0]["done_count"], 1)
        self.assertEqual(self.post("/api/calendar/rebalance", {})[0], 200)
        self.assertNotEqual(json.loads(server.CAL_FREEZE.read_text())["date"], "2026-11-15")  # rewritten for the real today
        rebalanced = self.day(self.cal(freeze=True), "2026-11-15")
        self.assertNotIn("9.1", [i for b in rebalanced["blocks"] for i in b["ids"]])
        hours_changed = self.cal(freeze=True)  # editing today's hours also drops the freeze
        self.write_cfg({"weekly_hours": {d: 3 for d in server.WEEKDAYS}, "days": {"2026-11-15": 1}})
        self.assertLessEqual(sum(b["minutes"] for b in self.day(self.cal(freeze=True), "2026-11-15")["blocks"]), 60)
        self.assertTrue(hours_changed)

    def test_hours_endpoint_validates_and_saves(self):
        self.assertEqual(self.post("/api/calendar/hours", {"date": "2026-11-17", "hours": 5}, origin_ok=False)[0], 403)
        for bad in [{"date": "2026-11-17", "hours": 17}, {"date": "2026-11-17", "hours": "5"}, {"date": "tomorrow", "hours": 2},
                    {"date": "2026-11-17", "hours": True}]:
            self.assertEqual(self.post("/api/calendar/hours", bad)[0], 400)
        self.assertEqual(self.post("/api/calendar/hours", {"date": "2026-11-17", "hours": 5.1})[0], 200)
        self.assertEqual(json.loads(self.cfg_path.read_text())["days"]["2026-11-17"], 5.0)
        self.assertEqual(self.post("/api/calendar/hours", {"date": "2026-11-17", "hours": None})[0], 200)
        self.assertNotIn("2026-11-17", json.loads(self.cfg_path.read_text())["days"])
        self.cfg_path.write_text("{broken")
        code, body = self.post("/api/calendar/hours", {"date": "2026-11-17", "hours": 1})
        self.assertEqual(code, 400)
        self.assertIn("calendar.json", body["error"])

    def test_plan_overlay_keeps_exam_plan_shape_and_note_mentions_other_exam(self):
        with patch.object(server, "date", type("D", (date,), {"today": staticmethod(lambda: TODAY)})):
            h = handler()
            h.path = "/api/plan/eng"
            h.do_GET()
            code, plan = h.responses[0]
            cal = server.study_calendar(freeze=False)
        self.assertEqual(code, 200)
        days = plan["exam"]["plan"]["days"]
        self.assertEqual(set(days[0]), {"date", "label", "block", "ids", "note", "practice"})
        self.assertEqual(days[0]["label"], "Sun 11/15")
        self.assertEqual(days[-1]["date"], "2026-11-19")
        self.assertIsNone(plan["exam"]["roadmap_plan"])
        note = server.calendar_note(cal, "eng")
        self.assertIn("PHYS 201 Midterm 2 Fri 11/20", note)
        self.assertIn("Today's CIRC 101 blocks", note)
        md = server.write_calendar_md(cal)
        self.assertIn("### Sun 11/15 (today)", md)


if __name__ == "__main__":
    unittest.main()
