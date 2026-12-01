# Syncing lecture notes from Canvas

```
./catchup sync        # new and changed lecture files for the courses you chose
./catchup courses     # change which courses those are
./catchup signin      # sign in again when Canvas logs you out
```

How it works: Canvas file links sit behind your school's single sign-on, so Catch-up reads Canvas through a Chrome
window that you sign in to yourself (school login and two-factor). It never sees or stores your password. That
Chrome uses its own profile (`~/.config/catchup-chrome`), separate from your everyday browser, and listens for
Catch-up only on this computer (port 9222). Everything it does on Canvas is read-only.

`tools/canvas_sync.py` lists your courses, downloads files that are new or changed, and extracts their text into
`courses/<c>/text/` (page-marked Markdown). Handwritten or scanned notes extract to almost nothing; the tutor opens
those PDF pages visually. After a sync, ask the tutor to add new lectures to the course's `roadmap.md`
(`./catchup roadmaps` drafts one for a course that has none).

Settings: the Canvas address is in `profile.json` (`canvas_url`); `CATCHUP_CANVAS_URL`, `CATCHUP_CDP_PORT` and
`CATCHUP_CHROME_PROFILE` override it, the port and the Chrome profile.

If you use the browser-use plugin, `tools/canvas_list.py` and `tools/canvas_download.py` do the same listing and
downloading inside its `browser_exec`; run `.venv/bin/python tools/sync.py` afterwards to extract text.
