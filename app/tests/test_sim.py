"""Simulation room, server side: the mini chat (answer plus an optional new spec, engine locked), the trail of what he
watched and asked, and the one-time note to the main tutor. A fake helper; temporary data only."""
import json
import unittest
from unittest.mock import patch

from test_coach import Sandbox, server

SPEC = {"engine": "quantum", "scene": "barrier", "V0": 5, "L": 0.5, "E": 3}


class SimTest(Sandbox):
    def setUp(self):
        super().setUp()
        server.save_session({"id": "s", "course": "phys-201", "engine": "codex", "messages": []})

    def ask(self, reply, q="make the barrier twice as wide"):
        seen = {}

        def fake(prompt):
            seen["prompt"] = prompt
            return reply
        with patch.object(server, "sim_engine_call", fake):
            out = server.sim_chat({"session": "s", "course": "phys-201", "title": "Quantum: barrier", "spec": SPEC,
                                   "question": q, "schema": {"params": {"L": {"min": 0.1, "max": 5}}, "scenes": ["barrier"]},
                                   "readouts": [{"label": "T", "value": "0.12"}], "caption": "E < V0"})
        return out, seen["prompt"]

    def test_change_returns_spec_with_engine_locked(self):
        out, prompt = self.ask('Sure. {"answer": "Twice as wide: T drops a lot.", "spec": {"engine": "circuits", "scene": "barrier", "V0": 5, "L": 1.0, "E": 3}}')
        self.assertEqual(out["spec"]["L"], 1.0)
        self.assertEqual(out["spec"]["engine"], "quantum")      # can't swap engines from the mini chat
        self.assertIn("PHYS 201", prompt)
        self.assertIn('"max": 5', prompt)
        self.assertIn("T: 0.12", prompt)

    def test_plain_answer_and_tutor_note(self):
        out, _ = self.ask("Not JSON at all, just words.", q="why does half bounce back?")
        self.assertIsNone(out["spec"])
        self.assertEqual(out["answer"], "Not JSON at all, just words.")
        s = server.load_session("s")
        note = server.sim_note(s)
        self.assertIn("why does half bounce back?", note)
        self.assertEqual(server.sim_note(s), "")                # told once

    def test_seen_trail_merges_repeat_opens_and_caps(self):
        for i in range(3):
            server.sim_remember("s", "Quantum: box", {"engine": "quantum", "scene": "box", "L": 1 + i})
        trail = server.load_session("s")["sim_seen"]
        self.assertEqual(len(trail), 1)
        self.assertEqual(trail[0]["spec"]["L"], 3)
        for i in range(10):
            server.sim_remember("s", f"t{i}", SPEC, q=f"q{i}", a="a")
        self.assertEqual(len(server.load_session("s")["sim_seen"]), server.SIM_SEEN_KEEP)
        self.assertIn("watched", server.sim_note({"sim_seen": [{"title": "Quantum: box", "spec": {"L": 1}}]}))

    def test_empty_question_refused(self):
        with self.assertRaises(ValueError):
            server.sim_chat({"spec": SPEC, "question": "  "})


if __name__ == "__main__":
    unittest.main()
