"""Lightning round: which concepts it draws on, rejecting malformed questions, grading against the stored answers,
personal bests, misses becoming rematches, the one-line note to the tutor, and the routes. A fake question writer."""
from datetime import date
import json
import random
import threading
import unittest
from unittest.mock import patch

from test_coach import Sandbox, handler, server

ROADMAP = """# PHYS 201 · Modern Physics · catch-up roadmap

## Queue

### L12 · Mon Oct 19 · Wave function
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 12.1 | Probability density | 2–4 | — | mastered |
| 12.2 | Expectation values | 5–7 | 12.1 | shaky |
| 12.3 | Uncertainty | 8–9 | 12.2 | queued |
"""
TODAY = date(2026, 11, 21)


def fake_questions(n=10, concept="12.1"):
    return json.dumps({"questions": [{"concept": concept, "q": f"Question {i}: is $|\\psi|^2$ a density?",
                                      "choices": ["yes", "no", "only if real", "only at t=0"], "answer": 0,
                                      "why": "It integrates to 1."} for i in range(n)]})


class LightningTest(Sandbox):
    def setUp(self):
        super().setUp()
        self.roadmap.write_text(ROADMAP)

    def prepared(self, reply=None):
        with patch.object(server, "lightning_engine", lambda prompt: reply or fake_questions()):
            server.lightning_prepare("phys-201", TODAY)
            server._lightning_jobs["phys-201"].join(5)
        return server.lightning_status("phys-201")

    def test_draws_on_studied_concepts_only(self):
        cs = server.lightning_concepts("phys-201", TODAY, random.Random(1))
        self.assertEqual(len(cs), 10)
        self.assertEqual({c["concept"] for c in cs}, {"12.1", "12.2"})  # never the queued 12.3

    def test_rejects_malformed_questions(self):
        concepts = [{"concept": "12.1"}]
        bad = json.dumps({"questions": [{"q": "x", "choices": ["a", "a", "b", "c"], "answer": 0}] * 10})
        with self.assertRaises(ValueError):
            server.lightning_parse(bad, concepts)
        mixed = json.loads(fake_questions(7))
        mixed["questions"].append({"q": "x", "choices": ["a", "b"], "answer": 0})
        mixed["questions"].append({"q": "x", "choices": ["a", "b", "c", "d"], "answer": 7})
        self.assertEqual(len(server.lightning_parse("Sure! " + json.dumps(mixed), concepts)), 7)

    def test_prepare_then_grade_and_best(self):
        st = self.prepared()
        self.assertTrue(st["ready"])
        rid = st["round"]["id"]
        answers = [{"i": i, "choice": 0 if i < 7 else 2, "ms": 4000} for i in range(10)]
        with patch.object(server, "lightning_engine", lambda prompt: fake_questions()):
            res = server.lightning_result("phys-201", {"id": rid, "answers": answers, "flagged": [9]}, TODAY)
            server._lightning_jobs["phys-201"].join(5)
        self.assertEqual((res["score"], res["total"]), (7, 9))           # the flagged one doesn't count
        self.assertTrue(res["new_best"])
        self.assertEqual(len(res["missed"]), 2)
        rematches = server.load_review("phys-201")["rematches"]
        self.assertEqual(len(rematches), 2)                               # one per missed question
        self.assertIn("A) yes", rematches[0]["question"])
        with self.assertRaises(ValueError):                               # a round is scored once
            server.lightning_result("phys-201", {"id": rid, "answers": answers}, TODAY)
        nxt = server.lightning_status("phys-201")
        self.assertTrue(nxt["ready"])                                      # the next round was made right away
        worse = [{"i": i, "choice": 0 if i < 5 else 1, "ms": 2000} for i in range(10)]
        with patch.object(server, "lightning_prepare", lambda *a: False):
            res2 = server.lightning_result("phys-201", {"id": nxt["round"]["id"], "answers": worse}, TODAY)
        self.assertFalse(res2["new_best"])
        self.assertEqual(res2["best"]["score"], 7)

    def test_timeout_counts_as_missed(self):
        st = self.prepared()
        with patch.object(server, "lightning_prepare", lambda *a: False):
            res = server.lightning_result("phys-201", {"id": st["round"]["id"], "answers": []}, TODAY)
        self.assertEqual(res["score"], 0)
        self.assertEqual(res["ms"], 10 * server.LIGHTNING_SECONDS * 1000)

    def test_engine_failure_is_shown(self):
        def boom(prompt):
            raise RuntimeError("claude not signed in")
        with patch.object(server, "lightning_engine", boom):
            server.lightning_prepare("phys-201", TODAY)
            server._lightning_jobs["phys-201"].join(5)
        st = server.lightning_status("phys-201")
        self.assertFalse(st["ready"])
        self.assertIn("claude not signed in", st["error"])

    def test_note_reaches_tutor_once(self):
        s = {"lightning": {"score": 6, "total": 10, "missed": [{"concept": "12.2", "q": "What is <x>?"}]}}
        note = server.lightning_note(s)
        self.assertIn("6 of 10", note)
        self.assertIn("12.2", note)
        self.assertEqual(server.lightning_note(s), "")

    def test_routes(self):
        st = self.prepared()
        h = handler(path="/api/lightning/phys-201?peek=1")
        h.path = "/api/lightning/phys-201?peek=1"
        h.headers = {}
        h.do_GET()
        code, body = h.responses[-1]
        self.assertEqual(code, 200)
        self.assertTrue(body["ready"])
        server.save_session({"id": "s1", "course": "phys-201", "engine": "codex", "messages": []})
        payload = {"id": st["round"]["id"], "answers": [{"i": 0, "choice": 0, "ms": 3000}], "session": "s1"}
        h = handler(payload)
        h.path = "/api/lightning/phys-201/result"
        h.headers = {"Content-Length": str(len(json.dumps(payload))), "Origin": None}
        with patch.object(server, "lightning_prepare", lambda *a: False), patch.object(server.H, "_origin_ok", lambda self: True):
            h.do_POST()
        code, body = h.responses[-1]
        self.assertEqual(code, 200, body)
        self.assertEqual(server.load_session("s1")["lightning"]["score"], 1)


if __name__ == "__main__":
    unittest.main()
