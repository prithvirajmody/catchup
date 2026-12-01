# Catch-up

A study app for catching up on lectures you missed. It downloads your lecture notes and slides from Canvas, breaks
each course into a short list of ideas, and gives you a tutor (Claude, on your own account) that works through
them with you **one question at a time**: you predict before calculating, you do every step yourself, and it
corrects your wording as you go. It runs on your own computer; nothing is uploaded anywhere except to your tutor.

## Install (about 10 minutes)

**You need:** a Windows 10 or 11 PC, a Mac (macOS 13 or newer) or a Linux computer; a Claude account with a Pro or
Max plan (or a ChatGPT account, to use Codex); and a school that uses Canvas. On Windows, Microsoft Edge is enough;
on a Mac or Linux, install Google Chrome.

**On Windows**

1. Open **PowerShell**: click Start, type *PowerShell*, and press Enter.
2. Copy this line, paste it into PowerShell (right-click pastes), and press Enter:

   ```
   irm https://raw.githubusercontent.com/prithvirajmody/catchup/main/install.ps1 | iex
   ```

**On a Mac or Linux**

1. Open **Terminal**: on a Mac, press ⌘ Space, type *Terminal* and press Return; on Linux, press Ctrl Alt T.
2. Copy this line, paste it into Terminal, and press Return:

   ```
   curl -fsSL https://raw.githubusercontent.com/prithvirajmody/catchup/main/install.sh | bash
   ```

It installs everything into a *Catch-up* folder in your user folder and never asks for an administrator password.
When it's done, Catch-up opens in your browser, and you can close the window. That's the only time you need it.

**Then follow the setup page.** It walks you through:

1. **Connect your tutor.** Sign in to your Claude account in the browser.
2. **About you.** Your name, pronouns, your school's Canvas address (e.g. `canvas.myschool.edu`), and anything the
   tutor should know about how you like to learn.
3. **Study time.** Hours you can study on weekdays and weekends, and your bedtime.
4. **Sign in to Canvas.** A browser window (Chrome, or Edge on Windows) opens on your Canvas; sign in the way you
   always do, including two-factor. Catch-up never sees your password and never changes anything on Canvas.
5. **Pick your courses.** Catch-up downloads their notes and reads them.
6. **Study plans.** Your tutor turns each course's notes into a list of small ideas, in order.

Next time, open **Catch-up** from your Start menu, Applications folder, app menu or Desktop. On Windows there's
also a **Catch-up** shortcut inside the Catch-up folder (in your user folder); double-click it. When new lectures are posted,
click **Setup & new notes** at the bottom of the sidebar and press **Download new notes**.

To update Catch-up, run the same install line again. Your profile, courses and chats are kept.

## What it does

- **Study sessions** in a chat with math, interactive plots and simulations, diagrams, your lecture's own PDF
  pages, and photos of your handwritten work.
- **This week**, one study plan across all your courses, built from your free time and your exam dates, and
  rebalanced as you master ideas. "Do this now" names the next block.
- **Study habits:** a focus timer with breaks, start-time reminders, a streak, a "next question" to start
  tomorrow warm, a bedtime wind-down, and optional celebrations.
- **Exam prep:** your recurring slips, a formula or cheat sheet beside the chat, timed lightning rounds and
  end-of-lecture "boss" problems.
- **Math input:** `\psi` + Space → ψ, suggestions while you type, and your own shortcuts (Alt+M).

The tutor's teaching method is in `AGENTS.md`, including how it encourages you when you're stuck without ever
calling a wrong answer right.

## Privacy

Everything personal stays on your computer: your profile, courses, notes, study calendar, chats and uploads.
Your tutor is your own Claude (or Codex) account. Canvas is only read, through a browser window you signed in
to yourself.

## For developers

Everything the setup page does is also on the command line, `./catchup` in the install folder: `setup` (a
terminal version of the setup page), `start`, `sync`, `signin`, `courses`, `roadmaps`, `status`, `launcher`.
`tools/sync.md` explains the Canvas sync, and `AGENTS.md` the roadmap format. You can also study in a terminal:
run `claude` or `codex` in the install folder and say "catch me up on <course>".

```
git clone https://github.com/prithvirajmody/catchup.git && cd catchup && ./catchup setup
python3 -m unittest discover -s app/tests -v
```

The server is one standard-library Python file (`app/server.py`) plus the setup backend (`app/setup_api.py`); the
front end is plain JS and CSS in `app/static/`. The front-end libraries come from npm, fetched by
`tools/vendor.py` (no Node needed) or `cd app && npm ci`. PDFs are read with poppler when it's installed,
otherwise with pypdfium2.

## License

MIT, see `LICENSE`. The bundled Public Sans font is under the SIL Open Font License (`app/static/fonts/OFL.txt`).
