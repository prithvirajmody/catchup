"""Pictures from a course recording: what was on the screen or board at a moment, to look at and to show him.

    .venv/bin/python tools/frames.py courses/<c>/files/<name>.mp4 25:48 41:10      frames at those moments
    .venv/bin/python tools/frames.py courses/<c>/files/<name>.mp4 --overview         the whole recording at a glance
    .venv/bin/python tools/frames.py courses/<c>/files/<name>.mp4 --overview --from 20:00 --to 35:00

Times are mm:ss, h:mm:ss or seconds, as in the transcript's [mm:ss] lines. Uses PyAV (installed with
faster-whisper), so no ffmpeg command is needed. Files go to courses/<c>/media/frames/<name>/ (a file outside a
course folder: --out <dir>):

  25-48.jpg                   one frame, up to 1600 px wide so slide and board text stays readable
  overview_00-00_57-38_1.jpg  up to 12 small frames, each labeled with its time, one per change of picture
                              (new slide, scroll, board); then ask for the full frame at the time you need

Prints one line per file: its path and the /media/... address to embed it in the chat.
"""
import argparse
import importlib.util
from pathlib import Path
import sys

import os  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winproc import hide_child_consoles  # noqa: E402
hide_child_consoles()

ROOT = Path(__file__).resolve().parent.parent
FULL_W, THUMB_W, COLS, ROWS = 1600, 400, 4, 3
PER_SHEET, MAX_SHEETS = COLS * ROWS, 4
CHANGE = 3.0  # mean grey-level difference (0-255) that counts as a new picture
MAX_DECODE = 4000  # frames decoded forward from a keyframe before giving up


def seconds(text):
    parts = text.strip().split(":")
    try:
        if len(parts) > 3:
            raise ValueError
        total = 0.0
        for p in parts:
            total = total * 60 + float(p)
        return total
    except ValueError:
        sys.exit(f"Not a time: {text!r}. Use mm:ss, h:mm:ss or seconds.")


def stamp(sec, long, sep=":"):
    long = long or sec >= 3600
    h, rest = divmod(int(sec), 3600)
    m, s = divmod(rest, 60)
    return f"{h}{sep}{m:02d}{sep}{s:02d}" if long else f"{m:02d}{sep}{s:02d}"


def out_dir(src):
    if src.parent.name in ("files", "uploads") and src.parent.parent.parent.name == "courses":
        return src.parent.parent / "media" / "frames" / src.stem
    return None


def address(path):
    """The chat address for a file under courses/<c>/media/, else None."""
    parts = path.resolve().parts
    for i in range(len(parts) - 3, 0, -1):
        if parts[i] == "courses" and parts[i + 2] == "media":
            return f"/media/{parts[i + 1]}/{'/'.join(parts[i + 3:])}"
    return None


def report(path):
    url = address(path)
    try:
        shown = path.resolve().relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        shown = path
    return f"{shown}" + (f"  ·  show: ![…]({url})" if url else "")


def fit(img, width):
    if img.width <= width:
        return img
    return img.resize((width, round(img.height * width / img.width)))


def frame_at(container, stream, t):
    container.seek(max(0, int(t / stream.time_base)), stream=stream, backward=True, any_frame=False)
    last = None
    for n, f in enumerate(container.decode(stream)):
        if f.time is None:
            continue
        if f.time >= t - 0.02:
            return f if last is None or abs(f.time - t) <= abs(last.time - t) else last
        last = f
        if n > MAX_DECODE:
            break
    return last


def grab(container, stream, times, folder, long):
    for t in times:
        f = frame_at(container, stream, t)
        if f is None:
            print(f"{stamp(t, long)}: no picture there (past the end?)")
            continue
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{stamp(t, long, '-')}.jpg"
        fit(f.to_image(), FULL_W).save(path, quality=85)
        print(f"{stamp(t, long)} → {report(path)}")


def keyframes(container, stream, start, end):
    """(time, small image) for each keyframe in [start, end]: one decode pass that skips everything in between."""
    from PIL import Image  # noqa: F401  (to_image needs Pillow)
    stream.codec_context.skip_frame = "NONKEY"
    if start > 0:
        container.seek(int(start / stream.time_base), stream=stream, backward=True)
    out = []
    for f in container.decode(stream):
        if f.time is None or f.time < start - 0.5:
            continue
        if f.time > end:
            break
        out.append((f.time, fit(f.to_image(), THUMB_W)))
    stream.codec_context.skip_frame = "DEFAULT"
    return out


