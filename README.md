# Catch-up

A local study app for catching up on lectures you missed. Your Canvas notes and slides become a queue of small
concepts per course (`roadmap.md`), and a tutor (Claude Code or Codex, running on your own account) works through
them with you **one question at a time**: predict before calculating, you do every step, and wording gets corrected
on the spot. It runs on your computer and binds to localhost only.

## Get started

You need Linux or macOS with Python 3.10+, Node.js, `pdftotext` (poppler), Google Chrome or Chromium, and
[Claude Code](https://claude.com/claude-code) or [Codex](https://github.com/openai/codex), signed in once. The
setup checks all of these and tells you the install command for anything missing.

```
git clone https://github.com/prithvirajmody/catchup.git && cd catchup
./catchup setup
```

The setup takes about five minutes plus download time. It walks you through eight steps and can be re-run safely:

1. **Check** the tools above.
2. **Install** the app's Python and JavaScript libraries (into `.venv/` and `app/node_modules/`).
3. **About you.** Your name, pronouns, your school's Canvas address (e.g. `canvas.myschool.edu`), your default
   tutor, and one optional line on how you like to learn. The tutor uses these.
4. **Study time.** Hours on weekdays and weekends, and a bedtime, which the cross-course study planner uses.
5. **Sign in to Canvas.** A Chrome window opens on your Canvas; sign in as usual, including two-factor.
   Catch-up never sees your password.
6. **Pick courses** from your Canvas list, then it downloads their lecture files and extracts the text.
7. **Roadmaps.** Optionally, your tutor drafts each course's concept queue (a few minutes per course).
8. **Start.** It opens the app at http://127.0.0.1:8795, and on Linux can keep it running in the background
   with a launcher in your app menu.

Afterwards:

```
./catchup start      # open the app
./catchup sync       # pull new lecture files (run it after each week's lectures)
./catchup signin     # sign in to Canvas again when the session expires
./catchup courses    # change your courses
./catchup roadmaps   # draft roadmaps for courses that don't have one
./catchup status     # what's set up, signed in and synced
```

To change your profile or study hours later, re-run one step: `./catchup setup --step profile` or
`./catchup setup --step calendar`. Exams, deadlines and day-by-day availability go in `calendar.json`
(see `calendar.example.json`), or just tell the tutor.

## What it does

- **Study sessions** in a chat UI with Markdown, KaTeX math, interactive function plots, simulations, Mermaid and
  SVG sketches, lecture PDF pages inline, and photos of your handwritten work.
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
including how to encourage you when you're stuck without ever calling a wrong answer right. You can also study
in a terminal: run `claude` or `codex` in this folder and say "catch me up on <course>".

## Courses

Each course lives in `courses/<slug>/`, which is git-ignored:

| file | purpose |
|---|---|
| `course.json` | Canvas id, name, code and modules |
| `files/` | original notes and slides |
| `text/` | extracted text, page-marked |
| `roadmap.md` | the concept queue, with the exam date and scope in its header |
| `progress.md` | the session log |

`tools/sync.md` explains the Canvas sync. The roadmap format is in `AGENTS.md`.

## Privacy

Everything personal is git-ignored and stays on your computer: `profile.json`, courses, `calendar.json`,
`shortcuts.json`, chat sessions, uploads and caches. The tutors run through your own Claude/Codex CLI. Canvas is
only read, through a browser window you signed in to yourself.

## Development

```
python3 -m unittest discover -s app/tests -v
```

The server is a single standard-library Python file (`app/server.py`). The front end is plain JS and CSS in
`app/static/`. The command line is `tools/cli.py`.

## License

MIT, see `LICENSE`. The bundled Public Sans font is under the SIL Open Font License (`app/static/fonts/OFL.txt`).
