"""Boss problems: unlocking when a lecture is fully mastered, starting one through a chat turn, the tutor note,
"Boss beaten." / "Boss retreat." closing it, the star on the plan, and the unlock reported in the turn's done event.
A fake engine; temporary data only."""
import json
import unittest
from unittest.mock import patch

from test_coach import Sandbox, handler, server

ROADMAP = """# PHYS 201 · Modern Physics · catch-up roadmap

## Queue

### L12 · Mon Oct 19 · Wave function
Practice: HW 16, MT1 Q4
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 12.1 | Probability density | 2–4 | — | mastered |
| 12.2 | Expectation values | 5–7 | 12.1 | {s122} |

### L14 · Mon Nov 2 · Wave packets
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 14.1 | Superposition | 2–6 | 12.1 | mastered |
"""


class BossTest(Sandbox):
    def setUp(self):
        super().setUp()
        self.set_status("mastered")
        server.save_session({"id": "b", "course": "phys-201", "engine": "codex", "messages": [], "step": 3})

    def set_status(self, s):
        self.roadmap.write_text(ROADMAP.format(s122=s))

    def turn(self, text, reply="ok", before=None, **body):
        seen = {}

        def engine(s, prompt, images, emit):
            seen["note"] = s.get("calendar_note", "")
            if before:
                before()
            emit({"t": "delta", "text": reply})
            return reply, None

        h = handler()
        with patch.object(server, "run_codex", engine):
            h._chat({"session": "b", "text": text, **body})
        done = json.loads(h.wfile.getvalue().decode().strip().split("data: ")[-1])
        return seen, done, server.load_session("b")

    def test_unlocks_only_fully_mastered_lectures_with_two_concepts(self):
        self.assertEqual(set(server.boss_open("phys-201")), {"L12"})      # L14 has one concept: no boss
        self.set_status("shaky")
        self.assertEqual(server.boss_open("phys-201"), {})

    def test_unlock_is_reported_when_the_turn_masters_the_last_concept(self):
        self.set_status("in progress")
        _, done, _ = self.turn("my answer", before=lambda: self.set_status("mastered"))
        self.assertEqual(done["boss_unlocked"], [{"key": "L12", "title": "L12 · Mon Oct 19 · Wave function"}])
        _, done, _ = self.turn("next")
        self.assertEqual(done["boss_unlocked"], [])                        # only once

    def test_start_note_and_beaten(self):
        seen, done, s = self.turn("Boss problem: L12", boss="L12")
        self.assertIn("Boss problem in progress", seen["note"])
        self.assertIn("Practice line", seen["note"])
        self.assertEqual(s["boss"]["key"], "L12")
        self.assertEqual(server.load_bosses("phys-201")["L12"]["tries"], 1)
        seen, done, s = self.turn("part (c): 3L/4", reply="All three parts right.\n\nBoss beaten. You checked the limit first.")
        self.assertEqual(done["boss"], {"key": "L12", "title": "L12 · Mon Oct 19 · Wave function", "beaten": True})
        self.assertNotIn("boss", s)
        self.assertTrue(server.load_bosses("phys-201")["L12"]["beaten"])
        plan = server.boss_annotate("phys-201", server.study_plan("phys-201"))
        self.assertEqual(plan["lectures"][0]["boss"]["state"], "beaten")
        self.assertIsNone(plan["lectures"][1]["boss"])

    def test_retreat_keeps_it_open_and_counts_tries(self):
        self.turn("Boss problem: L12", boss="L12")
        _, done, s = self.turn("I'll stop", reply="Boss retreat. It'll be here next time.")
        self.assertFalse(done["boss"]["beaten"])
        self.assertNotIn("boss", s)
        self.turn("again", boss="L12")
        self.assertEqual(server.load_bosses("phys-201")["L12"]["tries"], 2)
        plan = server.boss_annotate("phys-201", server.study_plan("phys-201"))
        self.assertEqual((plan["lectures"][0]["boss"]["state"], plan["lectures"][0]["boss"]["tries"]), ("open", 2))

    def test_locked_boss_is_refused(self):
        self.set_status("shaky")
        _, done, s = self.turn("Boss problem: L12", boss="L12")
        self.assertEqual(done["boss_missing"], "L12")
        self.assertNotIn("boss", s)

    def test_boss_turns_dont_move_step_size(self):
        self.turn("Boss problem: L12", boss="L12")
        for _ in range(3):
            _, done, s = self.turn("answer", reply="Right.\n<!-- check: right 12.1 -->")
        self.assertEqual(s["step"], 3)


if __name__ == "__main__":
    unittest.main()
