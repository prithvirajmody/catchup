"""Curriculum preparation: all files temporary, model and resource I/O synthetic."""
import json
import subprocess
from pathlib import Path
import socket
import tempfile
import time
import unittest
from unittest.mock import patch

from learning_fixture import Model, SOURCE, fetch, plan
from test_coach import handler, server

learning = server.learning


class LearningTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.model = Model()
        self.service = learning.LearningPlans(self.root, self.model, fetch)

    def tearDown(self):
        self.tmp.cleanup()

    def wait(self, d):
        for _ in range(500):
            d = self.service.get(d["id"])
            if d["status"] != "working":
                return d
            time.sleep(0.01)
        self.fail("Synthetic preparation did not finish")

    def ready(self):
        d = self.wait(self.service.create({"topic": "I want to learn signal processing", "engine": "codex"}))
        self.assertEqual(d["status"], "scope", d.get("error"))
        d = self.wait(self.service.act(d["id"], "scope", {"revision": d["revision"], "choice": 0, "budget_minutes": 120}))
        self.assertEqual(d["status"], "diagnostic", d.get("error"))
        d = self.wait(self.service.act(d["id"], "answers", {"revision": d["revision"], "answers": ["A measurement at a time", "I don't know"]}))
        return d

    def test_vague_request_to_prepared_course_and_existing_study_plan(self):
        d = self.ready()
        self.assertEqual(d["status"], "ready", d.get("error"))
        self.assertNotIn("source_texts", d)
        self.assertFalse((self.root / "courses").exists())
        d = self.service.act(d["id"], "accept", {"revision": d["revision"]})
        course = self.root / "courses" / d["course"]
        self.assertEqual(json.loads((course / "course.json").read_text())["kind"], "self-directed")
        self.assertNotIn("id", json.loads((course / "course.json").read_text()))
        self.assertIn("I don't know", (course / "diagnostic.md").read_text())
        self.assertIn("0.05 seconds", (course / "lessons/1.md").read_text())
        self.assertIn(SOURCE, (course / "sources/s1.md").read_text())
        with patch.object(server, "COURSES", course.parent):
            roadmap = server.study_plan(d["course"])
            self.assertEqual(len(roadmap["lectures"]), 4)
            concepts = [c for l in roadmap["lectures"] for c in l["concepts"]]
            self.assertEqual([c["id"] for c in concepts], ["1.1", "2.1", "3.1", "4.1"])
            self.assertTrue(all(c["status"] == "queued" for c in concepts))
            self.assertEqual(len(server.course_materials(d["course"])), 2)
            self.assertIn("self-directed", server.surface_note({"course": d["course"]}).lower())
        self.assertEqual([c[2] for c in self.model.calls], [False, False, True, False, False])

    def test_revision_preserves_answers_and_rebuilds_resources(self):
        d = self.ready()
        revised = self.wait(self.service.act(d["id"], "revise", {"revision": d["revision"], "feedback": "Use a smaller practical example", "budget_minutes": 100}))
        self.assertEqual(revised["status"], "ready", revised.get("error"))
        self.assertEqual(revised["answers"], d["answers"])
        self.assertEqual(revised["budget_minutes"], 100)
        self.assertIn("Use a smaller practical example", self.model.calls[-1][0])
        with self.assertRaises(learning.Conflict):
            self.service.act(d["id"], "accept", {"revision": d["revision"]})

    def test_provider_failure_is_saved_and_retryable_after_restart(self):
        self.model.fail = True
        d = self.wait(self.service.create({"topic": "Sampling"}))
        self.assertEqual(d["status"], "failed")
        self.assertIn("Synthetic provider limit", d["error"])
        self.model.fail = False
        self.service = learning.LearningPlans(self.root, self.model, fetch)
        d = self.wait(self.service.act(d["id"], "retry", {"revision": d["revision"], "engine": "codex"}))
        self.assertEqual(d["status"], "scope")
        self.assertEqual(d["engine"], "codex")

    def test_interrupted_job_is_recoverable_and_cannot_publish(self):
        d = self.ready()
        raw = self.service.get(d["id"], private=True)
        raw.update(status="working", phase="plan")
        self.service._save(raw)
        self.service = learning.LearningPlans(self.root, self.model, fetch)
        d = self.service.get(d["id"])
        self.assertEqual(d["status"], "failed")
        with self.assertRaises(learning.Conflict):
            self.service.act(d["id"], "accept", {"revision": d["revision"]})

    def test_failed_resources_are_researched_again_and_never_marked_ready(self):
        def unavailable(url):
            raise ValueError("Unreadable resource")
        self.service.fetch = unavailable
        d = self.ready()
        self.assertEqual(d["status"], "failed")
        self.assertIn("No readable resources", d["error"])
        self.assertEqual(sum(research for _, _, research in self.model.calls), 2)

    def test_reviewer_can_block_course_creation(self):
        self.model.review_ok = False
        d = self.ready()
        self.assertEqual(d["status"], "failed")
        self.assertIn("not supported", d["error"])

    def test_retry_reuses_prepared_materials_and_repairs_only_the_saved_draft(self):
        self.model.review_ok = False
        d = self.ready()
        count = len(self.model.calls)
        self.assertEqual(d["status"], "failed")
        self.model.review_ok = True
        d = self.wait(self.service.act(d["id"], "retry", {"revision": d["revision"]}))
        self.assertEqual(d["status"], "ready", d.get("error"))
        self.assertEqual(len(self.model.calls) - count, 2)  # cached review → targeted correction → review; no research
        raw = self.service.get(d["id"], private=True)
        raw.update(status="failed", candidate_review={"approved": True, "issues": [], "checks": []})
        self.service._save(raw)
        count = len(self.model.calls)
        d = self.wait(self.service.act(d["id"], "retry", {"revision": d["revision"]}))
        self.assertEqual(d["status"], "ready", d.get("error"))
        self.assertEqual(len(self.model.calls) - count, 1)  # an incomplete positive review must be retried

    def test_review_corrections_preserve_scope_and_only_replace_existing_text(self):
        p = plan()
        learning.LearningPlans.apply_corrections(p, {"changes": [{"path": "/delayed_check/task", "value": "Use a fresh folder."}]})
        self.assertEqual(p["delayed_check"]["task"], "Use a fresh folder.")
        for path in ("/finish", "/lessons/0/minutes", "/../../private"):
            with self.assertRaises(ValueError):
                learning.LearningPlans.apply_corrections(p, {"changes": [{"path": path, "value": "changed"}]})

    def test_accept_survives_lost_receipt_without_duplicate_or_overwritten_course(self):
        d = self.ready()
        raw = self.service.get(d["id"], private=True)
        accepted = self.service.act(d["id"], "accept", {"revision": d["revision"]})
        course = self.root / "courses" / accepted["course"]
        (course / "progress.md").write_text("Learner's actual progress")
        self.service._save(raw)  # simulate a crash after folder rename but before the receipt was saved
        again = self.service.act(d["id"], "accept", {"revision": d["revision"]})
        self.assertEqual(again["course"], accepted["course"])
        self.assertEqual((course / "progress.md").read_text(), "Learner's actual progress")
        self.assertEqual(len(list((self.root / "courses").iterdir())), 1)

    def test_local_resources_are_offered_without_arbitrary_file_access(self):
        path = self.root / "courses" / "example" / "text" / "sampling-notes.md"
        path.parent.mkdir(parents=True)
        path.write_text(SOURCE)
        found = self.service.local_resources("I want to learn sampling")
        self.assertEqual(found[0]["path"], "courses/example/text/sampling-notes.md")
        secret = self.root / "private.md"
        secret.write_text("PRIVATE")
        (path.parent / "sampling-secret.md").symlink_to(secret)
        self.assertEqual(len(self.service.local_resources("sampling")), 1)

    def test_invalid_inputs_and_state_changes_are_refused(self):
        for body in ({"topic": ""}, {"topic": "x", "engine": "anything"}):
            with self.assertRaises(ValueError):
                self.service.create(body)
        d = self.wait(self.service.create({"topic": "sampling"}))
        for values in ({"choice": True, "budget_minutes": 120}, {"choice": 0, "budget_minutes": 5}):
            with self.assertRaises(ValueError):
                self.service.act(d["id"], "scope", {"revision": d["revision"], **values})
        with self.assertRaises(learning.Conflict):
            self.service.act(d["id"], "accept", {"revision": d["revision"]})
        with self.assertRaises(ValueError):
            self.service.get("../../private")

    def test_http_routes_enforce_origin_and_return_saved_plan(self):
        d = self.ready()
        with patch.object(server, "learning_service", return_value=self.service):
            h = handler(path=f"/api/learning/{d['id']}")
            h.do_GET()
            self.assertEqual(h.responses[0][1]["status"], "ready")
            h = handler({"revision": d["revision"]}, headers={"Origin": "https://elsewhere.example"}, path=f"/api/learning/{d['id']}/accept")
            h.do_POST()
            self.assertEqual(h.responses[0][0], 403)
            h = handler({"revision": 0}, path=f"/api/learning/{d['id']}/accept")
            h.do_POST()
            self.assertEqual(h.responses[0][0], 409)

    def test_malformed_and_oversized_http_requests_are_refused(self):
        for body in (None, [], "not an object", b"{bad JSON"):
            h = handler(body, path="/api/learning")
            h.do_POST()
            self.assertEqual(h.responses[0][0], 400)
        h = handler({}, headers={"Content-Length": "64001"}, path="/api/learning")
        h.do_POST()
        self.assertEqual(h.responses[0][0], 413)


