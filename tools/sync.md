# Syncing lecture notes from Canvas

Canvas file links behind university SSO need a logged-in browser session, so listing and downloading run
inside a browser-automation harness (the browser-use plugin's `browser_exec`). Text extraction runs locally.

1. Start a Chrome with remote debugging and its own profile, and sign in to your Canvas there:

   ```
   google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.config/catchup-chrome" --no-first-run "$CATCHUP_CANVAS_URL" &
   ```

2. In `browser_exec` (with `CATCHUP_CANVAS_URL` set in the harness environment, and `CATCHUP_ROOT` if the
   repo isn't at `~/catchup`):

   ```python
   ONLY_COURSE_IDS = [12345, 67890]   # optional: limit to these Canvas course ids
   exec(open(os.path.expanduser('~/catchup/tools/canvas_list.py')).read())      # → courses/manifest.json
   exec(open(os.path.expanduser('~/catchup/tools/canvas_download.py')).read())  # → courses/<c>/files/
   ```

3. Extract text: `.venv/bin/python tools/sync.py` writes `courses/<c>/text/*.md` and `files.json`.

4. Ask the tutor to add the new lectures to each course's `roadmap.md` as `queued` (format in AGENTS.md).
   Handwritten or scanned notes extract to almost nothing; the tutor opens those PDF pages visually.
