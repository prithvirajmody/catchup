"""Shortcuts API, mastery log, study ledger, pace, struggle signal and cliffhanger parsing (temporary data only)."""
from datetime import date, datetime, timedelta
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_server import server, handler

TODAY = date(2026, 11, 16)


def ts(day, hh, mm):
    return datetime(day.year, day.month, day.day, hh, mm).timestamp()


class MotivationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.sessions = root / "sessions"
        self.sessions.mkdir()
        for name, value in {"SESSIONS": self.sessions, "MASTERY_LOG": root / "log.json", "SHORTCUTS": root / "shortcuts.json"}.items():
            p = patch.object(server, name, value)
            p.start()
            self.addCleanup(p.stop)

    def post(self, path, body, origin_ok=True):
        h = handler()
        h.path = path
        h._origin_ok = lambda: origin_ok
        h._json_body = lambda: body
        h.do_POST()
        return h.responses[-1]

    def test_shortcuts_validate_persist_and_delete(self):
        self.assertEqual(self.post("/api/shortcuts", {"name": "Vth", "text": "V_th"}, origin_ok=False)[0], 403)
        for bad in [{"name": "1x", "text": "a"}, {"name": "a b", "text": "a"}, {"name": "x" * 33, "text": "a"},
                    {"name": "ok", "text": ""}, {"name": "ok", "text": "y" * 65}, {"name": "ok", "text": 5}, {"text": "a"}]:
            self.assertEqual(self.post("/api/shortcuts", bad)[0], 400, bad)
        code, body = self.post("/api/shortcuts", {"name": "Vth", "text": " V_th "})
        self.assertEqual((code, body), (200, {"Vth": "V_th"}))
        self.post("/api/shortcuts", {"name": "infinity", "text": "∞"})
        h = handler()
        h.path = "/api/shortcuts"
        h.do_GET()
        self.assertEqual(h.responses[0][1], {"infinity": "∞", "Vth": "V_th"})
        self.assertEqual(self.post("/api/shortcuts", {"name": "Vth", "text": None})[1], {"infinity": "∞"})
        server.SHORTCUTS.write_text('{"bad name": "x", "ok": 3, "fine": "ψ"}')
        self.assertEqual(server.load_shortcuts(), {"fine": "ψ"})

    def test_mastery_log_seeds_earlier_then_dates_new_masteries(self):
        st = {"phy": {"10.1": "mastered", "10.2": "queued"}}
        log = server.update_mastery_log(TODAY, st)
        self.assertEqual(log, {"phy": {"10.1": "earlier"}})
        log = server.update_mastery_log(TODAY, {"phy": {"10.1": "mastered", "10.2": "mastered (placed)"},
                                                "eng": {"9.1": "mastered"}})
        self.assertEqual(log["phy"]["10.2"], TODAY.isoformat())
        self.assertEqual(log["eng"]["9.1"], "earlier")  # a course new to the log is seeded, not credited
        log = server.update_mastery_log(TODAY + timedelta(days=1), {"phy": {"10.1": "shaky", "10.2": "mastered"}})
        self.assertEqual(log["phy"]["10.2"], TODAY.isoformat())  # first date stays

    def test_ledger_minutes_caps_gaps_and_streak(self):
        y = TODAY - timedelta(days=1)
        msgs = [ts(y, 10, 0), ts(y, 10, 5), ts(y, 10, 30), ts(y, 12, 0),            # 5 + 10 (25-min gap) + 0 (90-min)
                ts(TODAY, 9, 0), ts(TODAY, 9, 8), ts(TODAY, 9, 16)]                    # 16
        (self.sessions / "a.json").write_text(json.dumps({"messages": [{"role": "user", "ts": t} for t in msgs]}))
        log = {"phy": {"10.1": "earlier", "10.2": (TODAY - timedelta(days=2)).isoformat()}}
        led = server.study_ledger(TODAY, log)
        self.assertEqual(led["today"]["minutes"], 16)
        self.assertEqual(led["days"][-2]["minutes"], 15)
        self.assertEqual(led["days"][-3]["mastered"], 1)
        self.assertFalse(led["streak_today"])          # 16 min and nothing mastered yet today
        self.assertEqual(led["streak"], 1)              # yesterday (15 min, nothing mastered) used the week's skip
        self.assertEqual(led["skipped"], [(TODAY - timedelta(days=1)).isoformat()])
        log["phy"]["10.3"] = y.isoformat()
        self.assertEqual(server.study_ledger(TODAY, log)["streak"], 2)
        log["phy"]["10.4"] = TODAY.isoformat()
        led = server.study_ledger(TODAY, log)
        self.assertEqual((led["streak"], led["streak_today"], len(led["today"]["mastered"])), (3, True, 1))

    def test_streak_forgives_rest_days_and_one_skip_a_week(self):
        # TODAY is Mon Nov 16. Mastery marks a day as active. Planned: Sat Nov 14 off (0 h).
        cfg = {"days": {"2026-11-14": 0}, "weekly_hours": {d: 4 for d in server.WEEKDAYS}}
        day = lambda n: (TODAY - timedelta(days=n)).isoformat()
        log = {"c": {f"x{n}": day(n) for n in (0, 1, 3, 4, 5, 6, 7, 8, 9)}}   # Nov 13 (n=3) active, Nov 14 (n=2) rest
        led = server.study_ledger(TODAY, log, cfg=cfg)
        self.assertEqual(led["streak"], 9)                                    # bridged the planned rest day
        self.assertEqual(led["rest_days"], ["2026-11-14"])
        self.assertEqual(led["skipped"], [])
        del log["c"]["x5"]                                                    # miss Wed Nov 11: this week's skip
        led = server.study_ledger(TODAY, log, cfg=cfg)
        self.assertEqual((led["streak"], led["skipped"]), (8, ["2026-11-11"]))
        self.assertFalse(led["skip_used"])                                    # that was last week; this week's is free
        del log["c"]["x6"]                                                    # a second miss in the same week breaks it
        self.assertEqual(server.study_ledger(TODAY, log, cfg=cfg)["streak"], 4)
        del log["c"]["x1"]                                                    # miss Sun Nov 15: uses the Nov 9-15 skip
        led = server.study_ledger(TODAY, log, cfg=cfg)
        self.assertEqual(led["skipped"][:1], ["2026-11-15"])
        self.assertEqual(led["streak"], 3)                                    # today, Fri 13, Thu 12; Wed 11 needs a 2nd skip
        none = server.study_ledger(TODAY, {}, cfg=cfg)
        self.assertEqual((none["streak"], none["skipped"]), (0, []))         # skips never stand in for study
        self.assertEqual(server.study_ledger(TODAY, log)["streak"], 1)       # no calendar: no rest days, the weekly skip still applies
        rest_cfg = {"days": {TODAY.isoformat(): 0}, "weekly_hours": {d: 4 for d in server.WEEKDAYS}}
        self.assertTrue(server.study_ledger(TODAY, {"c": {"y": day(1)}}, cfg=rest_cfg)["rest_today"])

    def test_pace_projects_finish_from_recent_active_days(self):
        concepts = {f"9.{i}": {} for i in range(1, 11)}
        exam = {"course": "eng", "concepts": concepts, "todo": [{}] * 6, "when": TODAY + timedelta(days=3)}
        hours = {TODAY + timedelta(days=i): 8 for i in range(4)}
        log = {"eng": {"9.1": (TODAY - timedelta(days=1)).isoformat(), "9.2": (TODAY - timedelta(days=1)).isoformat(),
                       "9.3": "earlier", "9.4": TODAY.isoformat()}}
        ledger = server.study_ledger(TODAY, log)
        pace = server.exam_pace(exam, TODAY, log, ledger, hours)
        self.assertEqual((pace["rate"], pace["needed"]), (1.5, 2.0))   # 3 over 2 active days; 6 left over 3 days
        self.assertFalse(pace["on_track"])
        log["eng"].update({"9.5": TODAY.isoformat(), "9.6": TODAY.isoformat(), "9.7": TODAY.isoformat()})
        pace = server.exam_pace(exam, TODAY, log, server.study_ledger(TODAY, log), hours)
        self.assertEqual(pace["rate"], 3.0)
        self.assertTrue(pace["on_track"])
        self.assertEqual(pace["finish"], (TODAY + timedelta(days=1)).isoformat())
        self.assertIsNone(server.exam_pace(exam, TODAY, {}, server.study_ledger(TODAY, {}), hours)["rate"])
        seeded = {"eng": {"9.3": "earlier"}}  # studied today, but the log only knows pre-log masteries
        (self.sessions / "s.json").write_text(json.dumps({"messages": [{"role": "user", "ts": ts(TODAY, 9, m)} for m in range(0, 40, 5)]}))
        self.assertIsNone(server.exam_pace(exam, TODAY, seeded, server.study_ledger(TODAY, seeded), hours)["rate"])

    def test_struggle_signal_threshold_and_honesty(self):
        msg = lambda t: {"role": "user", "text": t}
        calm = {"messages": [msg("E = hf so 3.1 eV"), msg("Give me a hint for the current question without doing the step for me."),
                             msg("ok so k = sqrt(2mE)/hbar")]}
        self.assertEqual(server.struggle_note(calm), "")
        stuck = {"messages": calm["messages"] + [msg("i dont get why the area is infinite"),
                                                 msg("Break the current question into a smaller step. Ask me just that one step."),
                                                 msg("still confused")]}
        note = server.struggle_note(stuck)
        self.assertIn("4 of his last 6", note)
        self.assertIn("never call a wrong or partial answer right", note)
        old = {"messages": [msg("idk")] * 3 + [msg("fine")] * 6}
        self.assertEqual(server.struggle_note(old), "")  # outside the window

    def test_next_question_parsing(self):
        self.assertEqual(server.next_question("Nailed: 9.1\n\n**Next question:** What is v_c(0⁺) if v_c(0⁻) = 5 V?"),
                         "What is v_c(0⁺) if v_c(0⁻) = 5 V?")
        self.assertEqual(server.next_question("- Next question: first\n- next question: second"), "second")
        self.assertIsNone(server.next_question("What is the next question you'd ask?"))
        self.assertIsNone(server.next_question(""))


if __name__ == "__main__":
    unittest.main()
