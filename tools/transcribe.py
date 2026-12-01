"""Speech-to-text for a course recording: free, local (faster-whisper on the CPU), no account.

    .venv/bin/python tools/transcribe.py courses/<c>/files/<name>.mp4 [--prompt "course words"]
    .venv/bin/python tools/transcribe.py --status courses/<c>/files/<name>.mp4

Starts in the background and returns at once, so a tutor turn never waits on it (an hour of audio takes
roughly 5-15 minutes). The transcript fills in at courses/<c>/text/<name>.md (a file elsewhere, such as
uploads/, gets <file>.md beside it), one timestamped line per stretch of speech, flushed as it goes. The
"Status:" line near the top says "in progress"; the last line says whether it finished or stopped.

--prompt   subject words that help with names and symbols ("Thevenin, RLC, omega naught, ...")
--status   in progress / finished / stopped / not started, and how far it has got
--force    redo a finished transcript
Only one recording is transcribed at a time (memory); a second start waits its turn with a message.
"""
import argparse
import importlib.util
import hashlib
import tempfile
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from winproc import hide_child_consoles  # noqa: E402
hide_child_consoles()

ROOT = Path(__file__).resolve().parent.parent
# Job state lives in the app's own cache, not a shared temp folder another local account could plant symlinks in.
STATE = Path(os.environ.get("CATCHUP_TRANSCRIBE_STATE") or ROOT / "app" / "cache" / "transcribe")
DONE, STOPPED = "_Transcript complete", "_Transcription stopped"
MODEL = "small.en"


def out_for(src):
    if src.parent.name == "files":
        return src.parent.parent / "text" / f"{src.stem}.md"
    return src.with_name(src.name + ".md")


def stamp(sec, long):
    h, rest = divmod(int(sec), 3600)
    m, s = divmod(rest, 60)
    return f"{h}:{m:02d}:{s:02d}" if long else f"{m:02d}:{s:02d}"


def rel(p):
    try:
        return p.resolve().relative_to(ROOT.resolve()).as_posix()  # forward slashes on Windows too
    except ValueError:
        return Path(p).as_posix()


def key(out):
    return hashlib.sha1(str(out.resolve()).encode()).hexdigest()[:12]


def alive(pid):
    """Is this pid still one of our transcription workers?"""
    if os.name == "nt":  # no /proc and no ps: ask Windows whether the process is still running
        import ctypes
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        try:
            return bool(k32.GetExitCodeProcess(h, ctypes.byref(code))) and code.value == 259  # STILL_ACTIVE
        finally:
            k32.CloseHandle(h)
    try:
        cmd = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:  # macOS has no /proc
        try:
            cmd = subprocess.run(["ps", "-p", str(int(pid)), "-o", "command="], capture_output=True, timeout=5).stdout
        except (OSError, subprocess.SubprocessError):
            return False
    return b"transcribe.py" in cmd and b"--worker" in cmd


def running():
    """[(pid, out path)] for workers still going; stale pid files are cleared."""
    found = []
    for p in STATE.glob("*.json"):
        try:
            job = json.loads(p.read_text())
        except (OSError, ValueError):  # ok: a half-written job file is skipped; its worker rewrites it
            continue
        if alive(job["pid"]):
            found.append((job["pid"], Path(job["out"])))
        else:
            p.unlink(missing_ok=True)
    return found


def duration(src):
    try:
        import av
        with av.open(str(src)) as c:
            return (c.duration or 0) / 1_000_000
    except Exception:
        return 0


def last_line(out):
    lines = [l for l in out.read_text(errors="replace").splitlines() if l.strip()]
    return lines[-1] if lines else ""


def status(src, out):
    if any(o == out.resolve() for _, o in running()):
        lines = [l for l in out.read_text(errors="replace").splitlines() if l.startswith("[")] if out.exists() else []
        upto = lines[-1].split("]")[0] + "]" if lines else "nothing yet (loading the model)"
        total = duration(src)
        return f"In progress: {len(lines)} lines so far, up to {upto} of {stamp(total, total >= 3600)}. Reading {rel(out)} now is fine."
    if not out.exists():
        return "Not started."
    end = last_line(out)
    if end.startswith(DONE):
        return f"Finished: {rel(out)}. {end.strip('_')}"
    if end.startswith(STOPPED):
        return f"Stopped: {end.strip('_')} Start it again to redo it."
    return f"Stopped without finishing (the computer may have run out of memory or restarted). What came through is in {rel(out)}; start it again to redo it."


