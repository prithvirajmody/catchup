"""tools/transcribe.py: where the transcript goes, the background start, status, one job at a time, and the
finished / stopped markers the tutor reads. A fake faster_whisper stands in for the real model."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from unittest.mock import patch

# The tool only works on files inside its install's courses/ folder, so it runs from a throwaway install.
_REAL = Path(__file__).resolve().parents[2] / "tools"
_INSTALL = Path(tempfile.mkdtemp(prefix="catchup-transcribe-"))
(_INSTALL / "tools").mkdir()
(_INSTALL / "courses").mkdir()
for _n in ("transcribe.py", "winproc.py"):
    (_INSTALL / "tools" / _n).write_bytes((_REAL / _n).read_bytes())
TOOL = _INSTALL / "tools" / "transcribe.py"
spec = importlib.util.spec_from_file_location("transcribe", TOOL)
tr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tr)

FAKE = textwrap.dedent('''
    import os, time
    class _Seg:
        def __init__(self, start, text): self.start, self.text = start, text
    class _Info:
        duration = 125.0
    class WhisperModel:
        def __init__(self, name, **kw):
            if os.environ.get("FAKE_WHISPER_FAIL"): raise RuntimeError("no model here")
        def transcribe(self, src, **kw):
            def gen():
                for i, t in enumerate([" Okay, midterm two review.", " The time constant is L over R.", " Bye."]):
                    time.sleep(float(os.environ.get("FAKE_WHISPER_DELAY", "0")))
                    yield _Seg(i * 61.5, t)
            return gen(), _Info()
''')


class TranscribeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(dir=_INSTALL / "courses"))
        self.course = self.tmp / "courses" / "circ-101"
        (self.course / "files").mkdir(parents=True)
        self.src = self.course / "files" / "123_Review.mp4"
        self.src.write_bytes(b"not really a video")
        fake = self.tmp / "fake"
        (fake / "faster_whisper").mkdir(parents=True)
        (fake / "faster_whisper" / "__init__.py").write_text(FAKE)
        self.fake = fake
        self.state = patch.object(tr, "STATE", self.tmp / "state")
        self.state.start()
        sys.path.insert(0, str(fake))

    def tearDown(self):
        self.state.stop()
        sys.path.remove(str(self.fake))
        sys.modules.pop("faster_whisper", None)
        for p in (self.tmp / "state").glob("*.json"):
            pid = json.loads(p.read_text())["pid"]
            try:
                os.kill(pid, 9)
            except OSError:
                pass

    def test_where_the_transcript_goes(self):
        self.assertEqual(tr.out_for(self.src), self.course / "text" / "123_Review.md")
        up = self.course / "uploads" / "talk.m4a"
        self.assertEqual(tr.out_for(up), self.course / "uploads" / "talk.m4a.md")

    def test_worker_writes_lines_and_finished_marker(self):
        out = tr.out_for(self.src)
        out.parent.mkdir()
        tr.worker(self.src, out, "RLC, tau", "small.en")
        text = out.read_text()
        self.assertIn("Status: finished; started", text)
        self.assertIn("[00:00] Okay, midterm two review.", text)
        self.assertIn("[01:01] The time constant is L over R.", text)
        self.assertTrue(text.rstrip().endswith("min._"))
        self.assertIn(tr.DONE, text)
        self.assertTrue(tr.status(self.src, out).startswith("Finished"))
        self.assertIn("Already transcribed", tr.start(self.src, out, "", "small.en", force=False))

    def test_failure_is_written_where_the_tutor_reads(self):
        out = tr.out_for(self.src)
        out.parent.mkdir()
        with patch.dict(os.environ, {"FAKE_WHISPER_FAIL": "1"}), self.assertRaises(RuntimeError):
            tr.worker(self.src, out, "", "small.en")
        self.assertIn(f"{tr.STOPPED}: RuntimeError: no model here", out.read_text())
        self.assertIn("Stopped", tr.status(self.src, out))

    def test_died_without_marker(self):
        out = tr.out_for(self.src)
        out.parent.mkdir()
        out.write_text("# x\n\nStatus: in progress\n\n[00:00] hello\n")
        self.assertIn("Stopped without finishing", tr.status(self.src, out))
        self.assertEqual(tr.status(self.src, self.course / "text" / "nope.md"), "Not started.")

    def test_starts_in_background_and_returns_at_once(self):
        env = {"PYTHONPATH": str(self.fake), "FAKE_WHISPER_DELAY": "0.6"}
        out = tr.out_for(self.src)
        with patch.dict(os.environ, env):
            t0 = time.time()
            msg = tr.start(self.src, out, "RLC", "small.en", force=False)
            self.assertLess(time.time() - t0, 3)
        self.assertIn("Started in the background", msg)
        self.assertIn("courses/circ-101/text/123_Review.md", msg.replace(str(self.tmp) + "/", ""))
        self.assertEqual(len(tr.running()), 1)
        # a second start of the same file, or of another file, waits its turn
        self.assertIn("Already in progress", tr.start(self.src, out, "", "small.en", force=False))
        other = self.course / "files" / "456_Lecture.mp4"
        other.write_bytes(b"x")
        self.assertIn("Another recording is being transcribed", tr.start(other, tr.out_for(other), "", "small.en", False))
        self.assertTrue(tr.status(self.src, out).startswith("In progress"))
        deadline = time.time() + 30
        while tr.running() and time.time() < deadline:
            time.sleep(0.2)
        self.assertFalse(tr.running())
        self.assertTrue(tr.status(self.src, out).startswith("Finished"), out.read_text())

    def test_cli_status(self):
        r = subprocess.run([sys.executable, str(TOOL), "--status", str(self.src)], capture_output=True, text=True,
                           env={**os.environ, "CATCHUP_TRANSCRIBE_STATE": str(self.tmp / "state")})
        self.assertEqual(r.stdout.strip(), "Not started.", r.stderr)
        r = subprocess.run([sys.executable, str(TOOL), str(self.course / "files" / "missing.mp4")],
                           capture_output=True, text=True)
        self.assertIn("No such file", r.stderr)


if __name__ == "__main__":
    unittest.main()
