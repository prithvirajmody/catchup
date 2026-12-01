"""tools/frames.py: frames at given moments and the overview contact sheets, on a small made-up video
(red 0-5 s, blue 5-12 s, green 12-20 s). Runs under the app's .venv (PyAV); skipped if it isn't there."""
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest
import wave

ROOT = Path(__file__).resolve().parents[2]
PY = ROOT / ".venv" / "bin" / "python"
# The tool only works on files inside its install's courses/ folder, so it runs from a throwaway install.
_INSTALL = Path(tempfile.mkdtemp(prefix="catchup-frames-"))
(_INSTALL / "tools").mkdir()
(_INSTALL / "courses").mkdir()
for _n in ("frames.py", "winproc.py"):
    (_INSTALL / "tools" / _n).write_bytes((ROOT / "tools" / _n).read_bytes())
TOOL = _INSTALL / "tools" / "frames.py"

MAKE = textwrap.dedent('''
    import sys, av, numpy as np
    out = av.open(sys.argv[1], "w")
    s = out.add_stream("libx264", rate=10)
    s.width, s.height, s.pix_fmt = 320, 180, "yuv420p"
    s.codec_context.gop_size = 20
    for i in range(200):
        t = i / 10
        rgb = (220, 30, 30) if t < 5 else (30, 30, 220) if t < 12 else (30, 200, 30)
        img = np.zeros((180, 320, 3), np.uint8); img[:] = rgb
        for p in s.encode(av.VideoFrame.from_ndarray(img, format="rgb24")):
            out.mux(p)
    for p in s.encode():
        out.mux(p)
    out.close()
''')


def have_av():
    return PY.exists() and subprocess.run([str(PY), "-c", "import av, numpy, PIL"], capture_output=True).returncode == 0


@unittest.skipUnless(have_av(), "needs the app's .venv with PyAV")
class FramesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(dir=_INSTALL / "courses"))
        cls.course = cls.tmp / "courses" / "circ-101"
        (cls.course / "files").mkdir(parents=True)
        cls.video = cls.course / "files" / "99_Review.mp4"
        subprocess.run([str(PY), "-c", MAKE, str(cls.video)], check=True, capture_output=True)

    def run_tool(self, *args):
        return subprocess.run([str(PY), str(TOOL), *map(str, args)], capture_output=True, text=True, cwd=ROOT)

    def colour(self, path):
        r = subprocess.run([str(PY), "-c", "import sys; from PIL import Image; "
                            "im = Image.open(sys.argv[1]).convert('RGB'); print(*im.getpixel((im.width // 2, im.height - 20)))",
                            str(path)], capture_output=True, text=True, check=True)
        return tuple(int(v) for v in r.stdout.split())

    def test_frames_at_moments(self):
        r = self.run_tool(self.video, "0:06", "14", "0:30")
        self.assertEqual(r.returncode, 0, r.stderr)
        folder = self.course / "media" / "frames" / "99_Review"
        blue, green = folder / "00-06.jpg", folder / "00-14.jpg"
        self.assertTrue(blue.exists() and green.exists(), r.stdout)
        b, g = self.colour(blue), self.colour(green)
        self.assertGreater(b[2], 150, b)
        self.assertGreater(g[1], 150, g)
        self.assertIn("skipping 00:30", r.stdout)
        self.assertIn("/media/circ-101/frames/99_Review/00-06.jpg", r.stdout)

    def test_overview_keeps_one_per_change(self):
        r = self.run_tool(self.video, "--overview")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("3 different", r.stdout)
        sheets = list((self.course / "media" / "frames" / "99_Review").glob("overview_*.jpg"))
        self.assertEqual(len(sheets), 1, r.stdout)
        labels = r.stdout.splitlines()[1].split(" → ")[0].split(", ")
        self.assertEqual(labels[0], "00:00")
        self.assertIn(labels[1], ("00:05", "00:06"))  # the encoder puts keyframes at the cuts, give or take one
        self.assertIn(labels[2], ("00:12", "00:13"))
        self.assertIn("overview_00-00_00-20_1.jpg", r.stdout)
        r = self.run_tool(self.video, "--overview", "--from", "8", "--to", "0:16")
        self.assertIn("2 different", r.stdout)

    def test_refusals(self):
        loose = self.tmp / "loose.mp4"
        loose.write_bytes(self.video.read_bytes())
        self.assertIn("--out", self.run_tool(loose, "1").stderr)
        self.assertIn("Give one or more times", self.run_tool(self.video).stderr)
        self.assertIn("Not a time", self.run_tool(self.video, "1:xx").stderr)
        audio = self.course / "files" / "talk.wav"
        with wave.open(str(audio), "w") as w:
            w.setnchannels(1), w.setsampwidth(2), w.setframerate(8000), w.writeframes(b"\0\0" * 8000)
        self.assertIn("no picture", self.run_tool(audio, "0:01").stderr)


if __name__ == "__main__":
    unittest.main()
