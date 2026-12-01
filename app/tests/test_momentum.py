"""Momentum: the tutor's hidden check line, the warm-up after time away, the self-adjusting step size, the daily opener
(spaced reviews and rematches) and the "Next time:" teaser. Temporary data and a fake tutor only."""
from datetime import date, timedelta
import json
from pathlib import Path
from unittest.mock import patch
import unittest

from test_coach import Sandbox, handler, server

ROADMAP = """# PHYS 201 · Modern Physics · catch-up roadmap

- Next exam: Midterm 2, Fri Nov 20, covering L14

## Queue

### L12 · Mon Oct 19 · Wave function
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 12.1 | Probability density | 2–4 | — | mastered |
| 12.2 | Expectation values | 5–7 | 12.1 | mastered (placed) |

### L14 · Mon Nov 2 · Wave packets
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 14.1 | Superposition | 2–6 | 12.1 | mastered |
| 14.2 | Wave packets | 11–16 | 14.1 | mastered |
| 14.3 | Group velocity | 17–20 | 14.2 | in progress |
"""
TODAY = date(2026, 11, 18)


class CheckLineTest(unittest.TestCase):
    def test_parse_and_strip(self):
        reply = "Yes: R = 0 there.\n\nNow, what is T?\n<!-- check: right 19.2 -->"
        self.assertEqual(server.parse_check(reply), {"result": "right", "concept": "19.2", "question": None})
        self.assertEqual(server.strip_checks(reply), "Yes: R = 0 there.\n\nNow, what is T?")
        miss = "Not quite.\n<!-- check: wrong 9.4 | For C = 2 µF charged to 5 V, what is v_c(0⁺) after the switch opens? -->"
        got = server.parse_check(miss)
        self.assertEqual(got["result"], "wrong")
        self.assertEqual(got["concept"], "9.4")
        self.assertEqual(got["question"], "For C = 2 µF charged to 5 V, what is v_c(0⁺) after the switch opens?")
        self.assertEqual(server.strip_checks(miss), "Not quite.")

    def test_last_line_wins_and_missing_is_none(self):
        both = "<!-- check: wrong 1.1 | q -->\nthen\n<!-- CHECK: Partial -->"
        self.assertEqual(server.parse_check(both)["result"], "partial")
        self.assertIsNone(server.parse_check(both)["concept"])
        self.assertIsNone(server.parse_check("No score here. <!-- side 1 -->"))
        self.assertEqual(server.strip_checks("keep <!-- side 1 --> this"), "keep <!-- side 1 --> this")

    def test_teaser(self):
        reply = "Recap.\n\nNext question: what is T for E = 0.8 V₀?\n**Next time:** how does it get through a wall it can't climb?"
        self.assertEqual(server.next_question(reply), "what is T for E = 0.8 V₀?")
        self.assertEqual(server.next_time(reply), "how does it get through a wall it can't climb?")
        self.assertIsNone(server.next_time("Next question: only this"))


