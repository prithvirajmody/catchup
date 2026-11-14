# Catch-up

A local study app for catching up on lectures you missed. Your course notes and slides become a queue of small
concepts per course (`roadmap.md`), and a tutor (Claude Code or Codex, running headless) works through them
with you **one question at a time**: predict before calculating, you do every step, and wording gets corrected
on the spot. It runs on your machine and binds to localhost only.

## What it does

- **Study sessions** in a chat UI with Markdown, KaTeX math, function plots, Mermaid and SVG sketches, lecture
  PDF pages inline, and photos of your handwritten work.
- **This week**, one study plan across all your courses. It's built from your availability (`calendar.json`)
  and each roadmap's exam date and scope, and rebalanced from what the tutor has marked mastered each time it
  loads. Exams get a mastery field (● mastered, ◆ in progress, ○ not checked, ! shaky) and a pace line.
  "Do this now" names the next block, and the tutors read the same plan from a generated `CALENDAR.md`.
- **Study habits:**
  - a focus timer (50/10 or 25/5) with break prompts and a pre-focus checklist
  - start times with reminders
  - a today line with your streak
  - a wrap-up "next question" so tomorrow starts warm
  - a bedtime wind-down
  - optional celebrations
- **Math input:** `\psi` + Space → ψ, live suggestions while typing `\inf…` (Tab to insert), plain-word
  names (`\infinity`, `\ohm`, `\uF`), and your own shortcuts (Symbols panel, Alt+M).
- **Commands** with Ctrl/⌘+K.

The tutor's method is in `AGENTS.md` (`CLAUDE.md` imports it), so Claude Code and Codex share one protocol,
including how to encourage you when you're stuck without ever calling a wrong answer right.

## Setup

Requires Python 3.11+, Node (for the vendored front-end libraries), and the `claude` and/or `codex` CLI.

```
git clone <this repo> ~/catchup && cd ~/catchup
cd app && npm ci && cd ..                                                # KaTeX, marked, Mermaid, DOMPurify, math.js
uv venv -p 3.11 .venv && uv pip install -p .venv -r requirements.txt     # tools: text extraction, figures
cp calendar.example.json calendar.json                                   # your availability and tasks
python3 app/launch.py --serve                                            # http://127.0.0.1:8795
```

Optional: run it as a user service (`app/catchup.service` → `~/.config/systemd/user/`), and add a desktop
launcher (install line inside `app/catchup.desktop`).

## Courses

Each course lives in `courses/<slug>/`, which is git-ignored:

| file | purpose |
|---|---|
| `course.json` | name and code |
| `files/` | original notes and slides |
| `text/` | extracted text, page-marked |
| `roadmap.md` | the concept queue, with the exam date and scope in its header |
| `progress.md` | the session log |

`tools/sync.md` explains how to pull files from Canvas. The roadmap format is in `AGENTS.md`.

## Privacy

Everything personal is git-ignored and never leaves your machine: courses, `calendar.json`,
`shortcuts.json`, chat sessions, uploads and caches. The tutors run through your own Claude/Codex CLI.

## Development

```
python3 -m unittest discover -s app/tests -v
```

The server is a single standard-library Python file (`app/server.py`). The front end is plain JS and CSS in
`app/static/`.

## License

MIT, see `LICENSE`. The bundled Public Sans font is under the SIL Open Font License (`app/static/fonts/OFL.txt`).