def start(src, out, prompt, model, force):
    if out.exists():
        end = last_line(out)
        if end.startswith(DONE) and not force:
            return f"Already transcribed: {rel(out)}. Use --force to redo it."
    jobs = running()
    for pid, o in jobs:
        if o == out.resolve():
            return f"Already in progress. {status(src, out)}"
    if jobs:
        return (f"Another recording is being transcribed ({rel(jobs[0][1])}); one at a time keeps memory free. "
                f"Check it with --status and start this one when it finishes.")
    STATE.mkdir(parents=True, exist_ok=True)
    out.parent.mkdir(parents=True, exist_ok=True)
    log = STATE / f"{key(out)}.log"
    cmd = [sys.executable, str(Path(__file__).resolve()), "--worker", str(src.resolve()), "--out", str(out.resolve()),
           "--model", model, "--prompt", prompt]
    with log.open("w") as lf:
        proc = subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=lf, stderr=subprocess.STDOUT,
                                start_new_session=True)
    (STATE / f"{key(out)}.json").write_text(json.dumps({"pid": proc.pid, "out": str(out.resolve()),
                                                        "src": str(src.resolve()), "log": str(log)}))
    total = duration(src)
    how_long = f"{total / 60:.0f} min of audio, roughly {max(1, round(total / 60 / 10))}-{max(2, round(total / 60 / 5))} min to transcribe. " if total else ""
    return (f"Started in the background. {how_long}The transcript fills in at {rel(out)}; its last line says when "
            f"it's done. Check with: .venv/bin/python tools/transcribe.py --status {rel(src)}")


def worker(src, out, prompt, model_name):
    if hasattr(os, "nice"):  # not on Windows
        os.nice(10)
    t0 = time.time()
    f = out.open("w")

    def stop(reason):
        f.write(f"\n{STOPPED}: {reason}._\n")
        f.close()

    def on_term(*_):
        stop("it was cancelled")
        sys.exit(1)

    signal.signal(signal.SIGTERM, on_term)
    total = duration(src)
    long = total >= 3600
    f.write(f"# {src.stem} · transcript\n\n"
            f"Source: {rel(src)}{f' · {total / 60:.1f} min' if total else ''} · automatic speech-to-text "
            f"(faster-whisper {model_name}); it can mishear symbols, numbers and names.\n"
            f"Status: in progress, started {time.strftime('%Y-%m-%d %H:%M')}. Each line is [time in the recording].\n\n")
    f.flush()
    try:
        from faster_whisper import WhisperModel
        threads = os.cpu_count() or 4
        try:  # already downloaded: no network needed
            model = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads, local_files_only=True)
        except Exception:
            model = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads)
        segments, info = model.transcribe(str(src), beam_size=1, vad_filter=True, initial_prompt=prompt or None,
                                          condition_on_previous_text=False)
        for s in segments:
            f.write(f"[{stamp(s.start, long)}] {s.text.strip()}\n")
            f.flush()
        took = time.time() - t0
        took = f"{took / 60:.0f} min" if took >= 90 else "under 2 min"
        f.write(f"\n{DONE}: {max(1, round(info.duration / 60))} min of audio in {took}._\n")
        f.close()
    except Exception as e:  # noqa: BLE001: the reason goes into the transcript for the tutor to read
        print(repr(e), flush=True)
        stop(f"{type(e).__name__}: {str(e)[:200]}")
        raise
    text = out.read_text()  # mark the header line finished too
    out.write_text(text.replace("Status: in progress, started", "Status: finished; started", 1))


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
    ap.add_argument("--prompt", default="")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--out")
    ap.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    a = ap.parse_args()
    src = Path(a.src)
    if not inside_courses(src) or (a.out and not inside_courses(a.out)):
        sys.exit("transcribe.py works only on files inside courses/")
    if not a.status and src.exists() and importlib.util.find_spec("faster_whisper") is None:
        sys.exit(RECORDINGS_MISSING)
    if not src.is_absolute():
        src = (Path.cwd() / src).resolve()
    out = Path(a.out).resolve() if a.out else out_for(src)
    if a.worker:
        return worker(src, out, a.prompt, a.model)
    if not src.exists():
        sys.exit(f"No such file: {a.src}")
    print(status(src, out) if a.status else start(src, out, a.prompt, a.model, a.force))


if __name__ == "__main__":
    main()