class StepMoveTest(unittest.TestCase):
    def verdict(self, r):
        return {"result": r, "concept": None, "question": None}

    def test_three_right_moves_up_once_and_stops_at_four(self):
        s = {"step": 3}
        self.assertIsNone(server.momentum_after(s, self.verdict("right")))
        self.assertIsNone(server.momentum_after(s, self.verdict("right")))
        self.assertEqual(server.clean_run(s), 2)
        move = server.momentum_after(s, self.verdict("right"))
        self.assertEqual((move["from"], move["to"]), (3, 4))
        self.assertEqual(s["step"], 4)
        self.assertEqual(server.clean_run(s), 0)
        for _ in range(3):
            self.assertIsNone(server.momentum_after(s, self.verdict("right")))   # never past Big steps by itself
        self.assertEqual(s["step"], 4)

    def test_two_slips_move_down_but_two_partials_do_not(self):
        s = {"step": 3}
        server.momentum_after(s, self.verdict("partial"))
        self.assertIsNone(server.momentum_after(s, self.verdict("partial")))
        move = server.momentum_after(s, self.verdict("wrong"))
        self.assertEqual((move["from"], move["to"]), (3, 2))
        s = {"step": 1}
        server.momentum_after(s, self.verdict("wrong"))
        self.assertIsNone(server.momentum_after(s, self.verdict("wrong")))   # already at Tiny steps

    def test_detours_and_off_switch(self):
        s = {"step": 3}
        for _ in range(3):
            self.assertIsNone(server.momentum_after(s, self.verdict("right"), counted=False))
        self.assertEqual(server.clean_run(s), 0)
        s = {"step": 3, "auto_step": False}
        for _ in range(3):
            self.assertIsNone(server.momentum_after(s, self.verdict("right")))
        self.assertEqual((s["step"], server.clean_run(s)), (3, 3))

    def test_step_note_says_the_app_moved_it_once(self):
        s = {"step": 3, "step_sent": 3}
        for _ in range(3):
            server.momentum_after(s, self.verdict("right"))
        self.assertIn("The app moved it from 3 to 4 after three right answers in a row", server.step_note(s))
        s["momentum"]["moved"]["told"] = True
        self.assertNotIn("The app moved", server.step_note(s))           # said once only
        s["step"] = 3   # he pressed Undo: nothing changed since the last reply
        self.assertNotIn("moved", server.step_note(s))


class WarmupTest(unittest.TestCase):
    def test_break_is_two_steps_and_a_wrong_answer_repeats_one(self):
        s = {"next_question": "Find T for E = 0.5 V₀.", "aside": {"kind": "aside"}}
        server.start_warmup(s, "break", 10)
        self.assertNotIn("aside", s)
        note = server.warmup_note(s)
        self.assertIn("back from a 10-minute break", note)
        self.assertIn("Step 1 of 2", note)
        self.assertIn("Find T for E = 0.5 V₀.", note)
        self.assertIn("only its first move", note)
        self.assertFalse(server.warmup_after(s, None))                       # step 1 asked
        self.assertIn("Warm-up step 2 of 2", server.warmup_note(s))
        self.assertIn("ends the warm-up", server.warmup_note(s))
        self.assertFalse(server.warmup_after(s, {"result": "wrong"}))        # missed the piece: ask another
        self.assertEqual(s["warmup"]["at"], 1)
        self.assertTrue(server.warmup_after(s, {"result": "right"}))
        self.assertNotIn("warmup", s)

    def test_new_day_and_just_one_start_with_recall(self):
        s = {}
        server.start_warmup(s, "new day")
        self.assertIn("first question since yesterday", server.warmup_note(s))
        self.assertIn("already mastered", server.warmup_note(s))
        self.assertIn("Step 1 of 3", server.warmup_note(s))
        server.start_warmup(s, "one")
        self.assertIn("Just one question", server.warmup_note(s))
        server.warmup_after(s, None)
        self.assertIn("Got another minute?", server.warmup_note(s))


