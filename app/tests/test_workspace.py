"""Course discovery and session management, using only temporary data."""
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_server import server, handler


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.course = self.root / 'physics'
        self.course.mkdir()
        (self.course / 'files').mkdir()
        (self.course / 'course.json').write_text('{}')
        self.sessions = self.root / 'sessions'
        self.sessions.mkdir()
        self.patches = [patch.object(server, 'COURSES', self.root), patch.object(server, 'SESSIONS', self.sessions), patch.object(server, '_running', {})]
        for p in self.patches:
            p.start()
        self.addCleanup(self.temp.cleanup)
        for p in self.patches:
            self.addCleanup(p.stop)

    def test_plan_preserves_order_sources_escaped_math_and_status(self):
        markdown = r'''# Physics
## Fast path to the next class
12.1 → 14.2
## Queue
### L12 · Wave function
Source: files/123_L12.pdf (text: text/L12.md)
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 12.1 | Density ρ = \|ψ\|² | 2–4 | — | mastered (placed) |
| 12.2 | Expectation value | 5–7 | 12.1 | shaky |
### L14 · Complex phase
| 14.2 | Phase | 2 | 12.1 | in progress |
'''
        (self.course / 'roadmap.md').write_text(markdown)
        plan = server.study_plan('physics')
        self.assertEqual(plan['fast_path'], '12.1 → 14.2')
        self.assertEqual([c['id'] for l in plan['lectures'] for c in l['concepts']], ['12.1', '12.2', '14.2'])
        self.assertEqual(plan['lectures'][0]['concepts'][0]['title'], 'Density ρ = |ψ|²')
        self.assertEqual(plan['lectures'][0]['concepts'][0]['status'], 'mastered (placed)')
        self.assertIn('123_L12.pdf', plan['lectures'][0]['source'])
        self.assertEqual((self.course / 'roadmap.md').read_text(), markdown)

    def test_exam_plan_scope_ranges_and_free_text_days(self):
        markdown = '''# PHY · roadmap
- Next exam: Midterm 2, Fri Nov 20 in lecture, covering **L10–11 and L14** (re-edited Nov 7; L21 was dropped). Wed Nov 18 (L23) is review.

## Midterm 2 plan (Thu Nov 12 → Fri Nov 20)

| day | block | concepts | practice to use |
|---|---|---|---|
| Thu 11/12 | photons | 14.4 → 10.1–10.2 → 11.1 | HW #16 |
| Wed 11/18 | mock | everything still `queued`/`shaky` | drills |
| Thu 11/19 | shaky list only | | |

## Queue
### L10 · Wed Oct 14 · Blackbody
| id | concept | pages | builds on | status |
|---|---|---|---|---|
| 10.1 | Blackbody: cavity | 2 | — | mastered (placed) |
| 10.2 | Planck | 3 | 10.1 | shaky |
### L11 · Fri Oct 16 · Compton
| 11.1 | Compton: shift | 2 | 10.2 | queued |
### L14 · Mon Oct 26 · Schrödinger
| 14.4 | Complex numbers | 26 | — | in progress |
### L21 · Fri Nov 13 · Oscillator
| 21.1 | Oscillator | 2 | — | queued |
## Later: final review
### L1 · Wed Sep 23 · Sound
| 1.1 | Strings | 1 | — | queued |
'''
        (self.course / 'roadmap.md').write_text(markdown)
        plan = server.study_plan('physics')
        exam = plan['exam']
        self.assertEqual(plan['course'], 'physics')
        self.assertEqual(exam['name'], 'Midterm 2')
        self.assertEqual(exam['date'][5:], '11-20')
        self.assertEqual(exam['scope'], ['L10', 'L11', 'L14'])  # L21/L23 only appear inside parentheses
        self.assertEqual(exam['scope_text'], 'L10–11, L14')
        self.assertEqual([l['lec'] for l in plan['lectures'] if l['in_scope']], ['L10', 'L11', 'L14'])
        self.assertEqual(plan['lectures'][0]['when'], 'Wed Oct 14')
        days = exam['plan']['days']
        self.assertEqual(exam['plan']['title'], 'Midterm 2 plan (Thu Nov 12 → Fri Nov 20)')
        self.assertEqual([d['label'] for d in days], ['Thu 11/12', 'Wed 11/18', 'Thu 11/19'])
        self.assertEqual(days[0]['ids'], ['14.4', '10.1', '10.2', '11.1'])
        self.assertEqual(days[0]['practice'], 'HW #16')
        self.assertEqual(days[1]['ids'], [])
        self.assertIn('queued', days[1]['note'])
        self.assertEqual(days[2]['ids'], [])
        self.assertEqual((self.course / 'roadmap.md').read_text(), markdown)

    def test_exam_without_plan_table_or_date(self):
        (self.course / 'roadmap.md').write_text('- Next exam: Midterm II, Thu Nov 19 (finalized). Emphasis is L9–L10 (Ch 5).\n### L9 · Thu Oct 22 · Caps\n| 9.1 | C | 1 | — | queued |\n')
        exam = server.study_plan('physics')['exam']
        self.assertEqual((exam['name'], exam['scope'], exam['plan']), ('Midterm II', ['L9', 'L10'], None))
        (self.course / 'roadmap.md').write_text('- Next exam: none listed (deck 1 says "Final Exam").\n')
        self.assertIsNone(server.study_plan('physics')['exam'])

    def test_materials_only_exposes_existing_original_endpoints(self):
        files = self.course / 'files'
        (files / '123_Lecture_12.pdf').write_bytes(b'PDF fixture')
        (files / 'unindexed.txt').write_text('not routable')
        (files / '234_directory').mkdir()
        outside = self.root / 'outside.txt'
        outside.write_text('private')
        (files / '345_outside.txt').symlink_to(outside)
        found = server.course_materials('physics')
        self.assertEqual(found, [{'id': '123', 'name': 'Lecture_12.pdf', 'type': 'PDF', 'bytes': 11, 'url': '/file/physics/123'}])

    def post(self, path, body):
        h = handler()
        h.path = path
        h._origin_ok = lambda: True
        h._json_body = lambda: body
        h.do_POST()
        return h.responses[-1]

    def test_rename_validates_and_never_clobbers_running_session(self):
        server.save_session({'id': 'lesson', 'title': 'Old title', 'messages': [{'role': 'user', 'text': 'Keep my work'}]})
        for invalid in ['', '   ', 'x' * 121, None, 10]:
            self.assertEqual(self.post('/api/session/lesson/rename', {'title': invalid})[0], 400)
        server._running['lesson'] = None
        self.assertEqual(self.post('/api/session/lesson/rename', {'title': 'New title'})[0], 409)
        self.assertEqual(server.load_session('lesson')['title'], 'Old title')
        server._running.clear()
        code, body = self.post('/api/session/lesson/rename', {'title': '  Complex numbers  '})
        self.assertEqual(code, 200)
        self.assertEqual(body['title'], 'Complex numbers')
        self.assertEqual(body['messages'][0]['text'], 'Keep my work')

    def test_get_session_reports_inflight_turn_without_persisting_runtime_flag(self):
        server.save_session({'id': 'lesson', 'messages': []})
        server._running['lesson'] = None
        h = handler()
        h.path = '/api/session/lesson'
        h.do_GET()
        self.assertTrue(h.responses[0][1]['running'])
        self.assertNotIn('running', server.load_session('lesson'))

    def test_unknown_course_returns_not_found(self):
        for path in ['/api/plan/missing', '/api/materials/missing']:
            h = handler()
            h.path = path
            h.do_GET()
            self.assertEqual(h.responses[0][0], 404)


if __name__ == '__main__':
    unittest.main()