class ValidationTest(unittest.TestCase):
    def test_installed_cli_transports_and_errors(self):
        def result(stdout):
            return subprocess.CompletedProcess([], 0, stdout, "")
        with patch.object(server.subprocess, "run", return_value=result('{"result":"{\\"ok\\":true}"}')) as run:
            self.assertEqual(server.learning_engine("plan", "claude", True), '{"ok":true}')
            command = run.call_args.args[0]
            self.assertIn("--strict-mcp-config", command)
            self.assertIn("WebSearch,WebFetch", command)
            self.assertNotIn("Bash", command)
        with patch.object(server.subprocess, "run", return_value=result('{"is_error":true,"result":"Usage limit"}')):
            with self.assertRaisesRegex(RuntimeError, "Usage limit"):
                server.learning_engine("plan", "claude")
        stream = json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": '{"ok":true}'}})
        with patch.object(server.subprocess, "run", return_value=result(stream)) as run:
            self.assertEqual(server.learning_engine("plan", "codex", True, learning.PLAN_SCHEMA), '{"ok":true}')
            self.assertIn("--search", run.call_args.args[0])
            self.assertIn("read-only", run.call_args.args[0])
            self.assertIn("--output-schema", run.call_args.args[0])
        with patch.object(server.subprocess, "run", return_value=result('{"structured_output":{"ok":true}}')) as run:
            self.assertEqual(server.learning_engine("plan", "claude", False, learning.PLAN_SCHEMA), {"ok": True})
            self.assertIn("--json-schema", run.call_args.args[0])

    def test_missing_evidence_bad_prerequisites_and_budget_overruns(self):
        for mutate in (
            lambda p: p["lessons"][0]["evidence"][0].update(quote="A quotation that never appeared in the resource."),
            lambda p: p["lessons"][0].update(prerequisites=[2]),
            lambda p: p["lessons"][1].update(minutes=500),
            lambda p: p["final"].update(rubric=[]),
        ):
            p = plan()
            mutate(p)
            with self.assertRaises(ValueError):
                learning.LearningPlans.validate_plan(p, {"s1": {"text": SOURCE}}, 120)

    def test_private_or_mixed_dns_and_unsafe_url_schemes_are_rejected(self):
        for url in ("file:///etc/passwd", "https://user:pass@example.org", "https://example.org:8795"):
            with self.assertRaises(ValueError):
                learning.public_address(url)
        private = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        public = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        for records in (private, private + public):
            with patch.object(learning.socket, "getaddrinfo", return_value=records), self.assertRaises(ValueError):
                learning.public_address("https://example.org")


if __name__ == "__main__":
    unittest.main()