class OpenerTest(Sandbox):
    def setUp(self):
        super().setUp()
        self.roadmap.write_text(ROADMAP)
        self.log = {"phys-201": {"12.1": "earlier", "12.2": "earlier", "14.1": "2026-11-16", "14.2": TODAY.isoformat()}}

    def due(self, day=TODAY):
        return [i["concept"] for i in server.due_reviews("phys-201", day, log=self.log)]

    def test_due_reviews_scope_first_and_spacing(self):
        # 14.2 was mastered today (not due until tomorrow); 14.1 is in the exam's scope; 12.x predate the log.
        self.assertEqual(self.due(), ["14.1", "12.1", "12.2"])
        server.record_result("phys-201", {"kind": "review", "concept": "14.1"}, "right", TODAY)
        self.assertEqual(self.due(), ["12.1", "12.2"])
        self.assertNotIn("14.1", self.due(TODAY + timedelta(days=2)))
        self.assertIn("14.1", self.due(TODAY + timedelta(days=3)))           # box 1: three days
        server.record_result("phys-201", {"kind": "review", "concept": "14.1"}, "wrong", TODAY)
        self.assertIn("14.1", self.due(TODAY + timedelta(days=1)))           # a slip starts it over

    def test_rematch_waits_a_day_and_is_won_once(self):
        server.add_rematch("phys-201", {"result": "partial", "concept": "14.3", "question": "q"}, TODAY)
        self.assertEqual(server.load_review("phys-201")["rematches"], [])   # only wrong answers come back
        miss = {"result": "wrong", "concept": "14.3", "question": "What is v_g for ω = ck²?"}
        server.add_rematch("phys-201", miss, TODAY)
        server.add_rematch("phys-201", miss, TODAY)                          # same question again: one rematch
        self.assertEqual(len(server.load_review("phys-201")["rematches"]), 1)
        self.assertEqual(server.due_rematches("phys-201", TODAY), [])
        tomorrow = TODAY + timedelta(days=1)
        due = server.due_rematches("phys-201", tomorrow)
        self.assertEqual(due[0]["question"], "What is v_g for ω = ck²?")
        server.record_result("phys-201", due[0], "right", tomorrow)
        self.assertEqual(server.due_rematches("phys-201", tomorrow + timedelta(days=1)), [])

    def test_opener_walks_items_records_results_and_runs_once_a_day(self):
        tomorrow = TODAY + timedelta(days=1)
        server.add_rematch("phys-201", {"result": "wrong", "concept": "14.3", "question": "What is v_g?"}, TODAY)
        with patch.object(server, "load_mastery_log", return_value=self.log):
            s = {"course": "phys-201"}
            s["next_question"] = "What is v_g for ω = ck²?"
            self.assertTrue(server.start_opener(s, tomorrow, then_warmup=True))
            self.assertEqual(s["opener"]["question"], "What is v_g for ω = ck²?")
            kinds = [i["kind"] for i in s["opener"]["items"]]
            self.assertEqual(kinds, ["review", "review", "review", "rematch"])
            self.assertIn("Item 1 of 4", server.opener_note(s))
            self.assertTrue(server.opener_status("phys-201", tomorrow)["done"])
            self.assertIsNone(server.opener_after(s, None, tomorrow))                       # item 1 asked
            self.assertIn("Grade his answer to item 1", server.opener_note(s))
            for result in ("right", "partial", "wrong"):
                self.assertIsNone(server.opener_after(s, {"result": result}, tomorrow))
            self.assertIn("give his score", server.opener_note(s))
            summary = server.opener_after(s, {"result": "right"}, tomorrow)                 # won the rematch
        self.assertEqual(summary, {"right": 2, "total": 4, "won": ["14.3"]})
        self.assertNotIn("opener", s)
        d = server.load_review("phys-201")
        self.assertEqual(d["opener"], {"date": tomorrow.isoformat(), "total": 4, "score": 2})
        self.assertTrue(d["rematches"][0]["won"])
        self.assertEqual(server.opener_status("phys-201", tomorrow)["score"], 2)