def changed(a, b):
    from PIL import ImageChops, ImageStat
    small = (64, 36)
    diff = ImageChops.difference(a.convert("L").resize(small), b.convert("L").resize(small))
    return ImageStat.Stat(diff).mean[0] > CHANGE


def overview(container, stream, start, end, folder, long):
    from PIL import Image, ImageDraw, ImageFont
    frames = keyframes(container, stream, start, end)
    if not frames:
        print("No pictures in that range.")
        return
    kept = [frames[0]]
    for t, img in frames[1:]:
        if changed(kept[-1][1], img):
            kept.append((t, img))
    limit = PER_SHEET * MAX_SHEETS
    found, note = len(kept), ""
    if found > limit:  # thin evenly; a narrower --from/--to shows all of them
        step = found / limit
        kept = [kept[int(i * step)] for i in range(limit)]
        note = f"; showing {limit} spread evenly, use --from/--to for all of a stretch"
    print(f"{len(frames)} pictures checked, {found} different{note}.")
    try:
        font = ImageFont.load_default(size=22)
    except TypeError:
        font = ImageFont.load_default()
    th = kept[0][1].height
    label_h = 30
    tag = f"{stamp(start, long, '-')}_{stamp(end if end != float('inf') else kept[-1][0], long, '-')}"
    folder.mkdir(parents=True, exist_ok=True)
    for n in range(0, len(kept), PER_SHEET):
        chunk = kept[n:n + PER_SHEET]
        rows = -(-len(chunk) // COLS)
        sheet = Image.new("RGB", (COLS * THUMB_W + (COLS - 1) * 6, rows * (th + label_h) + (rows - 1) * 6), "white")
        draw = ImageDraw.Draw(sheet)
        for i, (t, img) in enumerate(chunk):
            x, y = (i % COLS) * (THUMB_W + 6), (i // COLS) * (th + label_h + 6)
            draw.rectangle([x, y, x + THUMB_W, y + label_h], fill="black")
            draw.text((x + 8, y + 3), stamp(t, long), fill="white", font=font)
            sheet.paste(img, (x, y + label_h))
        path = folder / f"overview_{tag}_{n // PER_SHEET + 1}.jpg"
        sheet.save(path, quality=80)
        print(f"{', '.join(stamp(t, long) for t, _ in chunk)} → {report(path)}")


RECORDINGS_MISSING = ("Recordings are an optional extra that isn't installed on this computer (about 150 MB). Tell the "
                      "student, and that it's added by running this once in a terminal in the Catch-up folder: "
                      "uv pip install -p .venv -r requirements-recordings.txt")


def inside_courses(path, also=()):
    """The tutor runs this script with arguments it chooses: keep it to the student's course files."""
    p = Path(path).resolve()
    roots = [(ROOT / "courses").resolve(), *[Path(x).resolve() for x in also]]
    return any(p == r or r in p.parents for r in roots)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("src")
    ap.add_argument("times", nargs="*", help="moments to grab: mm:ss, h:mm:ss or seconds")
    ap.add_argument("--overview", action="store_true", help="contact sheets, one small frame per change of picture")
    ap.add_argument("--from", dest="start", default="0")
    ap.add_argument("--to", dest="end")
    ap.add_argument("--out")
    a = ap.parse_args()
    src = Path(a.src)
    if not inside_courses(src) or (a.out and not inside_courses(a.out)):
        sys.exit("frames.py works only on files inside courses/")
    if src.exists() and importlib.util.find_spec("av") is None:
        sys.exit(RECORDINGS_MISSING)
    if not src.is_absolute():
        src = (Path.cwd() / src).resolve()
    if not src.exists():
        sys.exit(f"No such file: {a.src}")
    if not a.times and not a.overview:
        sys.exit("Give one or more times (25:48) or --overview.")
    folder = Path(a.out) if a.out else out_dir(src)
    if folder is None:
        sys.exit("That file isn't in a course's files/ or uploads/ folder; add --out <dir>.")
    import av
    with av.open(str(src)) as container:
        if not container.streams.video:
            sys.exit("This recording has no picture (audio only).")
        stream = container.streams.video[0]
        stream.thread_type = "AUTO"
        total = (container.duration or 0) / 1_000_000
        long = total >= 3600
        times = [seconds(t) for t in a.times]
        late = [t for t in times if total and t > total]
        if late:
            print(f"The recording is {stamp(total, long)} long; skipping {', '.join(stamp(t, long) for t in late)}.")
        grab(container, stream, [t for t in times if t not in late], folder, long)
        if a.overview:
            start = seconds(a.start)
            end = seconds(a.end) if a.end else (total or float("inf"))
            overview(container, stream, start, end, folder, long)


if __name__ == "__main__":
    main()