class ChatTurnTest(Sandbox):
    def setUp(self):
        super().setUp()
        self.roadmap.write_text(ROADMAP)
        server.save_session({"id": "m", "course": "phys-201", "engine": "codex", "messages": [], "step": 3,
                             "next_question": "What is v_g for ω = ck²?"})

    def turn(self, text, reply="ok", **body):
        seen = {}

        def engine(s, prompt, images, emit):
            seen["note"] = s.get("calendar_note", "")
            emit({"t": "delta", "text": reply})
            return reply, None

        h = handler()
        with patch.object(server, "run_codex", engine):
            h._chat({"session": "m", "text": text, **body})
        done = json.loads(h.wfile.getvalue().decode().strip().split("data: ")[-1])
        return seen["note"], done, server.load_session("m")

    def test_break_warmup_reaches_the_tutor_and_ends(self):
        note, done, s = self.turn("I'm back from my break.", "First move: which regime?", warmup={"why": "break", "away": 10})
        self.assertIn("Warm-up", note)
        self.assertIn("What is v_g for ω = ck²?", note)
        self.assertEqual(s["warmup"]["at"], 1)
        note, done, s = self.turn("dispersive", "Yes. Now the full one: v_g?\n<!-- check: right 14.3 -->")
        self.assertIn("Warm-up step 2 of 2", note)
        self.assertTrue(done["warmup_done"])
        self.assertNotIn("warmup", s)
        self.assertEqual(s["messages"][-1]["text"], "Yes. Now the full one: v_g?")
        self.assertEqual(s["messages"][-1]["check"], "right")
        self.assertEqual(s["momentum"].get("run", []), [])            # warm-up answers don't count toward a move

    def test_three_clean_answers_move_the_step_and_the_tutor_hears_it(self):
        for i in range(3):
            note, done, s = self.turn(f"answer {i}", f"Right.\n<!-- check: right 14.{i} -->", step=3)
        self.assertEqual(done["moved"]["to"], 4)
        self.assertEqual(s["step"], 4)
        note, done, s = self.turn("next", "ok", step=4)
        self.assertIn("The app moved it from 3 to 4", note)
        note, done, s = self.turn("again", "ok", step=4)
        self.assertNotIn("The app moved it", note)

    def test_wrong_answer_queues_a_rematch_and_auto_step_can_be_off(self):
        note, done, s = self.turn("v_g = ω/k", "Not quite.\n<!-- check: wrong 14.3 | What is v_g for ω = ck²? -->", auto_step=False)
        self.assertFalse(s["auto_step"])
        self.assertEqual(server.load_review("phys-201")["rematches"][0]["concept"], "14.3")
        self.assertNotIn("check:", s["messages"][-1]["text"])

    def test_opener_with_nothing_due_says_so_and_falls_back_to_the_warmup(self):
        with patch.object(server, "opener_items", return_value=[]):
            note, done, s = self.turn("Daily opener first, then pick up where I left off.", "ok",
                                      opener=True, warmup={"why": "new day"})
        self.assertIn("nothing is due for review today", note)
        self.assertIn("first question since yesterday", note)

    def test_opener_hands_over_to_the_warmup_with_the_stopped_question(self):
        item = [{"kind": "review", "concept": "12.1", "title": "Probability density"}]
        with patch.object(server, "opener_items", return_value=item):
            note, done, s = self.turn("Daily opener first, then pick up where I left off.", "Opener: what is ρ?",
                                      opener=True, warmup={"why": "new day"})
        self.assertIn("Item 1 of 1", note)
        self.assertNotIn("Warm-up", note)
        note, done, s = self.turn("|ψ|²", "Right. Opener: 1 of 1.\n\nWarm-up: first move?\n<!-- check: right 12.1 -->")
        self.assertIn("Daily opener, last step", note)
        self.assertIn("Warm-up (after the opener)", note)
        self.assertIn("What is v_g for ω = ck²?", note)
        self.assertEqual(done["opener_done"], {"right": 1, "total": 1, "won": []})
        self.assertEqual((s["warmup"]["why"], s["warmup"]["at"]), ("opener", 1))
        self.assertEqual(server.load_review("phys-201")["reviews"]["12.1"]["box"], 1)

    def test_aside_replaces_a_warmup_and_teaser_is_saved(self):
        self.turn("I'm back.", "ok", warmup={"why": "away", "away": 45})
        note, done, s = self.turn("Let's take an aside", "ok", aside="aside")
        self.assertNotIn("warmup", s)
        self.assertNotIn("Warm-up", note)
        note, done, s = self.turn("Let's stop here.", "Recap.\n\nNext question: Q?\nNext time: why does it spread?")
        self.assertEqual(s["teaser"], "why does it spread?")
        self.assertIn("teaser", next(x for x in server.list_sessions() if x["id"] == "m"))

    def test_end_route_and_calendar_openers(self):
        self.turn("I'm back.", "ok", warmup={"why": "away", "away": 45})
        h = handler(body={}, path="/api/session/m/warmup/end")
        h.do_POST()
        self.assertEqual(h.responses[-1][0], 200)
        self.assertNotIn("warmup", server.load_session("m"))
        with patch.object(server, "load_mastery_log", return_value={"phys-201": {"12.1": "earlier"}}):
            got = server.all_openers(TODAY)["phys-201"]
        self.assertFalse(got["done"])
        self.assertGreater(got["reviews"], 0)


if __name__ == "__main__":
    unittest.main()
